// 客户端零残留自检。
//
// 要证明的事只有一件：enabled 关掉之后，输入框图标 / 设置页条目 / 侧栏 tab
// 三处都不该留下任何东西——不是"渲染成 null"，是注册都没发生，DOM 里也没有
// 那块 <style>。
//
// react 在 profile 里解析不到，所以这里用替身把 client.js 跑起来，只观察
// 槽位账本本身，不去渲染真实组件。
//
// 后半段补的是台账改版后的四处接缝：召回提醒的中英文案、快捷面板不再有
// A/B 分段、顶栏视图的宽度是量出来的且只在有运行中的行时才走表、行里的
// 轮数/步数/花费来自两份不同的投影。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// 包内 test/.. 就在祖先链上；工作区 工具/../结果/<pkg> 不在，往上没命中就往下扫两层
function findPluginRoot (start) {
  const isRoot = (d) => {
    try { return JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).name === 'dsh-team-dispatch' } catch { return false }
  }
  for (let d = start; ; d = path.dirname(d)) {
    if (isRoot(d)) return d
    if (path.dirname(d) === d) break
  }
  const scan = (dir, depth) => {
    if (depth === 0) return null
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return null }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === 'node_modules' || e.name.startsWith('.')) continue
      const child = path.join(dir, e.name)
      if (isRoot(child)) return child
      const hit = scan(child, depth - 1)
      if (hit) return hit
    }
    return null
  }
  const found = scan(path.join(start, '..'), 2)
  if (found) return found
  throw new Error(`找不到 dsh-team-dispatch 的 package.json：${start} 往上和往下两层都没探到`)
}
const CLIENT = path.join(findPluginRoot(HERE), 'client.js')

let passed = 0
let failed = 0

// 组件渲染时挂进来的 effect 与元素，供后面按需检查结构；替身不提交渲染，
// 所以只留一次性的收集口。
const renderState = { effects: [], teardowns: [] }
// locale.register 收下的字典，键就是 ns。
const dictionaries = {}

function check (name, ok, detail) {
  if (ok) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.log(`  FAIL ${name}${detail === undefined ? '' : ' — ' + detail}`)
  }
}

function loadClient () {
  const source = fs.readFileSync(CLIENT, 'utf8')
  let captured
  // 组件量宽度时读的是 window.innerWidth，替身也得有，否则走 960 那条分支。
  const fakeWindow = { innerWidth: 900, __ModuleLoader__: { load: (mod) => { captured = mod } } }
  const fakeRequire = () => ({
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    Fragment: 'fragment',
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: (fn) => { renderState.effects.push(fn) },
    useRef: (initial) => ({ current: initial ?? null }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  })
  // eslint-disable-next-line no-new-func
  new Function('window', 'require', source)(fakeWindow, fakeRequire)
  if (captured === undefined) throw new Error('client.js 没有调用 __ModuleLoader__.load')
  return captured.factory(fakeRequire)
}

/** 跑掉挂起的 effect，返回它们抛出的错误——一个 effect 挂了不该拖住别的检查。 */
function flushEffects () {
  const errors = []
  while (renderState.effects.length > 0) {
    const fn = renderState.effects.shift()
    try {
      const dispose = fn()
      if (typeof dispose === 'function') renderState.teardowns.push(dispose)
    } catch (error) {
      errors.push(error)
    }
  }
  return errors
}

/** 深度优先走一遍元素树。ref 那类没有 type 的对象直接跳过，免得绕进循环。 */
function walk (node, visit) {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (node.type === undefined) return
  visit(node)
  for (const child of node.children) walk(child, visit)
}

function collect (tree, predicate) {
  const hits = []
  walk(tree, (node) => { if (predicate(node)) hits.push(node) })
  return hits
}

/** 槽位账本：每次 register 记一条，返回的 disposer 从账本里删掉。 */
function makeSlots (ledger) {
  return {
    register (seat, component) {
      const entry = { seat: seat.name, id: seat.id ?? seat.key, component }
      ledger.push(entry)
      return () => {
        const index = ledger.indexOf(entry)
        if (index >= 0) ledger.splice(index, 1)
      }
    },
    // client.js 把 slots.inject 的返回值当 disposer 收进 registry，disposeAll 靠它
    // 撤座位。替身就照这个契约返回 register 的 disposer；这条断言的依据是
    // client.js 自己的用法（拿返回值当函数调），不是对真 kit 的猜测。
    inject (seat, fn) {
      return fn()
    },
    entries (seat) {
      return ledger.filter((entry) => entry.seat === seat)
    },
  }
}

function makeContext (value, ledger, styleTags) {
  const disposers = []
  const slots = makeSlots(ledger)
  const ctx = {
    slots,
    locale: {
      register: (ns, group) => {
        dictionaries[ns] = group
        return () => {}
      },
      bind: () => (key) => key,
    },
    remote: {
      settings: {
        describe: async () => ({
          ok: true,
          value: {
            namespaces: [{
              ns: 'team-dispatch',
              revision: 1,
              value,
              base: value,
              user: {},
              schema: { dict: { enabled: {}, dispatchMode: {}, reusePolicy: {} } },
            }],
          },
        }),
        mutate: async () => ({ ok: false, error: { code: 'offline' } }),
      },
      $on: () => () => {},
    },
    inject (services, fn) {
      if (services.includes('sessions')) return
      if (services.includes('configForms')) return
      if (services.includes('sidebarRightTabs')) {
        fn({
          sidebarRightTabs: {
            register (definition) {
              ledger.push({ seat: 'sidebarRightTabs', id: definition.id })
              return () => {
                const index = ledger.findIndex((entry) => entry.seat === 'sidebarRightTabs')
                if (index >= 0) ledger.splice(index, 1)
              }
            },
          },
          // Deliberately NO `slots` here. A scoped context built by
          // `ctx.inject(['sidebarRightTabs'], fn)` only carries the services it
          // declared, so `owner.slots` is undefined in the real host — reaching a
          // seat through it threw, the catch swallowed it, and the tab body quietly
          // never registered while the tab type did. The doubles mirrors that.
        })
        return
      }
      fn({})
    },
    effect (fn, _label) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    logger: { info: () => {}, warn: () => {} },
  }
  return { ctx, disposers }
}

/** 假 document，只为观察 <style> 标签的增删。 */
function makeDocument (styleTags) {
  const make = () => {
    const tag = {
      dataset: {},
      textContent: '',
      remove () {
        const index = styleTags.indexOf(tag)
        if (index >= 0) styleTags.splice(index, 1)
      },
    }
    return tag
  }
  return {
    head: { appendChild: (tag) => styleTags.push(tag) },
    querySelector: () => null,
    createElement: () => make(),
    addEventListener: () => {},
    removeEventListener: () => {},
  }
}

// The tab *type* and the tab *body/title* are three different seats: a body that
// never lands still leaves a type registered, so counting only the type is how a
// missing tab body passes unnoticed.
// Four surfaces now, and the sidebar tab is gone: the ledger's home is the strip
// beside Chat / Trajectory / Bill. The old seat is listed anyway — a seat that is
// no longer registered anywhere still has to stay empty, and leaving it in the
// list is what turns "we removed it" into an assertion instead of a claim.
const SEATS = [
  'conversation.input.right',
  'settings.section',
  'settings.section.icon',
  'conversation.view',
  'sidebarRightTabs',
  'sidebar.right.pane.tab',
  'sidebar.right.pane.tab.title',
]

const client = loadClient()
const harness = client.__harness
check('client 导出 __harness', harness !== undefined)
check('__harness 里能拿到 disposeAll', typeof harness?.disposeAll === 'function', typeof harness?.disposeAll)

async function settle (ms) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

// 开关关掉：一个槽位都不许注册，<style> 也不许注入。
{
  const ledger = []
  const styleTags = []
  globalThis.document = makeDocument(styleTags)
  const { ctx } = makeContext({ enabled: false }, ledger, styleTags)
  client.apply(ctx)
  await settle(60)
  const surfaces = ledger.filter((entry) => SEATS.includes(entry.seat))
  check('enabled:false 时零个槽位注册', surfaces.length === 0, JSON.stringify(surfaces.map((s) => s.seat)))
  check('enabled:false 时不留 <style>', styleTags.length === 0, `style=${styleTags.length}`)
  check('enabled:false 时 registry 未标记已注册', harness.registry.registered === false)
}

// 开着：三处都注册，数量对得上。
{
  const ledger = []
  const styleTags = []
  globalThis.document = makeDocument(styleTags)
  const { ctx } = makeContext({ enabled: true, dispatchMode: 'A', reusePolicy: 'reuse' }, ledger, styleTags)
  client.apply(ctx)
  await settle(60)
  const chip = ledger.filter((entry) => entry.seat === 'conversation.input.right')
  const section = ledger.filter((entry) => entry.seat === 'settings.section')
  const icon = ledger.filter((entry) => entry.seat === 'settings.section.icon')
  check('enabled:true 时图标注册 1 个', chip.length === 1, String(chip.length))
  check('enabled:true 时设置页条目注册 1 个', section.length === 1, String(section.length))
  check('enabled:true 时设置页图标注册 1 个', icon.length === 1, String(icon.length))
  const retired = ledger.filter((entry) => entry.seat.startsWith('sidebar'))
  check('侧栏座位一个都不注册（已迁到顶栏）', retired.length === 0, JSON.stringify(retired.map((s) => s.seat)))
  check('图标与设置页条目用同一个 id', chip[0]?.id === 'team-dispatch' && section[0]?.id === 'team-dispatch')
  // The ledger has two homes now: the right sidebar pane and the strip beside
  // Chat / Trajectory / Bill. A view entry owns a tab, so it has to be its own
  // check — a registered type with no view is exactly the silent failure that
  // already cost a round on the sidebar body.
  const view = ledger.filter((entry) => entry.seat === 'conversation.view')
  check('enabled:true 时顶栏视图注册 1 个', view.length === 1, String(view.length))
  check('顶栏视图 id 与其它座位一致', view[0]?.id === 'team-dispatch', String(view[0]?.id))
  check('enabled:true 时注入 1 个 <style>', styleTags.length === 1, `style=${styleTags.length}`)

  check('register 之后 registry 标记已注册', harness.registry.registered === true)

  // 关掉：槽位与样式一起撤干净。
  harness.disposeAll()
  await settle(10)
  const left = ledger.filter((entry) => SEATS.includes(entry.seat))
  check('disposeAll 之后零个槽位残留', left.length === 0, JSON.stringify(left.map((s) => s.seat)))
  check('disposeAll 之后 <style> 也撤掉', styleTags.length === 0, `style=${styleTags.length}`)
  check('disposeAll 之后 registry 复位', harness.registry.registered === false)
}

// ---------------------------------------------------------------- 台账改版四处
//
// 下面四段盯的是改版之后容易悄悄回退的地方：文案、快捷面板的分段控件、顶栏
// 视图的宽度与走表、行里那几列的取值来源。

// 1) 召回提醒的文案换了。「连续派发」是给用户看的行为说明，不是配置项名字，
// 所以只钉这两个短语，别的一律不管。
{
  const ns = dictionaries['team-dispatch']
  check('locale.register 收到了字典', ns !== undefined)
  check('中文召回文案是「连续派发」', ns?.zh?.['field.redispatchNudge'] === '连续派发',
    String(ns?.zh?.['field.redispatchNudge']))
  check('英文召回文案是 Keep dispatching', ns?.en?.['field.redispatchNudge'] === 'Keep dispatching',
    String(ns?.en?.['field.redispatchNudge']))
  check('中文说明讲的是继续派发', /继续派发/.test(ns?.zh?.['field.redispatchNudge.desc'] ?? ''),
    String(ns?.zh?.['field.redispatchNudge.desc']))
}

// 2) 快捷面板不再有 A/B 分段。断言打在两处：没有 .td-tab__mode 元素，也没有
// 引用 panel.modeA.desc 的行——分组标题留着无所谓，那是另一块的字典。
{
  const t = (key) => key
  const tree = harness.panelNode(t, {}, 'chat-1')
  const modes = collect(tree, (node) => {
    const cls = typeof node.props.className === 'string' ? node.props.className : ''
    return cls.split(/\s+/).includes('td-tab__mode') || cls.split(/\s+/).includes('td-tab__modes')
  })
  check('快捷面板里没有 A/B 分段控件', modes.length === 0, `命中 ${modes.length} 个`)
  const stanceRows = collect(tree, (node) => node.props.title === 'panel.modeA.desc' || node.props.title === 'panel.modeB.desc')
  check('快捷面板里没有引用 modeA/modeB 的行', stanceRows.length === 0, `命中 ${stanceRows.length} 个`)
  // 光查行不够：把分组标题加回去，行是空的，断言照样绿。分组标题的字面量是
  // panel.mode / panel.modeDesc，两个都查。
  const stanceLabels = collect(tree, (node) => node.props['aria-label'] === 'panel.mode'
    || node.children.some((child) => child === 'panel.mode' || child === 'panel.modeDesc'))
  check('快捷面板里没有派发模式分组', stanceLabels.length === 0, `命中 ${stanceLabels.length} 个`)
  // 互斥项改成下拉之后，原来的「组标题 + 两行 radio」整个没了。断言打在三处：
  // 两个互斥问题各有一个 select、选项值对得上、面板里不再有 radio 标记。
  const selects = collect(tree, (node) => node.type === 'select')
  check('快捷面板有两个下拉（复用策略 / 派发模式）', selects.length === 2, `命中 ${selects.length} 个`)
  // 渲染树里 option 是 select 的 children，不是 props.children —— mini-react 的
  // createElement 把散参收进 children，props 里只留显式传入的那些。
  const values = selects.map((node) => (node.children ?? []).map((child) => child?.props?.value))
  check('复用的是 reuse/new 两项', JSON.stringify(values[0]) === JSON.stringify(['reuse', 'new']),
    JSON.stringify(values[0]))
  check('派发模式是 A/B 两项', JSON.stringify(values[1]) === JSON.stringify(['A', 'B']),
    JSON.stringify(values[1]))
  const radios = collect(tree, (node) => node.props.role === 'menuitemradio'
    || (typeof node.props.className === 'string' && node.props.className.includes('td-panel__mark--radio')))
  check('快捷面板里没有 radio 行', radios.length === 0, `命中 ${radios.length} 个`)
}


// 2b) 快捷面板改成本会话配置之后，最危险的退化是「点了没反应」：write 发出去，
// sanitiseChoices 的白名单不认识那个键，落盘时被丢掉，界面上看不出任何异常。
// 所以白名单本身要单独钉一遍，不靠「面板里能点」间接推断。
{
  const own = client.__internals
  const clean = own.sanitiseChoices({
    'chat-1': {
      dispatchOn: true,
      dispatchMode: 'B',
      reusePolicy: 'new',
      autoPurgeCompleted: false,
      resumeInterrupted: false,
      subagentGoalMode: true,
      meaningfulSubject: false,
      followMainModel: false,
      ts: 1,
    },
  })
  const row = clean['chat-1'] ?? {}
  for (const key of ['reusePolicy', 'autoPurgeCompleted', 'resumeInterrupted', 'subagentGoalMode', 'meaningfulSubject', 'followMainModel']) {
    check(`白名单放行本会话键 ${key}`, row[key] !== undefined, JSON.stringify(row))
  }
  check('白名单拒掉不合法的 reusePolicy', client.__internals.sanitiseChoices({ 'c': { reusePolicy: 'maybe' } })['c'] === undefined)
  check('白名单拒掉不合法的 dispatchMode', client.__internals.sanitiseChoices({ 'c': { dispatchMode: 'C' } })['c'] === undefined)
}

// 2c) 面板六项必须都写本会话条目，不能有哪一项还在写共享列。判据是每行的
// onClick 走 write 时带不带 entry —— 只看文案是看不出差别的。
{
  const calls = []
  const t = (key) => key
  const store = harness.store
  const before = store.value
  store.value = { ...before, enabled: true }
  const tree = harness.panelNode(t, { }, 'chat-1')
  // 两个下拉走 onChange，四个开关走 onClick；合计六项，少一项就是有行没接上。
  const writable = collect(tree, (node) => typeof node.props.onClick === 'function' || typeof node.props.onChange === 'function')
  // 构成：2 个下拉（onChange）+ 5 个开关（onClick）+ 1 个「进入详细设置」（onClick）。
  check('快捷面板有 8 个可写控件（2 下拉 + 5 开关 + 1 入口）', writable.length === 8, `命中 ${writable.length} 个`)
  store.value = before
  // 光数控件不够：把某一项改回写共享列，控件还在、数量不变，行为却退化了。
  // 源码里不许再出现写共享列的那条路径。
  const source = fs.readFileSync(CLIENT, 'utf8')
  check('面板里没有写共享列的路径', !source.includes('setShared('), String(source.split('setShared(').length - 1))
  check('面板里七项都走 setOwn', (source.match(/setOwn\(/g) ?? []).length === 7,
    String((source.match(/setOwn\(/g) ?? []).length))
}

// 3) 顶栏视图：宽度是量出来的（这里替身给的是 window.innerWidth=900），旧实现
// 硬编码 860；分段控件也没了。
{
  renderState.effects.length = 0
  const t = (key) => key
  const tree = harness.DispatchView({ t, remote: {} })
  const view = collect(tree, (node) => node.props.className === 'td-view')
  check('顶栏视图根节点是 td-view', view.length === 1)
  check('td-view 挂了量宽用的 ref', view[0]?.props.ref !== undefined && view[0].props.ref !== null)
  const modes = collect(tree, (node) => {
    const cls = typeof node.props.className === 'string' ? node.props.className : ''
    return cls.split(/\s+/).includes('td-tab__mode') || cls.split(/\s+/).includes('td-tab__modes')
  })
  check('顶栏视图里没有 A/B 分段控件', modes.length === 0, `命中 ${modes.length} 个`)
  const rowsNode = collect(tree, (node) => node.props.rows !== undefined && node.props.width !== undefined)
  check('行表拿到了量出来的宽度', rowsNode.length === 1 && rowsNode[0].props.width === 900,
    String(rowsNode[0]?.props.width))
  const bars = collect(tree, (node) => node.props.className === 'td-view__bar')
  // 顶栏三个按钮：连续派发、本会话派发、刷新。「显示已完成任务」挪到了任务板
  // 那一块的标题上——它只影响下面那张表，挂在顶栏会读成「筛子智能体」。
  check('视图按钮：连续派发 / 派发开关 / 刷新',
    bars.length === 1 && collect(bars[0], (node) => node.type === 'button').length === 3,
    String(bars.length === 1 ? collect(bars[0], (node) => node.type === 'button').length : 'no-bar'))
  // Section 是函数组件，元素树里它的 props 是 {t, nameKey, note, action}，
  // 没有 className——按 nameKey 认，别按渲染后的 DOM 认。
  const secs = collect(tree, (node) => node.props.nameKey === 'view.agents' || node.props.nameKey === 'view.tasks')
  const tasksSec = secs.find((node) => node.props.nameKey === 'view.tasks')
  const agentsSec = secs.find((node) => node.props.nameKey === 'view.agents')
  check('任务板标题上挂着「显示已完成任务」开关',
    tasksSec !== undefined && tasksSec.props.action?.type === 'button', String(tasksSec?.props?.action?.type))
  check('子智能体那块标题上没有按钮', agentsSec !== undefined && agentsSec.props.action === undefined,
    String(agentsSec?.props?.action))
  renderState.effects.length = 0
}

// 4) 行里的数：轮数/步数来自 sessionStats，花费与缓存命中来自 tokenUsage，
// 运行中的行带 running=true（视图的每秒走表就靠它）。
{
  const child = (id, extra) => ({ id, name: `n-${id}`, label: `t-${id}`, ...extra })
  const now = Date.now()
  const projections = {
    'sess-a': {
      subagentCatalog: [
        child('c1'),
        child('c2'),
        { id: 'c3', name: 'n-c3', label: 't-c3', mode: 'external' },
      ],
    },
    c1: {
      sessionStats: { turns: 7, steps: 21 },
      tokenUsage: { uncachedInputTokens: 1e6, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      // 跑着的判据是 subagentTiming.active，不是裸 running —— 宿主根本不发
      // 那个键，照它判的话所有行都会被算成已完成。
      subagentTiming: { settledMs: 0, active: { since: now - 5000, through: now } },
      running: true,
    },
    c2: {
      tokenUsage: { inputTokens: 1000, cacheReadTokens: 400 },
    },
  }
  harness.setProjectionSource((id) => projections[id])
  const rows = harness.readRows('sess-a', now)

  check('external 那条不进表', rows.length === 2, `rows=${rows.length}`)
  check('轮数取自 sessionStats', rows[0]?.cells.turns === '7', String(rows[0]?.cells.turns))
  check('步数取自 sessionStats', rows[0]?.cells.steps === '21', String(rows[0]?.cells.steps))
  check('花费按扁平 tokenUsage 算', rows[0]?.cells.spend === '$0.270', String(rows[0]?.cells.spend))
  check('运行中的行带 running=true', rows[0]?.running === true, String(rows[0]?.running))
  // 只有 settledMs 没有 active 就是已收工。宿主压根不发裸 running 键，
  // 照那个键判的话所有行都会当成已完成，走表也永远不起。
  check('只有 settledMs 的行算已完成', rows[1]?.running === false, String(rows[1]?.running))

  // 只有 inputTokens 时按缓存读写扣出来，否则整段 prompt 会被按全价算。
  check('只有 inputTokens 时扣掉缓存部分再计价', rows[1]?.cells.spend === '$0.0002', String(rows[1]?.cells.spend))
  check('缓存命中按读/写/新三段算', rows[1]?.cells.cache === '40%', String(rows[1]?.cells.cache))
  check('没有 sessionStats 的行轮数是破折号', rows[1]?.cells.turns === '—', String(rows[1]?.cells.turns))
  check('没有 running 字段的行按未运行算', rows[1]?.running === false, String(rows[1]?.running))

  // 老宿主的嵌套 totals 还得认。
  harness.setProjectionSource((id) => (id === 'sess-b'
    ? { subagentCatalog: [{ id: 'd1', name: 'n-d1', label: 't-d1' }] }
    : id === 'd1'
      ? { tokenUsage: { totals: { outputTokens: 2000 } } }
      : undefined))
  const nested = harness.readRows('sess-b', now)
  check('嵌套 totals 的花费也算得出来', nested[0]?.cells.spend === '$0.0022', String(nested[0]?.cells.spend))

  harness.setProjectionSource(undefined)
  check('摘掉投影源之后没有行', harness.readRows('sess-a', now).length === 0)
}

// 花名册串台：同一个名字在别的对话里干过别的活，不能贴到本会话的行上。
// 用户原话是「这个ui出bug了 把别的对话的整过来了」——那一版是按名字直接查
// Map，后写的一条盖掉前面所有，于是本会话的 t1 显示的是上个项目的活。
{
  const T = Date.parse('2026-11-28T10:00:00')
  const projections = {
    'sess-r': { subagentCatalog: [{ id: 'cr', createdAt: T, mode: 'continuable', name: 't1', label: '冻结的 label' }] },
    // 跑着的行才显示花名册那条，所以这里给 active；已收工的分支见下面那组。
    cr: { subagentTiming: { settledMs: 0, active: { since: T, through: T } } },
  }
  harness.setProjectionSource((id) => projections[id])
  const before = harness.store.roster
  harness.store.roster = new Map([
    ['t1', [
      // 上个项目留下来的一条，早于这次创建 —— 必须被挡掉。
      { name: 't1', doing: '别的对话的活：量顶栏几何', usedMs: T - 86400000 },
      // 本轮的 —— 只有这条该显示。
      { name: 't1', doing: '本轮的活：重放请求头', usedMs: T + 3600000 },
    ]],
  ])
  const got = harness.readRows('sess-r', Date.now())
  check('运行中的行只认创建之后的登记', got[0]?.cells.doing === '本轮的活：重放请求头', String(got[0]?.cells.doing))

  // 只有更早的登记时回落冻结 label，而不是把别人的活贴上来。
  harness.store.roster = new Map([
    ['t1', [{ name: 't1', doing: '别的对话的活：量顶栏几何', usedMs: T - 86400000 }]],
  ])
  const fallback = harness.readRows('sess-r', Date.now())
  check('运行中只有更早登记时回落冻结 label', fallback[0]?.cells.doing === '冻结的 label', String(fallback[0]?.cells.doing))

  // 时间读不出来的行一律不用，宁可回落。
  harness.store.roster = new Map([
    ['t1', [{ name: 't1', doing: '时间不明的活' }]],
  ])
  const unknown = harness.readRows('sess-r', Date.now())
  check('运行中 usedMs 缺失的登记不用', unknown[0]?.cells.doing === '冻结的 label', String(unknown[0]?.cells.doing))

  // 收工之后花名册那条还挂着，但它记的是「上一次干什么」。表里画出来就会
  // 被读成「这条活还没完」，而那是任务板该管的事。已收工一律空串，由
  // textOrDash 画成破折号。
  harness.store.roster = new Map([
    ['t1', [{ name: 't1', doing: '已经交差的活', usedMs: T + 3600000 }]],
  ])
  harness.setProjectionSource((id) => (id === 'sess-r'
    ? { subagentCatalog: [{ id: 'cr', createdAt: T, mode: 'continuable', name: 't1', label: '冻结的 label' }] }
    : id === 'cr'
      ? { subagentTiming: { settledMs: 1000 } }
      : undefined))
  const settled = harness.readRows('sess-r', Date.now())
  check('已收工的行不显示过去的活', settled[0]?.cells.doing === '—', String(settled[0]?.cells.doing))
  check('已收工的行 doing 是空串', settled[0]?.doing === '', JSON.stringify(settled[0]?.doing))

  harness.store.roster = before
  harness.setProjectionSource(undefined)
}

// 子智能体表与任务板是两张表，两种口径。表列的是「这个会话派过哪些子代理」，
// 不管它现在还在不在跑；任务板列的是「还有哪些活没干完」。「显示已完成」是
// 后一张表的筛子，早先把它也套到子智能体表上，收工的代理整行消失，于是
// 「谁干过这件事」这个唯一能回答的问题没了答案。
{
  const T = Date.parse('2026-11-28T10:00:00')
  const projections = {
    'sess-m': {
      subagentCatalog: [
        { id: 'm1', createdAt: T, mode: 'continuable', name: 't1', label: '还在跑' },
        { id: 'm2', createdAt: T, mode: 'continuable', name: 't2', label: '已交差' },
      ],
    },
    m1: { subagentTiming: { settledMs: 0, active: { since: T, through: T } } },
    m2: { subagentTiming: { settledMs: 3000 } },
  }
  harness.setProjectionSource((id) => projections[id])
  const both = harness.readRows('sess-m', T + 1000)
  check('收工的行也在表里', both.length === 2, `rows=${both.length}`)
  check('在跑的行 state 是在跑', both[0]?.state === 'state.running', String(both[0]?.state))
  check('收工的行 state 是已收工', both[1]?.state === 'state.settled', String(both[1]?.state))
  check('state 进到 cells 里', both[1]?.cells.state === 'state.settled', String(both[1]?.cells.state))

  // 子会话没有 sessionStats —— 没有插件替子代理折那个投影 —— 但 contextTimeline
  // 是有的，counts 里就是同一对数字。只认前一个源的话这两列永远是破折号。
  harness.setProjectionSource((id) => (id === 'sess-m'
    ? { subagentCatalog: [{ id: 'm3', createdAt: T, mode: 'continuable', name: 't3', label: '有 timeline' }] }
    : id === 'm3'
      ? { subagentTiming: { settledMs: 500 }, contextTimeline: { counts: { turns: 4, steps: 11 } } }
      : undefined))
  const fromTimeline = harness.readRows('sess-m', T)
  check('轮数从 contextTimeline 兜底', fromTimeline[0]?.cells.turns === '4', String(fromTimeline[0]?.cells.turns))
  check('步数从 contextTimeline 兜底', fromTimeline[0]?.cells.steps === '11', String(fromTimeline[0]?.cells.steps))

  // 两个源都在时 sessionStats 优先：它是宿主自己的计数，timeline 是折叠出来的。
  harness.setProjectionSource((id) => (id === 'sess-m'
    ? { subagentCatalog: [{ id: 'm4', createdAt: T, mode: 'continuable', name: 't4', label: '两源都有' }] }
    : id === 'm4'
      ? {
          subagentTiming: { settledMs: 500 },
          sessionStats: { turns: 9, steps: 30 },
          contextTimeline: { counts: { turns: 4, steps: 11 } },
        }
      : undefined))
  const preferred = harness.readRows('sess-m', T)
  check('两源都在时 sessionStats 优先（轮数）', preferred[0]?.cells.turns === '9', String(preferred[0]?.cells.turns))
  check('两源都在时 sessionStats 优先（步数）', preferred[0]?.cells.steps === '30', String(preferred[0]?.cells.steps))

  // 表本身不再收 showDone：口径写在签名上，多传一个参也不该改变行数。
  harness.setProjectionSource((id) => projections[id])
  check('多传一个参也不改变行数', harness.readRows('sess-m', T + 1000, false).length === 2,
    String(harness.readRows('sess-m', T + 1000, false).length))

  harness.setProjectionSource(undefined)
}

// 走表的间隔与量宽的观察器只能在源码层面钉住：替身没有提交阶段，跑不起真的
// 定时器与 ResizeObserver。这里只确认那段代码还在，且断开清理没被删。
{
  const source = fs.readFileSync(CLIENT, 'utf8')
  check('源码里有 1 秒的走表间隔', /const TICK_MS = 1000/.test(source))
  check('走表的定时器按 TICK_MS 起', /setInterval\([\s\S]{0,120}?TICK_MS\)/.test(source))
  check('量宽用的是 ResizeObserver', /new ResizeObserver\(/.test(source))
  check('ResizeObserver 有 disconnect 清理', /observer\.disconnect\(\)/.test(source))
}

delete globalThis.document

console.log('')
console.log(`结果: ${passed} 通过, ${failed} 失败`)
if (failed > 0) process.exitCode = 1
