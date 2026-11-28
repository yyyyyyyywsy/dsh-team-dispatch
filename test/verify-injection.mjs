/**
 * 端到端验证协议段注入链路。
 *
 * 走的是真 apply + 真 section text 回调，只把 ctx 换成假的。前四条断言对应
 * 「父会话开着子代理能拿到」「父会话关着子代理拿不到」「改配置下一轮就生效」
 * 「meaningfulSubject 开关能翻文案」；后三条钉 pre-step 那条 presence notice——
 * 协议段在界面上没有折叠行，用户能看见的注入提示只有这一条。
 *
 *   node 工具/verify-injection.mjs
 */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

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

const { apply } = await import(`file:///${PLUGIN.replace(/\\/g, '/')}/index.js`)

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

// 跟 smoke.mjs 一样的假 ctx，只是多给了 connection，免得注册早报错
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
    get (name) {
      if (name === 'agents') return { get: () => undefined }
      return undefined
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
        connection: {
          fetch: {
            register () {
              return () => {}
            },
          },
        },
        slots: {
          register () {
            return () => {}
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
      let decision = { kind: 'allow' }
      for (const handler of list) {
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

const dir = mkdtempSync(join(tmpdir(), 'td-inject-'))

const baseConfig = {
  enabled: true,
  mode: 'enforce',
  rosterPath: join(dir, 'roster.md'),
  metricsPath: join(dir, 'metrics.jsonl'),
  rosterBackupDir: join(dir, 'backup'),
}

// 父会话 + 子代理的树：agents.get('conv-parent') 能拿到父会话的 header
const parentHeader = {}
const childHeader = { origin: 'subagent', parentSession: 'conv-parent' }
const withTree = (fake) => {
  fake.ctx.get = (name) => (name === 'agents'
    ? {
        get: (id) => {
          if (id === 'conv-parent') return { session: { header: parentHeader } }
          if (id === 'child-uuid-1111') return { session: { header: childHeader } }
          return undefined
        },
      }
    : undefined)
  return fake
}

const childAgent = { id: 'child-uuid-1111', session: { header: childHeader } }

console.log('\n== 断言 1：父会话开着，子代理拿到注入 ==')
{
  const fake = withTree(fakeContext())
  apply(fake.ctx, { ...baseConfig, defaultDispatchOn: true, sessions: JSON.stringify({ 'conv-parent': { dispatchOn: true } }) })
  check('协议段已注册', fake.sections.length === 1, String(fake.sections.length))
  const text = fake.sections[0].text({ agent: childAgent, scope: undefined, signal: undefined })
  check('子代理注入非空', typeof text === 'string' && text.length > 0, `len=${text.length}`)
  check('含「## 连续派发」', text.includes('## 连续派发'), `len=${text.length}`)
}

console.log('\n== 断言 2：父会话关着，子代理拿不到 ==')
{
  const fake = withTree(fakeContext())
  apply(fake.ctx, { ...baseConfig, sessions: JSON.stringify({ 'conv-parent': { dispatchOn: false } }) })
  // 空串必须来自开关，不是「压根没注册段」——那样这条断言就白过了
  check('段还是注册着的', fake.sections.length === 1, String(fake.sections.length))
  const text = fake.sections[0].text({ agent: childAgent })
  check('子代理注入为空串', text === '', JSON.stringify(text.slice(0, 40)))
  const other = fake.sections[0].text({ agent: { id: 'conv-other' } })
  check('别的会话照常注入（说明空串是开关生效）', other.includes('## 连续派发'), `len=${other.length}`)
}

console.log('\n== 断言 3：同一个 ctx 改配置，下一轮立刻变 ==')
{
  const rawConfig = { ...baseConfig, reusePolicy: 'reuse' }
  const fake = withTree(fakeContext())
  apply(fake.ctx, rawConfig)
  const before = fake.sections[0].text({ agent: childAgent })
  check('先写「复用优先」', before.includes('## 复用优先') && !before.includes('## 每次新派'),
    `reuse=${before.includes('## 复用优先')} fresh=${before.includes('## 每次新派')}`)

  rawConfig.reusePolicy = 'new'
  const after = fake.sections[0].text({ agent: childAgent })
  check('改成 new 后写「每次新派」', after.includes('## 每次新派') && !after.includes('## 复用优先'),
    `reuse=${after.includes('## 复用优先')} fresh=${after.includes('## 每次新派')}`)
}

console.log('\n== 断言 4：meaningfulSubject 开关翻文案 ==')
{
  const rawConfig = { ...baseConfig, meaningfulSubject: false }
  const fake = withTree(fakeContext())
  apply(fake.ctx, rawConfig)
  const off = fake.sections[0].text({ agent: childAgent })
  check('关着时没有「## 子代理要有名字」', !off.includes('## 子代理要有名字'))

  rawConfig.meaningfulSubject = true
  const on = fake.sections[0].text({ agent: childAgent })
  const hits = on.split('## 子代理要有名字').length - 1
  check('开着时出现一次', hits === 1, `count=${hits}`)
}

// presence notice：协议段是提示词，界面不出折叠行，用户能看见的那条靠 pre-step 塞进 messages
const userMsg = (text) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
// 四种触发各有开场：首轮 / 设置变了 / 你插话 / 子代理回报。第二轮的凭据说的是
// 「你插了话 · 协议已重装」，所以按前缀钉死只认首轮那句就会漏掉后面每一条。
const PRESENCE_PREFIX = /^(调度协议已注入|设置变了 · 协议已重装|你插了话 · 协议已重装|子代理回报 · 协议已重装|派发已打开 · 协议已注入|派发已关 · 协议不注入)/
const presences = (decision) => (decision?.messages ?? [])
  .filter((message) => message?.source?.kind === 'plugin:team-dispatch'
    && PRESENCE_PREFIX.test(String(message?.source?.summary ?? '')))

const bootAsChild = async (fake, messages, step) => fake.ctx.run(
  'agent/pre-step',
  { agent: childAgent, messages, step },
  async () => ({ kind: 'enter', messages }),
)

console.log('\n== 断言 5：presence 每轮一条，且带当前配置 ==')
{
  const fake = withTree(fakeContext())
  apply(fake.ctx, {
    ...baseConfig,
    metricsPath: join(dir, 'm-presence.jsonl'),
    rosterPath: join(dir, 'roster-presence.md'),
    dispatchMode: 'B',
    sessions: JSON.stringify({ 'conv-parent': { dispatchOn: true } }),
  })

  const first = presences(await bootAsChild(fake, [userMsg('开工')], 1))
  check('首步恰好一条 presence', first.length === 1, String(first.length))
  check('source.kind 是 plugin:team-dispatch', first[0]?.source?.kind === 'plugin:team-dispatch', first[0]?.source?.kind)
  check('source.form 是 notice', first[0]?.source?.form === 'notice', first[0]?.source?.form)
  const summary = String(first[0]?.source?.summary ?? '')
  check('首轮 summary 以「调度协议已注入」开头', summary.startsWith('调度协议已注入'), summary)
  check('summary 不超过 120 字', summary.length <= 120, String(summary.length))
  const presenceText = String(first[0]?.content?.[0]?.text ?? '')
  check('文本含四条硬门槛', ['team_task_create', 'write_scopes', 'expected_revision', 'delete'].every((word) => presenceText.includes(word)), presenceText.slice(0, 80))
  check('文本带当前派发模式 B', presenceText.includes('模式 B'), presenceText.slice(0, 60))

  const sameTurn = presences(await bootAsChild(fake, [userMsg('开工')], 2))
  check('同一轮第二步不再发', sameTurn.length === 0, String(sameTurn.length))

  const nextTurn = presences(await bootAsChild(fake, [userMsg('开工'), userMsg('继续')], 1))
  check('下一轮首步再发一条', nextTurn.length === 1, String(nextTurn.length))
}

console.log('\n== 断言 6：父会话关着，协议段空串，但凭据仍在并说明未注入 ==')
{
  const fake = withTree(fakeContext())
  apply(fake.ctx, {
    ...baseConfig,
    metricsPath: join(dir, 'm-presence-off.jsonl'),
    rosterPath: join(dir, 'roster-presence-off.md'),
    sessions: JSON.stringify({ 'conv-parent': { dispatchOn: false } }),
  })
  const off = await bootAsChild(fake, [userMsg('开工')], 1)
  const receipts = (off?.messages ?? []).filter((message) => message?.source?.kind === 'plugin:team-dispatch')
  // 装了插件就该看得见一条凭据——关掉派发不等于插件不存在。
  check('关着的时候仍有一条凭据', receipts.length === 1, String(receipts.length))
  check('凭据说的是「未注入」', String(receipts[0]?.source?.summary ?? '').startsWith('调度协议未注入'),
    String(receipts[0]?.source?.summary ?? ''))
  check('「已注入」那条不该出现', presences(off).length === 0, String(presences(off).length))
  check('协议段仍在册（不是段丢了）', fake.sections.length === 1, String(fake.sections.length))
  check('协议段 text 是空串', fake.sections[0].text({ agent: childAgent }) === '', '非空')
}

console.log('\n== 断言 7：presence 跟着 live config 装配，不是常量 ==')
{
  const modeOf = async (dispatchMode) => {
    const fake = withTree(fakeContext())
    apply(fake.ctx, {
      ...baseConfig,
      metricsPath: join(dir, `m-mode-${dispatchMode}.jsonl`),
      rosterPath: join(dir, `roster-mode-${dispatchMode}.md`),
      dispatchMode,
      sessions: JSON.stringify({ 'conv-parent': { dispatchOn: true } }),
    })
    const one = presences(await bootAsChild(fake, [userMsg('开工')], 1))[0]
    return { summary: String(one?.source?.summary ?? ''), text: String(one?.content?.[0]?.text ?? '') }
  }
  const b = await modeOf('B')
  const a = await modeOf('A')
  check('B 版 summary 标「模式 B」', b.summary.includes('模式 B'), b.summary)
  check('A 版 summary 标「模式 A」', a.summary.includes('模式 A'), a.summary)
  check('两版文本不一样', a.text !== b.text && a.text.length > 0, `a=${a.text.length} b=${b.text.length}`)
}

// 这只证明插件的回调和 notice 构造对。宿主是否每次装配都真调 text 回调、
// context.agent 是否真带 session.header、界面是否真把 form:'notice' 折成一行，
// 在假 ctx 里全是假定——它挡的是「插件逻辑写错」，挡不住「宿主没调」。
console.log('\n注：假 ctx 只证明插件侧行为；宿主侧调用时机与界面折叠未验。')
console.log(`\n${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
