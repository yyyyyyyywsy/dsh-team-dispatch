/**
 * Smoke test for dsh-team-dispatch — unit level, no DSH install needed.
 *
 * It builds a fake cordis context, mounts the plugin, and drives the real hooks
 * with fake tool executions. Everything asserted here is the same code the host
 * runs, so a green run means the gates behave; it does not prove the host calls
 * them (that is what the post-install checklist in README.md is for).
 *
 *   node 工具/smoke.mjs
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
// 包内 test/.. 就在祖先链上；工作区 工具/../结果/<pkg> 不在，往上没命中就往下扫两层
function findPluginRoot (start) {
  const isRoot = (d) => {
    try { return JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')).name === 'dsh-team-dispatch' } catch { return false }
  }
  for (let d = start; ; d = dirname(d)) {
    if (isRoot(d)) return d
    if (dirname(d) === d) break
  }
  const scan = (dir, depth) => {
    if (depth === 0) return null
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return null }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === 'node_modules' || e.name.startsWith('.')) continue
      const child = join(dir, e.name)
      if (isRoot(child)) return child
      const hit = scan(child, depth - 1)
      if (hit) return hit
    }
    return null
  }
  const found = scan(join(start, '..'), 2)
  if (found) return found
  throw new Error(`找不到 dsh-team-dispatch 的 package.json：${start} 往上和往下两层都没探到`)
}
const PLUGIN = findPluginRoot(HERE)

const { apply, __internals } = await import(`file:///${PLUGIN.replace(/\\/g, '/')}/index.js`)
const { PROTOCOL_SECTION, CODE, PROTOCOL_ORDER } = await import(`file:///${PLUGIN.replace(/\\/g, '/')}/src/protocol.js`)

let passed = 0
let failed = 0

function check (label, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  ok   ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

/** A cordis context with just enough surface for the plugin. */
function fakeContext () {
  const handlers = new Map()
  const sections = []
  const tools = new Map()
  const logs = []
  const ctx = {
    logger: {
      info: (...args) => logs.push(['info', args]),
      warn: (...args) => logs.push(['warn', args]),
    },
    on (event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
    },
    inject (deps, callback) {
      const child = {
        systemPrompt: {
          section (definition) {
            sections.push(definition)
            return () => {}
          },
        },
        tools: {
          register (definition) {
            tools.set(definition.name, definition)
            return () => tools.delete(definition.name)
          },
        },
        effect (factory) {
          const disposer = factory()
          return typeof disposer === 'function' ? disposer : () => {}
        },
      }
      callback(child)
    },
    async run (event, ...args) {
      const list = handlers.get(event) ?? []
      const next = async () => ({ kind: 'allow' })
      let decision = await next()
      for (const handler of list) {
        // Each handler is handed the previous decision through `next`, exactly
        // like the host's middleware chain.
        let called = false
        decision = await handler(...args, async () => {
          called = true
          return decision
        })
        if (!called && decision === undefined) decision = { kind: 'allow' }
      }
      return decision
    },
  }
  return { ctx, handlers, sections, tools, logs }
}

const dir = mkdtempSync(join(tmpdir(), 'team-dispatch-'))
const metricsPath = join(dir, 'metrics.jsonl')
const rosterPath = join(dir, 'agent-roster.md')
const backupDir = join(dir, 'backup')

const config = {
  enabled: true,
  mode: 'enforce',
  rosterPath,
  metricsPath,
  rosterBackupDir: backupDir,
  maxBlockedPerTurn: 3,
  litterNudges: true,
  redispatchNudge: true,
  reusePolicy: 'reuse',
  autoPurgeCompleted: true,
  purgeTiming: 'next-turn',
  purgeNudgeLimit: 2,
  showCompletedInPanel: false,
  purgeArchive: true,
}

const { ctx, sections, tools } = fakeContext()
apply(ctx, config)

const ledgerLines = () => {
  if (!existsSync(metricsPath)) return []
  return readFileSync(metricsPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

/** Run one tool call through the pre-execute chain. */
async function callTool (name, args, sessionId = 'sess-1') {
  return ctx.run('tools/pre-execute', { name, arguments: args, agent: { id: sessionId }, callId: `c-${Math.random()}` })
}

/** Feed a tool result through post-execute. */
async function resultOf (name, args, result, sessionId = 'sess-1') {
  return ctx.run('tools/post-execute', { name, arguments: args, agent: { id: sessionId } }, result)
}

console.log('\n== 注册 ==')
check('protocol 段已注册', sections.length === 1, `sections=${sections.length}`)
check('protocol 段名正确', sections[0]?.name === PROTOCOL_SECTION, sections[0]?.name)
check('protocol order=210（早于 fast-mode 520）', sections[0]?.order === PROTOCOL_ORDER && PROTOCOL_ORDER === 210)
check('注入文本非空且有工具说明', typeof sections[0]?.text() === 'string' && sections[0].text().includes('team_task_create'))
check('注入文本含三条例外', sections[0].text().includes('真实依赖') && sections[0].text().includes('共用外部状态'))
// 60 行是旧基线；加进「连续派发」与「子代理中断」两段之后实际到 60，没有余量了。
// 放宽到 72 行：仍要拦得住「无限往 prompt 里堆字」，但不再因为一条好规则被顶爆。
const PROTOCOL_LINE_CEILING = 72
check(`注入文本 ≤${PROTOCOL_LINE_CEILING} 行`, sections[0].text().split('\n').length <= PROTOCOL_LINE_CEILING, `${sections[0].text().split('\n').length} 行`)
check('team_serial_ack 已注册', tools.has('team_serial_ack'))
check('team_roster 已注册', tools.has('team_roster'))

console.log('\n== 注入内容随选项变化（用户 m05041 / m05104） ==')
{
  // The section text is a function, so it must be re-read on every assembly.
  // A constant string would make every switch below look broken for good.
  const at = (overrides) => {
    const live = { ...config, ...overrides }
    const fake = fakeContext()
    apply(fake.ctx, live)
    // `enabled=false` returns before registering anything, so "no section" is
    // the same promise as "empty string" — the prompt pays nothing either way.
    const section = fake.sections[0]
    return section === undefined ? '' : section.text({ agent: { id: 'sess-1' } })
  }
  const reuse = at({ reusePolicy: 'reuse' })
  const fresh = at({ reusePolicy: 'new' })
  check('reusePolicy=reuse → 写「复用优先」', reuse.includes('## 复用优先') && !reuse.includes('## 每次新派'))
  check('reusePolicy=new → 写「每次新派」且不再催复用',
    fresh.includes('## 每次新派') && !fresh.includes('## 复用优先'),
    `hasReuseSection=${fresh.includes('## 复用优先')}`)
  check('两版都含主动的「连续派发」规则',
    reuse.includes('## 连续派发') && fresh.includes('## 连续派发'))

  const noisy = at({ litterNudges: true, purgeTiming: 'next-turn' })
  const quiet = at({ litterNudges: false, purgeTiming: 'off' })
  check('提醒全开时不写「关掉的提醒」', !noisy.includes('## 本会话关掉的提醒'))
  check('提醒关掉时明写关了什么',
    quiet.includes('## 本会话关掉的提醒')
      && quiet.includes('催收提醒') && quiet.includes('催删提醒'))

  const cap3 = at({ maxBlockedPerTurn: 3 })
  const cap7 = at({ maxBlockedPerTurn: 7 })
  check('拦截上限写进注入文本', cap3.includes('每轮最多拦 3 次') && cap7.includes('每轮最多拦 7 次'),
    `${cap3.match(/每轮最多拦 \d+ 次/)?.[0]} / ${cap7.match(/每轮最多拦 \d+ 次/)?.[0]}`)
  check('t1/t2/t3 命名不再与 meaningfulSubject 打架',
    !reuse.includes('代理名用 t1/t2/t3') && !fresh.includes('代理名用 t1/t2/t3'))

  // meaningfulSubject 自己是 addendum 的事，但它必须跟着开关走。
  const named = at({ meaningfulSubject: true })
  const unnamed = at({ meaningfulSubject: false })
  check('meaningfulSubject=true → 有「子代理要有名字」',
    named.includes('## 子代理要有名字') && !unnamed.includes('## 子代理要有名字'))

  // resumeInterrupted: 开=先 send_message 救回来，关=主对话接手。
  const rescue = at({ resumeInterrupted: true })
  const takeover = at({ resumeInterrupted: false })
  check('resumeInterrupted=true → 先救它',
    rescue.includes('## 子代理中断：先救它') && !rescue.includes('## 子代理中断：主对话接手'))
  check('resumeInterrupted=false → 主对话接手',
    takeover.includes('## 子代理中断：主对话接手') && !takeover.includes('## 子代理中断：先救它'))
  check('救它的规则指明了 send_message 与接手时机',
    rescue.includes('send_message') && rescue.includes('主对话接手'))

  // followMainModel: 开=跟着主对话换，关=钉在固定模型上。两段必须互斥——
  // 两段同时出现等于没选，模型只会挑最后读到的那句。
  const follows = at({ followMainModel: true })
  const pinned = at({ followMainModel: false })
  check('followMainModel=true → 写「模型跟随主对话」',
    follows.includes('## 模型跟随主对话') && !follows.includes('## 模型不跟随主对话'))
  check('followMainModel=false → 写「模型不跟随主对话」',
    pinned.includes('## 模型不跟随主对话') && !pinned.includes('## 模型跟随主对话'))
  check('跟随的规则说清了在跑的不换',
    follows.includes('已经在跑的子代理不换'))

  // The kill switch still wins over everything above.
  const off = at({ enabled: false })
  check('enabled=false → 注入空串', off === '', JSON.stringify(off.slice(0, 40)))
  const perSessionOff = at({ sessions: JSON.stringify({ 'sess-1': { dispatchOn: false } }) })
  check('本会话 dispatchOn=false → 注入空串', perSessionOff === '', JSON.stringify(perSessionOff.slice(0, 40)))
}

console.log('\n== 子代理继承派发它的会话（用户 m05041） ==')
{
  // A subagent's own id has no entry; the parent id is the one a panel write
  // reaches. Without the walk, "this conversation is off" was a lie for every
  // subagent it dispatched.
  const sessions = JSON.stringify({ 'conv-parent': { dispatchOn: false } })
  const fake = fakeContext()
  apply(fake.ctx, { ...config, sessions })
  const asChild = fake.sections[0].text({
    agent: { id: 'a1b2c3d4-bare-uuid', session: { header: { origin: 'subagent', parentSession: 'conv-parent' } } },
  })
  check('父会话关着 → 子代理也不注入', asChild === '', JSON.stringify(asChild.slice(0, 40)))
  const asParent = fake.sections[0].text({ agent: { id: 'conv-parent' } })
  check('父会话自己也不注入', asParent === '', JSON.stringify(asParent.slice(0, 40)))
  const asOther = fake.sections[0].text({ agent: { id: 'conv-other' } })
  check('别的会话照常注入', asOther.includes('## 连续派发'), `len=${asOther.length}`)

  // Two levels: the grandchild must climb twice, to the topmost reachable id.
  // The middle id's header is only knowable through the agents service, so the
  // mock has to serve it the way the host does: `ctx.get('agents').get(id)`.
  const nested = JSON.stringify({ 'conv-top': { dispatchOn: false } })
  const fake2 = fakeContext()
  const headers = {
    'mid-uuid': { origin: 'subagent', parentSession: 'conv-top' },
    'conv-top': {},
  }
  fake2.ctx.get = (name) => (name === 'agents'
    ? { get: (id) => (headers[id] === undefined ? undefined : { session: { header: headers[id] } }) }
    : undefined)
  apply(fake2.ctx, { ...config, sessions: nested })
  const grandchild = fake2.sections[0].text({
    agent: { id: 'gc-uuid', session: { header: { origin: 'subagent', parentSession: 'mid-uuid' } } },
  })
  check('孙代理爬到顶层会话', grandchild === '', JSON.stringify(grandchild.slice(0, 40)))

  // A cycle must terminate instead of hanging the request.
  const cyc = fakeContext()
  const loop = { a: { origin: 'subagent', parentSession: 'b' }, b: { origin: 'subagent', parentSession: 'a' } }
  cyc.ctx.get = (name) => (name === 'agents'
    ? { get: (id) => (loop[id] === undefined ? undefined : { session: { header: loop[id] } }) }
    : undefined)
  apply(cyc.ctx, { ...config, sessions: '{}' })
  const circled = cyc.sections[0].text({ agent: { id: 'a', session: { header: loop.a } } })
  check('父子指针成环时不挂死', typeof circled === 'string', typeof circled)
}

console.log('\n== 轮内复查：走到第 6 步还没派发就说一句 ==')
{
  // 协议段是每次请求装配一次的，一轮跑二十步也还是开头那份文本。计划中途变了，
  // 那份文本不会自己改口。这条 notice 是唯一在轮内说话的地方。
  const userMsg = (text) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const rechecks = (decision) => (decision.messages ?? [])
    .filter((m) => String(m?.source?.summary ?? '').startsWith('连续派发 · 第'))
  const holder = fakeContext()
  apply(holder.ctx, {
    ...config,
    metricsPath: join(dir, 'm-recheck.jsonl'),
    rosterPath: join(dir, 'roster-recheck.md'),
  })
  const sid = 'sess-recheck'
  const boot = (messages, step) => holder.ctx.run('agent/pre-step',
    { agent: { id: sid }, messages, step }, async () => ({ kind: 'enter', messages }))
  const messages = [userMsg('开工')]

  const atFive = rechecks(await boot(messages, 5))
  check('第 5 步还不吭声', atFive.length === 0, String(atFive.length))
  const atSix = rechecks(await boot(messages, 6))
  check('第 6 步开始提醒', atSix.length === 1, String(atSix.length))
  check('提醒说清了三条例外',
    ['依赖链', '同一批文件', '外部状态'].every((word) => (atSix[0]?.content?.[0]?.text ?? '').includes(word)),
    (atSix[0]?.content?.[0]?.text ?? '').slice(0, 80))
  check('提醒给了两条出路',
    ['team_task_create', 'team_serial_ack'].every((word) => (atSix[0]?.content?.[0]?.text ?? '').includes(word)),
    (atSix[0]?.content?.[0]?.text ?? '').slice(0, 80))
  const atEight = rechecks(await boot(messages, 8))
  check('同一轮第 8 步不再重复', atEight.length === 0, String(atEight.length))
  const nextTurnMsgs = [userMsg('开工'), userMsg('接着来')]
  const atNext = rechecks(await boot(nextTurnMsgs, 6))
  check('下一轮重新计数', atNext.length === 1, String(atNext.length))

  // 这一轮真的派了活，就不该被问「为什么还没派」——那是对已经照做的人的噪音。
  const spawned = fakeContext()
  apply(spawned.ctx, {
    ...config,
    metricsPath: join(dir, 'm-recheck-spawn.jsonl'),
    rosterPath: join(dir, 'roster-recheck-spawn.md'),
  })
  const spawnSid = 'sess-recheck-spawn'
  await spawned.ctx.run('tools/post-execute',
    { name: 'team_task_create', arguments: {}, agent: { id: spawnSid } },
    { structured: { id: 'task-r', status: 'pending' } })
  // 先把这一轮走到 2，再 spawn：`lastSpawnTurn` 记的是 spawn 那一刻的 turn。
  const spawnMsgs = [userMsg('开工')]
  await spawned.ctx.run('agent/pre-step',
    { agent: { id: spawnSid }, messages: spawnMsgs, step: 1 }, async () => ({ kind: 'enter', messages: spawnMsgs }))
  const letOut = await spawned.ctx.run('tools/pre-execute',
    { name: 'subagent', arguments: {}, agent: { id: spawnSid } },
    async () => undefined)
  check('前置：这一次 spawn 真的放行了', letOut === undefined || letOut === null || letOut.kind !== 'deny', JSON.stringify(letOut))
  const afterSpawn = await spawned.ctx.run('agent/pre-step',
    { agent: { id: spawnSid }, messages: spawnMsgs, step: 7 }, async () => ({ kind: 'enter', messages: spawnMsgs }))
  check('这一轮派过活就不再问', rechecks(afterSpawn).length === 0,
    String(rechecks(afterSpawn).length))

  // 关掉派发就该闭嘴：催办归开关管，凭据不归。
  const offHolder = fakeContext()
  apply(offHolder.ctx, {
    ...config,
    metricsPath: join(dir, 'm-recheck-off.jsonl'),
    rosterPath: join(dir, 'roster-recheck-off.md'),
    sessions: JSON.stringify({ 'sess-recheck-off': { dispatchOn: false } }),
  })
  const offMsgs = [userMsg('开工')]
  const off = await offHolder.ctx.run('agent/pre-step',
    { agent: { id: 'sess-recheck-off' }, messages: offMsgs, step: 9 },
    async () => ({ kind: 'enter', messages: offMsgs }))
  check('dispatchOn:false 时不提醒派发', rechecks(off).length === 0, String(rechecks(off).length))

  const codes = readFileSync(join(dir, 'm-recheck.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  check('台账记了 TEAM_RECHECK_NUDGE', codes.some((line) => line.code === CODE.RECHECK_NUDGE),
    codes.map((line) => line.code).join(','))
}

console.log('\n== 闸门 1：无任务板就 spawn ==')
{
  const d = await callTool('subagent', { description: 'x' })
  check('第一次 spawn 被拒', d.kind === 'deny', d.kind)
  check('code = TEAM_DISPATCH_REQUIRED', d.info?.code === CODE.DISPATCH_REQUIRED, d.info?.code)
  check('reason 给出下一步', /team_task_create/.test(d.reason ?? ''))
  const line = ledgerLines().at(-1)
  check('台账记了 deny', line?.event === 'deny' && line?.code === CODE.DISPATCH_REQUIRED, JSON.stringify(line))
}

console.log('\n== 任务板工具不存在时不强制（Team 模式关闭）==')
{
  // `exec.toolSet` is step admission: a board tool absent from it is not
  // callable, so demanding it would block every honest dispatch.
  const toolSet = { view: () => new Map([['subagent', {}], ['team_roster', {}]]), dispose () {} }
  const d = await ctx.run('tools/pre-execute', {
    name: 'subagent', arguments: {}, agent: { id: 'sess-noboard' }, toolSet, callId: 'c-noboard',
  })
  check('板工具缺席时 spawn 放行', d.kind === 'allow', d.kind)
  const line = ledgerLines().at(-1)
  check('台账记 board-unavailable', line?.reason === 'board-unavailable', JSON.stringify(line))

  const withBoard = { view: () => new Map([['subagent', {}], ['team_task_create', {}]]), dispose () {} }
  const deny = await ctx.run('tools/pre-execute', {
    name: 'subagent', arguments: {}, agent: { id: 'sess-hasboard' }, toolSet: withBoard, callId: 'c-hasboard',
  })
  check('板工具在册时仍然拦截', deny.kind === 'deny', deny.kind)

  // The other proof: a board call came back "unknown tool".
  await ctx.run('tools/post-execute', {
    name: 'team_task_create', arguments: {}, agent: { id: 'sess-unknown' }, callId: 'c-unknown',
  }, { isError: true, error: { code: 'UNKNOWN_TOOL' }, content: [{ type: 'text', text: 'unknown tool: team_task_create' }] })
  const afterUnknown = await ctx.run('tools/pre-execute', {
    name: 'subagent', arguments: {}, agent: { id: 'sess-unknown' }, callId: 'c-after',
  })
  check('板调用报 unknown tool 后放行', afterUnknown.kind === 'allow', afterUnknown.kind)
  check('台账记了 board_missing', ledgerLines().some((line) => line.event === 'board_missing'))
}

console.log('\n== 闸门 2：write_scopes ==')
{
  const missing = await callTool('team_task_create', { subject: 'a', description: 'b' })
  check('缺 write_scopes 被拒', missing.kind === 'deny' && missing.info?.code === CODE.TASK_NEEDS_SCOPE, missing.info?.code)
  const empty = await callTool('team_task_create', { subject: 'a', description: 'b', write_scopes: [] })
  check('空数组被拒', empty.kind === 'deny' && empty.info?.code === CODE.TASK_NEEDS_SCOPE)
  const good = await callTool('team_task_create', { subject: 'a', description: 'b', write_scopes: ['src/x/'] })
  check('非空数组放行', good.kind === 'allow', good.kind)
}

console.log('\n== 闸门 3：claim revision ==')
{
  const missing = await callTool('team_task_update', { task_id: 't', action: 'claim' })
  check('缺 expected_revision 被拒', missing.kind === 'deny' && missing.info?.code === CODE.CLAIM_NEEDS_REVISION, missing.info?.code)
  const zero = await callTool('team_task_update', { task_id: 't', action: 'claim', expected_revision: 0 })
  check('传 0 被拒', zero.kind === 'deny' && zero.info?.code === CODE.CLAIM_NEEDS_REVISION)
  const str = await callTool('team_task_update', { task_id: 't', action: 'claim', expected_revision: '3' })
  check('传字符串被拒', str.kind === 'deny' && str.info?.code === CODE.CLAIM_NEEDS_REVISION)
  const good = await callTool('team_task_update', { task_id: 't', action: 'claim', expected_revision: 3 })
  check('正整数放行', good.kind === 'allow', good.kind)
  const complete = await callTool('team_task_update', { task_id: 't', action: 'complete' })
  check('complete 不要求 revision', complete.kind === 'allow', complete.kind)
}

console.log('\n== 任务板记录后放行 ==')
{
  await resultOf('team_task_create', {}, { structured: { id: 'task-1', revision: 1, status: 'pending' } })
  const d = await callTool('subagent', { description: 'now allowed' })
  check('建过任务后 spawn 放行', d.kind === 'allow', d.kind)
  const line = ledgerLines().at(-1)
  check('台账记了 allow', line?.event === 'allow', JSON.stringify(line))
}

console.log('\n== 逃逸阀 ==')
{
  const bad = await tools.get('team_serial_ack').execute({ reason: 'because-i-want' }, { agent: { id: 'sess-1' } })
  check('非法 reason 被拒', bad.ok === false && /real_dependency/.test(bad.reason ?? ''), JSON.stringify(bad).slice(0, 120))
  const good = await callTool('team_serial_ack', { reason: 'same_files', detail: '两个执行者都要改 runner.ts', scope: 'session' })
  check('合法 reason 放行', good.kind === 'allow', good.kind)
  const ack = await tools.get('team_serial_ack').execute(
    { reason: 'same_files', detail: '两个执行者都要改 runner.ts', scope: 'session' },
    { agent: { id: 'sess-2' } },
  )
  check('tool 返回 ok', ack.ok === true, JSON.stringify(ack))
  const d = await callTool('subagent', {}, 'sess-2')
  check('声明后 spawn 放行', d.kind === 'allow', d.kind)
  const serialLines = ledgerLines().filter((line) => line.event === 'serial_ack')
  check('台账记了 serial_ack', serialLines.length >= 1, String(serialLines.length))
}

console.log('\n== 防死锁：超过拦截上限就放行 ==')
{
  const sessionId = 'sess-cap'
  const kinds = []
  for (let i = 0; i < 5; i += 1) {
    const d = await callTool('subagent', { description: `try ${i}` }, sessionId)
    kinds.push(d.kind)
  }
  check('前 3 次被拒', kinds.slice(0, 3).every((kind) => kind === 'deny'), kinds.join(','))
  check('第 4 次起放行', kinds[3] === 'allow' && kinds[4] === 'allow', kinds.join(','))
  const overCap = ledgerLines().filter((line) => line.code === 'TEAM_DENY_CAP_REACHED')
  check('台账记了上限放行', overCap.length >= 1, String(overCap.length))
}

console.log('\n== 闸门 4：烂尾催收 ==')
{
  const { ctx: ctx2 } = fakeContext()
  const m2 = join(dir, 'metrics2.jsonl')
  const r2 = join(dir, 'roster2.md')
  const holder = fakeContext()
  apply(holder.ctx, { ...config, metricsPath: m2, rosterPath: r2 })
  await holder.ctx.run('tools/pre-execute', { name: 'team_task_create', arguments: { subject: 's', description: 'd', write_scopes: ['a/'] }, agent: { id: 'sess-litter' } })
  await holder.ctx.run('tools/post-execute', { name: 'team_task_create', arguments: {}, agent: { id: 'sess-litter' } }, { structured: { id: 'task-9', status: 'pending' } })

  const nudgeTexts = []
  for (let turn = 1; turn <= 4; turn += 1) {
    const messages = []
    for (let i = 0; i < turn; i += 1) messages.push({ role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } })
    const decision = await holder.ctx.run('agent/pre-step', { agent: { id: 'sess-litter' }, messages, step: turn }, async () => ({ kind: 'enter', messages }))
    // 按 summary 精确取催收那一条。pre-step 现在每轮还会发一条 presence，
    // 按 kind 过滤再取 [0] 会把「这一轮只有 presence」也当成催收收进来。
    const notices = (decision.messages ?? []).filter((message) => message?.source?.summary === CODE.LITTER_NUDGE)
    if (notices.length > 0) nudgeTexts.push(notices[0].content[0].text)
  }
  check('建了任务没完成会被催', nudgeTexts.length >= 1, String(nudgeTexts.length))
  check('催收文本指向 complete', nudgeTexts[0]?.includes('complete'))
  check('同一会话最多催 2 次', nudgeTexts.length <= 2, String(nudgeTexts.length))
  const nudgeLines = readFileSync(m2, 'utf8').trim().split('\n').map(JSON.parse).filter((line) => line.code === CODE.LITTER_NUDGE)
  check('台账记了 TEAM_LITTER_NUDGE', nudgeLines.length >= 1, String(nudgeLines.length))
}

console.log('\n== 注入可见性：pre-step 每轮一条 presence ==')
{
  // 协议段走 systemPrompt.section，界面上没有折叠行；用户能看见的那条「上下文注入」
  // 只能来自 pre-step 往 messages 里 push 的 notice。这组断言钉的就是那条。
  const userMsg = (text) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  // 四种触发各有一条开场（首轮 / 设置变了 / 你插话 / 子代理回报），summary 前缀各不相同，
  // 所以这里按「是不是凭据」筛，而不是钉死某一句开场白。
  const PRESENCE = /^(调度协议已注入|设置变了 · 协议已重装|你插了话 · 协议已重装|子代理回报 · 协议已重装|派发已打开 · 协议已注入|派发已关 · 协议不注入)/
  const presences = (decision) => (decision.messages ?? [])
    .filter((m) => m?.source?.kind === 'plugin:team-dispatch' && PRESENCE.test(String(m?.source?.summary ?? '')))

  const holder = fakeContext()
  const mp = join(dir, 'm-presence.jsonl')
  apply(holder.ctx, { ...config, metricsPath: mp, rosterPath: join(dir, 'roster-presence.md') })
  const sid = 'sess-presence'
  const boot = (messages, step) => holder.ctx.run('agent/pre-step',
    { agent: { id: sid }, messages, step }, async () => ({ kind: 'enter', messages }))

  const messages = [userMsg('开工')]
  const first = presences(await boot(messages, 1))
  check('第一轮首步有一条 presence', first.length === 1, String(first.length))
  check('presence 的 source.kind 是 plugin:team-dispatch',
    first[0]?.source?.kind === 'plugin:team-dispatch', first[0]?.source?.kind)
  check('presence 的 source.form 是 notice',
    first[0]?.source?.form === 'notice', first[0]?.source?.form)
  check('presence 的 summary ≤ 120 字（宿主截断上限）',
    (first[0]?.source?.summary ?? '').length <= 120, String((first[0]?.source?.summary ?? '').length))
  check('presence 文本点名四条硬门槛',
    ['team_task_create', 'write_scopes', 'expected_revision', 'delete'].every((word) => (first[0]?.content?.[0]?.text ?? '').includes(word)),
    (first[0]?.content?.[0]?.text ?? '').slice(0, 60))

  const sameTurn = presences(await boot(messages, 2))
  check('同一轮第二步不再发 presence', sameTurn.length === 0, String(sameTurn.length))

  const secondTurn = [userMsg('开工'), userMsg('继续')]
  const nextTurn = presences(await boot(secondTurn, 1))
  check('下一轮会再发一条', nextTurn.length === 1, String(nextTurn.length))
  check('用户插话时说的是「你插了话」',
    String(nextTurn[0]?.source?.summary ?? '').startsWith('你插了话 · 协议已重装'),
    String(nextTurn[0]?.source?.summary ?? ''))

  // 真插话的 messages 是上一步的批次，里面没有刚打的那句；只有 payload.turn 变了。
  // 用 countTurns 判会漏掉整整一类插话（台账里 user/settings 各 0 条就是这么来的），
  // 所以这条显式带 turn 而不带新消息。
  const midRun = presences(await holder.ctx.run('agent/pre-step',
    { agent: { id: sid }, messages: secondTurn, step: 1, turn: 3 }, async () => ({ kind: 'enter', messages: secondTurn })))
  check('插话靠 payload.turn 也能触发（messages 里没有新消息）', midRun.length === 1, String(midRun.length))
  check('靠 turn 触发的那条也是「你插了话」',
    String(midRun[0]?.source?.summary ?? '').startsWith('你插了话 · 协议已重装'),
    String(midRun[0]?.source?.summary ?? ''))

  // 改设置：同一个会话、同一轮、什么都不动，只把 reusePolicy 翻一下。
  // 只 apply 一次，然后改那个被闭包引用的对象——配置是每次请求重算的，
  // 再 apply 一次会叠出第二套钩子，测的就不是「改设置」而是「重复注册」。
  const flippedHolder = fakeContext()
  const flipCfg = { ...config, metricsPath: join(dir, 'm-presence-flip.jsonl'), rosterPath: join(dir, 'roster-presence-flip.md') }
  apply(flippedHolder.ctx, flipCfg)
  const flipSid = 'sess-presence-flip'
  const flipBoot = (msgs) => flippedHolder.ctx.run('agent/pre-step',
    { agent: { id: flipSid }, messages: msgs, step: 1 }, async () => ({ kind: 'enter', messages: msgs }))
  const flipMsgs = [userMsg('开工')]
  const before = presences(await flipBoot(flipMsgs))
  check('改设置前先有一条', before.length === 1, String(before.length))
  flipCfg.reusePolicy = 'new'
  const after = presences(await flipBoot(flipMsgs))
  check('改设置后立刻再注入一条', after.length === 1, String(after.length))
  check('改设置那条说的是「设置变了」',
    String(after[0]?.source?.summary ?? '').startsWith('设置变了 · 协议已重装'),
    String(after[0]?.source?.summary ?? ''))
  check('改设置后正文跟着换成「每次新开」',
    String(after[0]?.content?.[0]?.text ?? '').includes('每次新开代理'),
    String(after[0]?.content?.[0]?.text ?? '').slice(0, 80))
  const noChange = presences(await flipBoot(flipMsgs))
  check('设置没再变就不重复注入', noChange.length === 0, String(noChange.length))

  // 子代理回报：post-execute 记下「这一步有结果回来了」，下一步就该说话。
  const replyHolder = fakeContext()
  apply(replyHolder.ctx, { ...config, metricsPath: join(dir, 'm-presence-reply.jsonl'), rosterPath: join(dir, 'roster-presence-reply.md') })
  const replySid = 'sess-presence-reply'
  const replyMsgs = [userMsg('开工')]
  const replyBoot = (step) => replyHolder.ctx.run('agent/pre-step',
    { agent: { id: replySid }, messages: replyMsgs, step }, async () => ({ kind: 'enter', messages: replyMsgs }))
  check('回报前先有一条', presences(await replyBoot(1)).length === 1)
  // 先派一次，让 lastSpawnTurn 落在第 1 轮——不然「刚派完就别催」会把回报那条吞掉。
  await replyHolder.ctx.run('tools/post-execute',
    { name: 'subagent', arguments: {}, agent: { id: replySid } },
    { structured: { name: 't1', status: 'running' } })
  await replyHolder.ctx.run('tools/post-execute',
    { name: 'subagent', arguments: {}, agent: { id: replySid } },
    { structured: { name: 't1', content: [{ type: 'text', text: '做完了' }] } })
  const replied = presences(await replyBoot(2))
  check('子代理回报后注入一条', replied.length === 1, String(replied.length))
  check('回报那条说的是「子代理回报」',
    String(replied[0]?.source?.summary ?? '').startsWith('子代理回报 · 协议已重装'),
    String(replied[0]?.source?.summary ?? ''))
  check('回报那条带继续派发的三步动作',
    ['判定这个结果', '重新差分', '立刻派出新一批'].every((word) => String(replied[0]?.content?.[0]?.text ?? '').includes(word)),
    String(replied[0]?.content?.[0]?.text ?? '').slice(0, 100))

  // 关掉连续派发时，回报那条不该再催人派活。
  const quietHolder = fakeContext()
  apply(quietHolder.ctx, {
    ...config,
    metricsPath: join(dir, 'm-presence-quiet.jsonl'),
    rosterPath: join(dir, 'roster-presence-quiet.md'),
    redispatchNudge: false,
  })
  const quietSid = 'sess-presence-quiet'
  const quietMsgs = [userMsg('开工')]
  const quietBoot = (step) => quietHolder.ctx.run('agent/pre-step',
    { agent: { id: quietSid }, messages: quietMsgs, step }, async () => ({ kind: 'enter', messages: quietMsgs }))
  await quietBoot(1)
  await quietHolder.ctx.run('tools/post-execute',
    { name: 'subagent', arguments: {}, agent: { id: quietSid } },
    { structured: { name: 't1', status: 'running' } })
  await quietHolder.ctx.run('tools/post-execute',
    { name: 'subagent', arguments: {}, agent: { id: quietSid } },
    { structured: { name: 't1', content: [{ type: 'text', text: '做完了' }] } })
  const quiet = presences(await quietBoot(2))
  check('关掉连续派发时回报那条不催派活',
    quiet.length === 1 && !String(quiet[0]?.content?.[0]?.text ?? '').includes('立刻派出新一批'),
    String(quiet.length))

  // 关掉派发：催办全停，但注入凭据仍然要在——装了插件就该看得见协议段在不在。
  const offHolder = fakeContext()
  apply(offHolder.ctx, {
    ...config,
    metricsPath: join(dir, 'm-presence-off.jsonl'),
    rosterPath: join(dir, 'roster-presence-off.md'),
    sessions: JSON.stringify({ 'sess-presence-off': { dispatchOn: false } }),
  })
  const offMsgs = [userMsg('开工')]
  const off = await offHolder.ctx.run('agent/pre-step',
    { agent: { id: 'sess-presence-off' }, messages: offMsgs, step: 1 }, async () => ({ kind: 'enter', messages: offMsgs }))
  const offNotices = (off.messages ?? []).filter((m) => m?.source?.kind === 'plugin:team-dispatch')
  check('dispatchOn:false 时仍有一条 presence（装了就该看得见）', offNotices.length === 1, String(offNotices.length))
  check('dispatchOn:false 时 presence 说的是「未注入」',
    String(offNotices[0]?.source?.summary ?? '').startsWith('调度协议未注入'),
    String(offNotices[0]?.source?.summary ?? ''))
  check('dispatchOn:false 时三条催办一条都不发',
    offNotices.filter((m) => m?.source?.summary !== (offNotices[0]?.source?.summary ?? '')).length === 0,
    String(offNotices.length))

  // 派发开关翻转：settingsSig 的第一位就是 dispatch，所以改 sessions 里那一格
  // 既算「设置变了」，又要换成 open/close 的专用开场白。
  // 同样只 apply 一次，之后改被闭包引用的那个对象——再 apply 会叠出第二套钩子。
  const gateHolder = fakeContext()
  const gateSid = 'sess-presence-gate'
  const gateCfg = {
    ...config,
    metricsPath: join(dir, 'm-presence-gate.jsonl'),
    rosterPath: join(dir, 'roster-presence-gate.md'),
    sessions: JSON.stringify({ [gateSid]: { dispatchOn: false } }),
  }
  apply(gateHolder.ctx, gateCfg)
  const gateMsgs = [userMsg('开工')]
  const gateBoot = (step) => gateHolder.ctx.run('agent/pre-step',
    { agent: { id: gateSid }, messages: gateMsgs, step }, async () => ({ kind: 'enter', messages: gateMsgs }))
  // 第一轮走 turn，顺手把 presenceDispatch 钉成 false、presenceSettings 钉成签名。
  await gateBoot(1)
  gateCfg.sessions = JSON.stringify({ [gateSid]: { dispatchOn: true } })
  const opened = presences(await gateBoot(1))
  check('打开派发：summary 走「派发已打开 · 协议已注入」',
    opened.length === 1 && String(opened[0]?.source?.summary ?? '').startsWith('派发已打开 · 协议已注入'),
    String(opened[0]?.source?.summary ?? ''))
  check('打开派发：正文说的是「协议从现在起注入」',
    String(opened[0]?.content?.[0]?.text ?? '').includes('协议从现在起注入'),
    String(opened[0]?.content?.[0]?.text ?? '').slice(0, 80))
  // 关掉时 dispatch 为 false。0.4.7 之前这个三元短路掉整张 HEAD 表，HEAD.close 从写
  // 下来那天起就没被取到过，用户刚关掉派发看到的是「调度协议未注入」——跟刚做的动作对
  // 不上。现在 close 由头单独成句，所以这里同时核三样：有一条、summary 是 close 那句、
  // 台账 reason 是 close（证明走的不是 turn）。
  gateCfg.sessions = JSON.stringify({ [gateSid]: { dispatchOn: false } })
  const closedDecision = await gateBoot(1)
  const closed = (closedDecision.messages ?? []).filter((m) => m?.source?.kind === 'plugin:team-dispatch')
  const gateReasons = readFileSync(join(dir, 'm-presence-gate.jsonl'), 'utf8').trim().split('\n')
    .map((line) => JSON.parse(line)).filter((line) => line.code === CODE.PRESENCE).map((line) => line.reason)
  check('再关掉派发：presence 仍有一条，台账 reason 记的是 close',
    closed.length === 1 && gateReasons.at(-1) === 'close',
    `${closed.length} / ${JSON.stringify(gateReasons)}`)
  check('再关掉派发：summary 说的是「派发已关」，不是「未注入」',
    String(closed[0]?.source?.summary ?? '').startsWith('派发已关 · 协议不注入'),
    String(closed[0]?.source?.summary ?? ''))
  check('再关掉派发：正文说的是「从现在起按空串装配」',
    String(closed[0]?.content?.[0]?.text ?? '').includes('从现在起按空串装配'),
    String(closed[0]?.content?.[0]?.text ?? '').slice(0, 60))

  // 排序：同一轮既有催收又有 presence 时，催收必须在前面。
  const orderHolder = fakeContext()
  apply(orderHolder.ctx, {
    ...config,
    metricsPath: join(dir, 'm-presence-order.jsonl'),
    rosterPath: join(dir, 'roster-presence-order.md'),
  })
  const orderSid = 'sess-presence-order'
  await orderHolder.ctx.run('tools/post-execute',
    { name: 'team_task_create', arguments: {}, agent: { id: orderSid } },
    { structured: { id: 'task-order', status: 'pending' } })
  const orderMsgs = [userMsg('开工')]
  const mixed = await orderHolder.ctx.run('agent/pre-step',
    { agent: { id: orderSid }, messages: orderMsgs, step: 1 }, async () => ({ kind: 'enter', messages: orderMsgs }))
  const lane = (mixed.messages ?? []).filter((m) => m?.source?.kind === 'plugin:team-dispatch')
  check('同一轮两条 notice：催收在前', lane[0]?.source?.summary === CODE.LITTER_NUDGE, lane[0]?.source?.summary)
  check('同一轮两条 notice：presence 在末位',
    PRESENCE.test(String(lane.at(-1)?.source?.summary ?? '')), lane.at(-1)?.source?.summary)
}

console.log('\n== 花名册 ==')
{
  const rosterTool = tools.get('team_roster')
  const empty = await rosterTool.execute({ action: 'list' }, { agent: { id: 'sess-1' } })
  check('文件不存在时 list 返回空数组', empty.exists === false && Array.isArray(empty.records) && empty.records.length === 0)
  check('文件不存在时给提示而不是抛错', /append 会自动建/.test(empty.hint ?? ''))

  const appended = await rosterTool.execute({
    action: 'append',
    name: 't1',
    scope: '串口屏协议对齐、STM32 状态机取证',
    done: '货物图帧号取证',
    artifact: 'D:/x/结果/文档/',
  }, { agent: { id: 'sess-1' } })
  check('append 成功', appended.ok === true)
  check('首次 append 自动建文件', appended.created === true)
  check('文件多了一行', readFileSync(rosterPath, 'utf8').includes('t1 | 串口屏协议对齐'))

  const second = await rosterTool.execute({
    action: 'append', name: 't2', scope: '编译回归数字取证', done: 'build_log 摘录', artifact: 'D:/x/',
  }, { agent: { id: 'sess-1' } })
  check('再次 append 有备份', typeof second.backup === 'string' && existsSync(second.backup), String(second.backup))

  const listed = await rosterTool.execute({ action: 'list' }, { agent: { id: 'sess-1' } })
  check('list 读出 2 条', listed.count === 2, String(listed.count))
  check('字段切分正确', listed.records[0].name === 't1' && listed.records[1].scope === '编译回归数字取证')

  const matched = await rosterTool.execute({ action: 'match', query: '查串口屏协议和状态机' }, { agent: { id: 'sess-1' } })
  check('match 命中 t1', matched.records[0]?.name === 't1', JSON.stringify(matched.records.map((r) => r.name)))
  const noMatch = await rosterTool.execute({ action: 'match', query: '量子计算模拟' }, { agent: { id: 'sess-1' } })
  check('无关查询不误命中', noMatch.count === 0, String(noMatch.count))
  check('台账记了 roster_hit', ledgerLines().some((line) => line.event === 'roster_hit'))
  check('台账记了 roster_append', ledgerLines().some((line) => line.event === 'roster_append'))
}

console.log('\n== 开关：enabled=false 时零成本 ==')
{
  const holder = fakeContext()
  apply(holder.ctx, { ...config, enabled: false, metricsPath: join(dir, 'm-off.jsonl') })
  check('关闭时不注册任何段', holder.sections.length === 0, String(holder.sections.length))
  check('关闭时不注册工具', holder.tools.size === 0, String(holder.tools.size))
  check('关闭时连钩子都不注册', holder.handlers.size === 0, [...holder.handlers.keys()].join(','))

  const warnHolder = fakeContext()
  apply(warnHolder.ctx, { ...config, mode: 'warn', metricsPath: join(dir, 'm-warn.jsonl') })
  const d = await warnHolder.ctx.run('tools/pre-execute', { name: 'subagent', arguments: {}, agent: { id: 's-warn' } })
  check('warn 模式不阻断', d.kind === 'allow', d.kind)
  const warnLines = readFileSync(join(dir, 'm-warn.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  check('warn 模式仍记账', warnLines.some((line) => line.event === 'deny' && line.mode === 'warn'))
}

console.log('\n== 配置归一：mode 没有 off，复用是一个策略 ==')
{
  const { resolveConfig } = __internals
  const offMode = resolveConfig({ mode: 'off' })
  check("mode:'off' 归一成 enforce", offMode.mode === 'enforce', offMode.mode)
  check("mode:'off' 不会顺带关掉插件", offMode.enabled === true, String(offMode.enabled))
  check('mode 只有 enforce/warn 两个取值',
    resolveConfig({ mode: 'whatever' }).mode === 'enforce' && resolveConfig({ mode: 'warn' }).mode === 'warn')

  const fresh = resolveConfig({ reusePolicy: 'new' })
  check('reusePolicy=new 派生出 alwaysSpawnNew',
    fresh.reusePolicy === 'new' && fresh.alwaysSpawnNew === true && fresh.reuseExisting === false,
    JSON.stringify({ policy: fresh.reusePolicy, reuseExisting: fresh.reuseExisting, alwaysSpawnNew: fresh.alwaysSpawnNew }))
  const reused = resolveConfig({ reusePolicy: 'reuse' })
  check('reusePolicy=reuse 派生出 reuseExisting', reused.alwaysSpawnNew === false && reused.reuseExisting === true)
  check('旧键 alwaysSpawnNew:true 迁移成 new', resolveConfig({ alwaysSpawnNew: true }).reusePolicy === 'new')
  check("已删除的 'first' 不被接受", resolveConfig({ reusePolicy: 'first' }).reusePolicy === 'reuse',
    resolveConfig({ reusePolicy: 'first' }).reusePolicy)
  check('五个清理键都有默认值',
    resolveConfig({}).autoPurgeCompleted === true &&
    resolveConfig({}).purgeTiming === 'next-turn' &&
    resolveConfig({}).purgeNudgeLimit === 2 &&
    resolveConfig({}).showCompletedInPanel === false &&
    resolveConfig({}).purgeArchive === true)
}

console.log('\n== 派发回来没人接：redispatch 提醒 ==')
{
  const userMsg = (text) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  const boot = (holder, messages, step) => holder.ctx.run('agent/pre-step',
    { agent: { id: 'sess-redispatch' }, messages, step }, async () => ({ kind: 'enter', messages }))

  // turn 1 建立会话并写一条任务，然后派活；下一轮结果回来，本轮既没新派发也没动任务板。
  const scenario = async (extras, metricsName) => {
    const holder = fakeContext()
    apply(holder.ctx, { ...config, metricsPath: join(dir, metricsName), rosterPath: join(dir, `${metricsName}.md`), litterNudges: false, ...extras })
    await boot(holder, [userMsg('开工')], 1)
    await holder.ctx.run('tools/post-execute',
      { name: 'team_task_create', arguments: { subject: 'x' }, agent: { id: 'sess-redispatch' } },
      { structured: { id: 'task-d', status: 'pending' } })
    const spawn = await holder.ctx.run('tools/pre-execute',
      { name: 'subagent', arguments: { description: 'x' }, agent: { id: 'sess-redispatch' }, callId: 'c-spawn' })
    const second = [userMsg('开工'), userMsg('继续')]
    await boot(holder, second, 2)
    await holder.ctx.run('tools/post-execute',
      { name: 'subagent', arguments: { description: 'x' }, agent: { id: 'sess-redispatch' } },
      { structured: { name: 't1' } })
    const decision = await boot(holder, second, 3)
    // 提醒消息的 summary 是自由文案，和台账里的 code 不是同一个字符串
    const nudges = (decision.messages ?? []).filter((m) => m?.source?.summary === 'team-dispatch: redispatch after a teammate result')
    const lines = existsSync(join(dir, metricsName))
      ? readFileSync(join(dir, metricsName), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
      : []
    return { spawn, nudges, ledgerCodes: lines.filter((line) => line.event === 'nudge').map((line) => line.code) }
  }

  const on = await scenario({ redispatchNudge: true }, 'm-redispatch-on.jsonl')
  check('派发放行', on.spawn.kind === 'allow', on.spawn.kind)
  check('结果回来且本轮没派新活时提醒补派', on.nudges.length === 1, String(on.nudges.length))
  check('提醒讲的是重新差分而不是别闲着', (on.nudges[0]?.content?.[0]?.text ?? '').includes('重新差分'))
  check('台账记了 TEAM_REDISPATCH_NUDGE', on.ledgerCodes.includes(CODE.REDISPATCH_NUDGE), on.ledgerCodes.join(','))

  const off = await scenario({ redispatchNudge: false }, 'm-redispatch-off.jsonl')
  check('redispatchNudge:false 时不提醒', off.nudges.length === 0, String(off.nudges.length))
  check('redispatchNudge:false 时台账也没有这条', !off.ledgerCodes.includes(CODE.REDISPATCH_NUDGE), off.ledgerCodes.join(','))
}

console.log('\n== 钩子异常不冒泡 ==')
{
  const holder = fakeContext()
  apply(holder.ctx, { ...config, metricsPath: join(dir, 'm-bad.jsonl'), rosterPath: join(dir, 'roster-bad.md') })
  const d = await holder.ctx.run('tools/pre-execute', {
    name: 'subagent',
    get arguments () { throw new Error('host handed a broken exec') },
    agent: { id: 's-bad' },
  })
  check('读参数抛错时放行而不是崩', d.kind === 'allow', d.kind)
}

console.log('\n== 会话重放：续接的会话不能忘掉任务板 ==')
{
  // A headless run is a new process; resuming with --session-id starts with an
  // empty snapshot. Without a replay the gate would reject a spawn for "no task
  // record" while the session's own log has one.
  const holder = fakeContext()
  const m = join(dir, 'm-replay.jsonl')
  apply(holder.ctx, { ...config, metricsPath: m, rosterPath: join(dir, 'roster-replay.md') })

  const events = [
    { type: 'team/mode', data: { enabled: true } },
    { type: 'team/task', data: { task: { id: 'task-1', revision: 1, status: 'pending' } } },
    { type: 'team/task', data: { task: { id: 'task-2', revision: 1, status: 'pending' } } },
    { type: 'team/task', data: { task: { id: 'task-2', revision: 2, status: 'completed' } } },
  ]
  const session = { id: 'sess-replay', events }

  // The very first call of the resumed session is a spawn.
  const spawn = await holder.ctx.run('tools/pre-execute', {
    name: 'subagent', arguments: {}, agent: { id: 'sess-replay', session }, callId: 'c-replay',
  })
  check('重放后 spawn 直接放行', spawn.kind === 'allow' && spawn.reason === undefined, JSON.stringify(spawn))
  const line = readFileSync(m, 'utf8').trim().split('\n').map(JSON.parse).at(-1)
  check('台账 taskBoard = 2（重放出来的）', line?.taskBoard === 2, String(line?.taskBoard))
  check('原因记 task-board-present', line?.reason === 'task-board-present', line?.reason)

  // And litter: task-1 is still open, task-2 is closed → nudge owed.
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }]
  const decision = await holder.ctx.run('agent/pre-step', { agent: { id: 'sess-replay', session }, messages, step: 1 },
    async () => ({ kind: 'enter', messages }))
  const notices = (decision.messages ?? []).filter((msg) => msg?.source?.summary === 'TEAM_LITTER_NUDGE')
  check('重放后仍会催收未关闭的任务', notices.length === 1, String(notices.length))

  // A fully closed board owes nothing.
  const closedSession = {
    id: 'sess-closed',
    events: [
      { type: 'team/mode', data: { enabled: true } },
      { type: 'team/task', data: { task: { id: 'task-1', status: 'completed' } } },
    ],
  }
  const closed = await holder.ctx.run('agent/pre-step', {
    agent: { id: 'sess-closed', session: closedSession }, messages, step: 1,
  }, async () => ({ kind: 'enter', messages }))
  const closedNotices = (closed.messages ?? []).filter((msg) => msg?.source?.summary === 'TEAM_LITTER_NUDGE')
  check('板全关时不催', closedNotices.length === 0, String(closedNotices.length))

  // Team mode off in the log means the board never existed.
  const offSession = { id: 'sess-off', events: [{ type: 'team/mode', data: { enabled: false } }] }
  const off = await holder.ctx.run('tools/pre-execute', {
    name: 'subagent', arguments: {}, agent: { id: 'sess-off', session: offSession }, callId: 'c-off',
  })
  check('日志里 Team 关闭时放行', off.kind === 'allow', off.kind)
}

console.log('\n== 自动清理：完成之后催删 ==')
{
  const m3 = join(dir, 'metrics3.jsonl')
  const purgeHolder = fakeContext()
  apply(purgeHolder.ctx, { ...config, metricsPath: m3, rosterPath: join(dir, 'roster3.md') })
  const sid = 'sess-purge'
  const boot = (turn) => {
    const messages = []
    for (let i = 0; i < turn; i += 1) messages.push({ role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } })
    return purgeHolder.ctx.run('agent/pre-step', { agent: { id: sid }, messages, step: turn }, async () => ({ kind: 'enter', messages }))
  }
  const noticesOf = (decision) => (decision.messages ?? [])
    .filter((message) => message?.source?.kind === 'plugin:team-dispatch')

  // Two tasks created, then both completed.
  for (const id of ['task-a', 'task-b']) {
    await purgeHolder.ctx.run('tools/post-execute',
      { name: 'team_task_create', arguments: {}, agent: { id: sid } },
      { structured: { id, status: 'pending', subject: `小标题 ${id}` } })
  }
  for (const id of ['task-a', 'task-b']) {
    await purgeHolder.ctx.run('tools/post-execute',
      { name: 'team_task_update', arguments: { task_id: id, action: 'complete' } , agent: { id: sid } },
      { structured: { id, status: 'completed' } })
  }

  const archival = readFileSync(m3, 'utf8').trim().split('\n').map(JSON.parse)
  check('完成时把任务字段写进台账留档', archival.some((line) => line.event === 'purge:archived' && line.reason === 'task-a'),
    archival.map((line) => line.event).join(','))

  const after = await boot(1)
  const purge = noticesOf(after).filter((message) => message.source.summary === CODE.PURGE_NUDGE)
  const purgeText = purge[0]?.content?.[0]?.text ?? ''
  check('下一轮收到催删提醒', purge.length === 1, String(purge.length))
  check('提醒精确点名两条 id', purgeText.includes('task-a') && purgeText.includes('task-b'), purgeText.slice(0, 80))
  check('提醒要求 action=delete', purgeText.includes('delete'))

  // Same turn cannot nag twice.
  const again = await boot(1)
  check('同一轮不重复催', noticesOf(again).filter((m) => m.source.summary === CODE.PURGE_NUDGE).length === 0)

  // Model deletes → queue drains, and a later turn has nothing to say.
  await purgeHolder.ctx.run('tools/post-execute',
    { name: 'team_task_update', arguments: { task_id: 'task-a', action: 'delete' }, agent: { id: sid } },
    { structured: { id: 'task-a', status: 'deleted' } })
  await purgeHolder.ctx.run('tools/post-execute',
    { name: 'team_task_update', arguments: { task_id: 'task-b', action: 'delete' }, agent: { id: sid } },
    { structured: { id: 'task-b', status: 'deleted' } })
  const drained = await boot(2)
  check('删完之后不再催', noticesOf(drained).filter((m) => m.source.summary === CODE.PURGE_NUDGE).length === 0)

  // Complete is still recorded as complete: the purge path must not eat it.
  const stats = archival.filter((line) => line.event === 'task_completed')
  check('action=complete 仍记 task_completed', stats.length === 2, String(stats.length))
}

console.log('\n== 自动清理：催满上限就放弃 ==')
{
  const m4 = join(dir, 'metrics4.jsonl')
  const stubborn = fakeContext()
  apply(stubborn.ctx, { ...config, metricsPath: m4, rosterPath: join(dir, 'roster4.md'), purgeNudgeLimit: 2 })
  const sid = 'sess-stubborn'
  const boot = (turn) => {
    const messages = []
    for (let i = 0; i < turn; i += 1) messages.push({ role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } })
    return stubborn.ctx.run('agent/pre-step', { agent: { id: sid }, messages, step: turn }, async () => ({ kind: 'enter', messages }))
  }
  await stubborn.ctx.run('tools/post-execute',
    { name: 'team_task_create', arguments: {}, agent: { id: sid } },
    { structured: { id: 'task-x', status: 'pending' } })
  await stubborn.ctx.run('tools/post-execute',
    { name: 'team_task_update', arguments: { task_id: 'task-x', action: 'complete' }, agent: { id: sid } },
    { structured: { id: 'task-x', status: 'completed' } })

  let nudges = 0
  for (let turn = 1; turn <= 5; turn += 1) {
    const decision = await boot(turn)
    nudges += (decision.messages ?? []).filter((m) => m?.source?.summary === CODE.PURGE_NUDGE).length
  }
  check('催满 purgeNudgeLimit 次就停', nudges === 2, String(nudges))
  const lines = readFileSync(m4, 'utf8').trim().split('\n').map(JSON.parse)
  check('台账记了 purge:unfulfilled', lines.some((line) => line.event === 'purge:unfulfilled' && line.reason === 'task-x'),
    lines.map((line) => line.event).join(','))
}

console.log('\n== 自动清理：关掉开关就什么都不做 ==')
{
  const m5 = join(dir, 'metrics5.jsonl')
  const offHolder = fakeContext()
  apply(offHolder.ctx, { ...config, metricsPath: m5, rosterPath: join(dir, 'roster5.md'), autoPurgeCompleted: false })
  const sid = 'sess-purgeoff'
  await offHolder.ctx.run('tools/post-execute',
    { name: 'team_task_create', arguments: {}, agent: { id: sid } },
    { structured: { id: 'task-k', status: 'pending' } })
  await offHolder.ctx.run('tools/post-execute',
    { name: 'team_task_update', arguments: { task_id: 'task-k', action: 'complete' }, agent: { id: sid } },
    { structured: { id: 'task-k', status: 'completed' } })
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }]
  const decision = await offHolder.ctx.run('agent/pre-step', { agent: { id: sid }, messages, step: 1 }, async () => ({ kind: 'enter', messages }))
  const purge = (decision.messages ?? []).filter((m) => m?.source?.summary === CODE.PURGE_NUDGE)
  check('关闭时不催删', purge.length === 0, String(purge.length))
  const lines = readFileSync(m5, 'utf8').trim().split('\n').map(JSON.parse)
  check('关闭时不写 purge 台账', !lines.some((line) => String(line.event ?? '').startsWith('purge:')),
    lines.map((line) => line.event).join(','))
}

console.log('\n== 自动清理：续接会话也要接着催 ==')
{
  const m6 = join(dir, 'metrics6.jsonl')
  const resumed = fakeContext()
  apply(resumed.ctx, { ...config, metricsPath: m6, rosterPath: join(dir, 'roster6.md') })
  const events = [
    { type: 'team/mode', data: { enabled: true } },
    { type: 'team/task', data: { task: { id: 'task-r', status: 'pending', subject: '旧的活' } } },
    { type: 'team/task', data: { task: { id: 'task-r', status: 'completed', subject: '旧的活' } } },
  ]
  const session = { id: 'sess-resume-purge', events }
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }]
  const decision = await resumed.ctx.run('agent/pre-step',
    { agent: { id: 'sess-resume-purge', session }, messages, step: 1 }, async () => ({ kind: 'enter', messages }))
  const purge = (decision.messages ?? []).filter((m) => m?.source?.summary === CODE.PURGE_NUDGE)
  check('新进程从重放的板子里补出待删队列', purge.length === 1, String(purge.length))
  check('提醒带上重放出来的任务名', (purge[0]?.content?.[0]?.text ?? '').includes('旧的活'))
}

{
console.log('\n== 台账字段 ==')
{
  const line = ledgerLines().find((entry) => entry.event === 'deny')
  const fields = ['ts', 'session', 'turn', 'event', 'tool', 'taskBoard', 'reason']
  const missing = fields.filter((field) => line?.[field] === undefined)
  check('每行都有 ts/session/turn/event/tool/taskBoard/reason', missing.length === 0, missing.join(','))
  const codes = new Set(ledgerLines().map((entry) => entry.code).filter(Boolean))
  for (const line of readFileSync(join(dir, 'metrics2.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)) {
    if (line.code) codes.add(line.code)
  }
  check('四类 code 都可 grep 到', codes.has(CODE.DISPATCH_REQUIRED) && codes.has(CODE.TASK_NEEDS_SCOPE) && codes.has(CODE.CLAIM_NEEDS_REVISION) && codes.has(CODE.LITTER_NUDGE), [...codes].join(','))
}
}

console.log(`\n结果: ${passed} 通过, ${failed} 失败\n`)
rmSync(dir, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
