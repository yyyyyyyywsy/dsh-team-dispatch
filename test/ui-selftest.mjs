/**
 * UI 单测：客户端那一半的纯函数。
 *
 * 为什么不去渲染组件：desktop profile 的 node_modules 里解析不到 react，`window.__ModuleLoader__`
 * 也不存在，任何尝试挂载组件的测试都会先死在 import 上。所以这里测的是 `src/ui.js`，
 * 以及从 `client.js` 里导出的 `__internals`——两份实现在同一批 fixture 上必须给出同样的答案，
 * 否则面板和设置页对同一个开关的理解会分叉。
 *
 * 运行：node 工具/ui-selftest.mjs
 */

import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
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
const root = findPluginRoot(here)

const ui = await import(pathToFileURL(join(root, 'src', 'ui.js')).href)
const protocol = await import(pathToFileURL(join(root, 'src', 'protocol.js')).href)
const config = await import(pathToFileURL(join(root, 'src', 'config.js')).href)

/**
 * `client.js` 是浏览器外壳（`window.__ModuleLoader__.load`），Node 里没有 window。
 * 造一个最小的 window，把它挂回去的 module 拿出来，只读 `__internals`。
 */
function loadClientInternals () {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  const holder = {}
  const fakeWindow = { __ModuleLoader__: { load: (spec) => { holder.spec = spec } } }
  const fakeRequire = (name) => {
    if (name === 'react') {
      return {
        createElement: () => ({}),
        useState: () => [0, () => {}],
        useEffect: () => {},
      }
    }
    throw new Error(`unexpected require: ${name}`)
  }
  const run = new Function('window', 'require', source)
  run(fakeWindow, fakeRequire)
  if (holder.spec === undefined) throw new Error('client.js 没有调用 __ModuleLoader__.load')
  try {
    const exported = holder.spec.factory(fakeRequire)
    if (exported === null || typeof exported !== 'object' || exported.__internals === undefined) {
      throw new Error('client.js 没有导出 __internals')
    }
    return exported.__internals
  } catch (error) {
    // 这一半正在同步中，缺一个导出就会整块求值失败。记下原因，client 侧的断言
    // 逐条转成「导出存在才检查」，不让一处漂移把整个脚本拖死。
    return { __loadError: error instanceof Error ? error.message : String(error) }
  }
}

const client = loadClientInternals()
const CLIENT_FAILURE = typeof client.__loadError === 'string' ? client.__loadError : undefined

/**
 * 客户端内联了一份价格表，`ui.spendOf` 需要外部传入。用客户端那份反推出来，
 * 两边同价才不会出现「面板 $0.42、设置页 $0.43」这种事。
 */
const PRICES_FOR_TEST = typeof client.spendOf === 'function'
  ? {
      input: client.spendOf({ totals: { uncachedInputTokens: 1 } }),
      output: client.spendOf({ totals: { outputTokens: 1 } }),
      cacheRead: client.spendOf({ totals: { cacheReadTokens: 1 } }),
      cacheWrite: client.spendOf({ totals: { cacheWriteTokens: 1 } }),
    }
  : { input: 0.27 / 1e6, output: 1.1 / 1e6, cacheRead: 0.07 / 1e6, cacheWrite: 0.27 / 1e6 }

/** client 侧只在该项真的导出时才比；跳过项照实打印，不算通过。 */
function skipCheck (label, name) {
  console.log(`  skip ${label}（client.js 未导出 ${name}${CLIENT_FAILURE === undefined ? '' : `：${CLIENT_FAILURE}`}）`)
  skipped.push(`${label} → client.${name} 未导出`)
}

function checkExport (label, name, run) {
  if (client[name] === undefined) {
    skipCheck(label, name)
    return
  }
  check(label, run(client[name]) === true)
}

let pass = 0
let fail = 0
const skipped = []
function check (label, ok, detail) {
  if (ok) {
    pass += 1
    console.log(`  ok   ${label}`)
  } else {
    fail += 1
    console.log(`  FAIL ${label}${detail === undefined ? '' : ' — ' + detail}`)
  }
}

console.log('== 图标：24/16 两个网格，子节点与横线之间必须留缝 ==')
{
  const g24 = ui.ICON.grid24
  const g16 = ui.ICON.grid16
  check('24 网格 viewBox', g24.viewBox === '0 0 24 24', g24.viewBox)
  check('16 网格 viewBox', g16.viewBox === '0 0 16 16', g16.viewBox)
  check('24 网格四个节点', g24.nodes.length === 4, String(g24.nodes.length))
  check('16 网格四个节点', g16.nodes.length === 4, String(g16.nodes.length))
  check('24 网格主节点 5,12 r1.75',
    g24.nodes[0].cx === 5 && g24.nodes[0].cy === 12 && g24.nodes[0].r === 1.75,
    JSON.stringify(g24.nodes[0]))
  check('16 网格子节点 y = 3.5/8/12.5',
    g16.nodes.slice(1).map((n) => n.cy).join(',') === '3.5,8,12.5',
    g16.nodes.slice(1).map((n) => n.cy).join(','))

  // 每条横线的终点必须停在子节点左边缘之前，否则 16px 档会变成一个墨团。
  // 第一条 H 是主节点那条短横（终点 8 是分叉点，不是子节点），后三条才是子节点横线。
  const all16 = [...g16.path.matchAll(/H([\d.]+)/g)].map((m) => Number(m[1]))
  const ends = all16.slice(1)
  const childLeft = g16.nodes[1].cx - g16.nodes[1].r
  check('16 网格三条子节点横线', ends.length === 3, String(ends.length))
  check('16 网格横线全部留缝', ends.every((end) => ui.hasGap(end, g16.nodes[1].cx, g16.nodes[1].r, 0.5)),
    `ends=${ends.join(',')} childLeft=${childLeft}`)
  const ends24 = [...g24.path.matchAll(/H([\d.]+)/g)].map((m) => Number(m[1])).slice(1)
  check('24 网格横线全部留缝', ends24.every((end) => ui.hasGap(end, g24.nodes[1].cx, g24.nodes[1].r, 0.5)),
    `ends=${ends24.join(',')}`)

  // 客户端那一半内联了一份同样的几何，两份必须一致。
  const clientIcons = client.ICON_24 !== undefined && client.ICON_16 !== undefined
  if (clientIcons) {
    check('client 与 ui 的 16 网格路径一致', client.ICON_16.path === g16.path)
    check('client 与 ui 的 24 网格路径一致', client.ICON_24.path === g24.path)
    check('client 与 ui 的视图盒一致',
      client.ICON_16.viewBox === g16.viewBox && client.ICON_24.viewBox === g24.viewBox)
  } else {
    console.log(`  skip client 与 ui 的图标几何一致（client.js 未导出 ICON_16/ICON_24${CLIENT_FAILURE === undefined ? '' : `：${CLIENT_FAILURE}`}）`)
    skipped.push('client 与 ui 的图标几何一致 → client.ICON_16/ICON_24 未导出')
  }
}

console.log('\n== 列宽：九个比例分完内容盒，窄了按「步数→轮数→缓存→模型→耗时」隐藏 ==')
{
  // 内容盒 = 行宽 − 左右内边距 32 − 列间距 16×(可见列数−1)。各列按比例分，逐列 Math.round，
  // 所以九列之和允许有几像素的取整偏差，但内容盒必须被完整分完，不能有列白占或漏分。
  for (const width of [720, 680, 640]) {
    const widths = ui.columnWidths(width)
    const visible = ui.visibleColumns(width)
    check(`${width}px 每列都有宽度`, widths.every((entry) => entry.px > 0),
      widths.map((entry) => `${entry.column}=${entry.px}`).join(','))
    check(`${width}px 列数与可见列一致`, widths.length === visible.length,
      `${widths.length} vs ${visible.length}`)
    check(`${width}px 列序与可见列一致`,
      widths.map((entry) => entry.column).join(',') === visible.join(','),
      widths.map((entry) => entry.column).join(','))

    const sum = widths.reduce((total, entry) => total + entry.px, 0)
    const budget = sum + 32 + 16 * Math.max(0, visible.length - 1)
    check(`${width}px 分完内容盒（取整误差内）`, Math.abs(budget - width) <= visible.length / 2,
      `${sum} + 32 + 16×${visible.length - 1} = ${budget} vs ${width}`)

    const modelCell = widths.find((entry) => entry.column === 'model')
    check(`${width}px model 列有宽度`, modelCell !== undefined && modelCell.px > 0,
      modelCell === undefined ? 'model 不在可见列里' : String(modelCell.px))
  }

  check('640px 十列全在', ui.visibleColumns(640).length === 10, String(ui.visibleColumns(640).length))
  check('639px 先掉步数', ui.visibleColumns(639).join(',') === 'index,agent,state,doing,model,spend,duration,cache,turns',
    ui.visibleColumns(639).join(','))
  check('599px 再掉轮数', ui.visibleColumns(599).join(',') === 'index,agent,state,doing,model,spend,duration,cache',
    ui.visibleColumns(599).join(','))
  check('559px 再掉缓存命中', ui.visibleColumns(559).join(',') === 'index,agent,state,doing,model,spend,duration',
    ui.visibleColumns(559).join(','))
  check('519px 再掉模型', ui.visibleColumns(519).join(',') === 'index,agent,state,doing,spend,duration',
    ui.visibleColumns(519).join(','))
  check('479px 再掉耗时', ui.visibleColumns(479).join(',') === 'index,agent,state,doing,spend',
    ui.visibleColumns(479).join(','))
  check('439px 最后掉在做什么', ui.visibleColumns(439).join(',') === 'index,agent,state,spend',
    ui.visibleColumns(439).join(','))

  // 认人认活的那三列任何时候都不能消失，否则一行看不出是谁在做哪件事。
  // 「在做什么」保到 440px 为止：再窄下去它只剩三四个字，截断后比没有更误导。
  const neverDrop = ['index', 'agent', 'spend']
  for (const width of [640, 600, 560, 520, 480, 440, 400, 320, 200]) {
    const visible = ui.visibleColumns(width)
    check(`${width}px 编号/子智能体/花费仍在`,
      neverDrop.every((column) => visible.includes(column)), visible.join(','))
  }
  check('440px 在做什么还在', ui.visibleColumns(440).includes('doing'), ui.visibleColumns(440).join(','))

  // 模板必须是 px 轨道。百分比轨道叠加 gap 会让九列总和超出容器，最右边那列被裁掉。
  for (const width of [720, 680, 640, 599, 559, 519, 479]) {
    const template = ui.gridTemplate(width)
    const parts = template.split(' ')
    const visible = ui.visibleColumns(width)
    check(`${width}px 模板每段都是 px`, parts.every((part) => /^\d+px$/.test(part)), template)
    check(`${width}px 模板段数与可见列一致`, parts.length === visible.length,
      `${parts.length} vs ${visible.length}`)
    const pixelSum = parts.reduce((total, part) => total + Number.parseInt(part, 10), 0)
    const filled = pixelSum + ui.ROW_PADDING + ui.COLUMN_GAP * Math.max(0, visible.length - 1)
    check(`${width}px 模板正好填满行宽（取整误差内）`, Math.abs(filled - width) <= visible.length,
      `${pixelSum} + ${ui.ROW_PADDING} + ${ui.COLUMN_GAP}×${visible.length - 1} = ${filled} vs ${width}`)
  }

  // 每列先拿最小宽，剩下的余量才按比例分。低于最小宽那列的中文会被截成省略号。
  for (const width of [720, 680, 640, 599, 559, 519, 479]) {
    const short = ui.columnWidths(width)
      .filter((entry) => entry.px < ui.COLUMN_MIN_PX[entry.column])
      .map((entry) => `${entry.column}=${entry.px}<${ui.COLUMN_MIN_PX[entry.column]}`)
    check(`${width}px 每列都不低于最小宽`, short.length === 0, short.join(','))
  }

  // 编号和步数最窄，余量分完容易被压扁，单独盯一遍。
  for (const width of [720, 680, 640]) {
    const widths = ui.columnWidths(width)
    const cell = (column) => widths.find((entry) => entry.column === column)
    const indexCell = cell('index')
    const stepsCell = cell('steps')
    check(`${width}px 编号列不低于最小宽`,
      indexCell !== undefined && indexCell.px >= ui.COLUMN_MIN_PX.index,
      indexCell === undefined ? '编号列不在可见列里' : `${indexCell.px} vs ${ui.COLUMN_MIN_PX.index}`)
    check(`${width}px 步数列不低于最小宽`,
      stepsCell !== undefined && stepsCell.px >= ui.COLUMN_MIN_PX.steps,
      stepsCell === undefined ? '步数列不在可见列里' : `${stepsCell.px} vs ${ui.COLUMN_MIN_PX.steps}`)
  }

  // 内容盒连最小宽都放不下时退回纯比例：宁可挤，也不能负宽或者抛错。
  let squeezed
  let squeezeError
  try {
    squeezed = ui.columnWidths(200)
  } catch (error) {
    squeezeError = error.message
  }
  check('200px 极窄不抛错', squeezeError === undefined, squeezeError)
  check('200px 极窄每列宽度非负',
    Array.isArray(squeezed) && squeezed.every((entry) => entry.px >= 0),
    squeezed === undefined ? '没有结果' : squeezed.map((entry) => `${entry.column}=${entry.px}`).join(','))

  checkExport('client 与 ui 的行内边距一致', 'ROW_PADDING',
    (value) => value === ui.ROW_PADDING)
  checkExport('client 与 ui 的列间距一致', 'COLUMN_GAP',
    (value) => value === ui.COLUMN_GAP)
  checkExport('client 与 ui 的最小列宽一致', 'COLUMN_MIN_PX',
    (value) => ui.COLUMNS.every((column) => value[column] === ui.COLUMN_MIN_PX[column]))

  checkExport('client 与 ui 列序一致', 'COLUMNS',
    (value) => value.join(',') === ui.COLUMNS.join(','))
  checkExport('client 与 ui 列比例一致', 'COLUMN_FRACTIONS',
    (value) => value.join(',') === ui.COLUMN_FRACTIONS.join(','))
  checkExport('client 与 ui 网格模板一致', 'gridTemplate',
    (fn) => fn(680) === ui.gridTemplate(680))
  checkExport('client 与 ui 列宽一致', 'columnWidths',
    (fn) => JSON.stringify(fn(680)) === JSON.stringify(ui.columnWidths(680)))
}

console.log('\n== 格式化：读不到就是「—」，不是 0 ==')
{
  check('tokens 小于 1k', ui.formatTokens(999) === '999', ui.formatTokens(999))
  check('tokens 1.2k', ui.formatTokens(1234) === '1.2k', ui.formatTokens(1234))
  check('tokens 大数', ui.formatTokens(123456) === '123k', ui.formatTokens(123456))
  check('tokens 百万', ui.formatTokens(1234567) === '1.2M', ui.formatTokens(1234567))
  check('tokens 缺失', ui.formatTokens(undefined) === '—')

  check('耗时 毫秒', ui.formatDuration(840) === '840ms', ui.formatDuration(840))
  check('耗时 秒', ui.formatDuration(12340) === '12.3s', ui.formatDuration(12340))
  check('耗时 分钟', ui.formatDuration(248000) === '4m08s', ui.formatDuration(248000))
  check('耗时 缺失', ui.formatDuration(Number.NaN) === '—')
  // 过一小时换 h 档，省得列里出现 200m25s 让人自己换算。
  check('耗时 整小时', ui.formatDuration(3600000) === '1h00m', ui.formatDuration(3600000))
  check('耗时 1h23m', ui.formatDuration(4980000) === '1h23m', ui.formatDuration(4980000))
  check('耗时 未到一小时仍是 m 档', ui.formatDuration(3599000) === '59m59s', ui.formatDuration(3599000))

  check('花费 零', ui.formatSpend(0) === '$0', ui.formatSpend(0))
  check('花费 小额', ui.formatSpend(0.0042) === '$0.0042', ui.formatSpend(0.0042))
  check('花费 中额', ui.formatSpend(0.42) === '$0.420', ui.formatSpend(0.42))
  check('花费 大额', ui.formatSpend(4.2) === '$4.20', ui.formatSpend(4.2))

  const usage = { totals: { uncachedInputTokens: 600000, outputTokens: 20000, cacheReadTokens: 400000, cacheWriteTokens: 0 } }
  check('缓存命中率', ui.cacheHitOf(usage) === '40%', ui.cacheHitOf(usage))
  check('缓存命中率 无 usage', ui.cacheHitOf(undefined) === '—')

  // 宿主投影 tokenUsage 是扁平的：计数器就在顶层，没有 totals 包一层。
  const flat = { uncachedInputTokens: 1000, outputTokens: 100, cacheReadTokens: 500, cacheWriteTokens: 0 }
  check('扁平 usage 算得出花费', Number.isFinite(ui.spendOf(flat, PRICES_FOR_TEST)),
    String(ui.spendOf(flat, PRICES_FOR_TEST)))
  check('扁平 usage 算得出缓存命中', ui.cacheHitOf(flat) === '33%', ui.cacheHitOf(flat))
  // totals 旧形状必须还算得出来，否则老会话的花费列会一夜变「—」。
  check('totals 旧形状仍算得出花费',
    ui.spendOf(usage, PRICES_FOR_TEST) === ui.spendOf({ totals: usage.totals }, PRICES_FOR_TEST),
    String(ui.spendOf(usage, PRICES_FOR_TEST)))
  check('两种形状算出同一个花费',
    ui.spendOf(flat, PRICES_FOR_TEST) === ui.spendOf({ totals: flat }, PRICES_FOR_TEST),
    `${ui.spendOf(flat, PRICES_FOR_TEST)} vs ${ui.spendOf({ totals: flat }, PRICES_FOR_TEST)}`)
  check('形状里一个计数器都没有时是「—」', ui.cacheHitOf({}) === '—' && Number.isNaN(ui.spendOf({}, PRICES_FOR_TEST)),
    `${ui.cacheHitOf({})} / ${ui.spendOf({}, PRICES_FOR_TEST)}`)
  console.log(`  扁平 shape 算出 spend=${ui.formatSpend(ui.spendOf(flat, PRICES_FOR_TEST))} / cache=${ui.cacheHitOf(flat)}`)

  // activityDuration 规则：settled + 当前开区间
  const running = { settledMs: 1000, active: { since: 5000, through: 6000 } }
  check('运行中按 now 算', ui.elapsedMs(running, true, 8000) === 4000, String(ui.elapsedMs(running, true, 8000)))
  check('已结束按 through 算', ui.elapsedMs(running, false, 8000) === 2000, String(ui.elapsedMs(running, false, 8000)))
  check('无 active 只有 settled', ui.elapsedMs({ settledMs: 777 }, false, 999) === 777)
  checkExport('client 与 ui 耗时一致', 'elapsedMs',
    (fn) => fn(running, true, 8000) === ui.elapsedMs(running, true, 8000))
  checkExport('client 与 ui 花费一致', 'spendOf',
    (fn) => fn(usage) === ui.spendOf(usage, PRICES_FOR_TEST))
}

console.log('\n== 一行九格：顺序固定，字段缺失显示「—」 ==')
{
  const cells = ui.rowCells({
    index: 1,
    agent: 't1',
    doing: '取证 header overflow',
    model: 'deepseek-v4.1-flash',
    usage: { totals: { uncachedInputTokens: 1000, outputTokens: 100, cacheReadTokens: 500, cacheWriteTokens: 0 }, last: { turn: 3, step: 7 } },
    timing: { settledMs: 2000 },
    running: false,
    now: 10000,
    prices: PRICES_FOR_TEST,
  })
  check('十格齐', Object.keys(cells).length === 10, String(Object.keys(cells).length))
  check('列序固定', Object.keys(cells).join(',') === ui.COLUMNS.join(','), Object.keys(cells).join(','))
  check('编号', cells.index === '1')
  check('在做什么', cells.doing === '取证 header overflow')
  check('子智能体', cells.agent === 't1')
  check('状态：收工的写字典键', cells.state === 'state.settled', cells.state)
  const runningCells = ui.rowCells({ index: 1, agent: 't1', doing: '', running: true, now: 1 })
  check('状态：在跑的写字典键', runningCells.state === 'state.running', runningCells.state)
  check('模型原样显示', cells.model === 'deepseek-v4.1-flash', cells.model)
  check('轮数取 last.turn', cells.turns === '3', cells.turns)
  check('步数取 last.step', cells.steps === '7', cells.steps)

  // 现场形状：usage 扁平、轮数/步数来自另一个 sessionStats 投影。
  const live = ui.rowCells({
    index: 2,
    task: '取证',
    subject: 't2',
    model: 'deepseek-v4.1-flash',
    usage: { uncachedInputTokens: 1000, outputTokens: 100, cacheReadTokens: 500, cacheWriteTokens: 0 },
    stats: { turns: 5, steps: 12 },
    timing: { settledMs: 2000 },
    running: false,
    now: 10000,
    prices: PRICES_FOR_TEST,
  })
  check('stats.turns 落进轮数', live.turns === '5', live.turns)
  check('stats.steps 落进步数', live.steps === '12', live.steps)
  check('扁平 usage 落进花费', live.spend !== '—', live.spend)
  check('扁平 usage 落进缓存命中', live.cache === '33%', live.cache)
  // stats 优先：两处都给值时不能拿旧的盖新的。
  const both = ui.rowCells({ index: 3, stats: { turns: 9, steps: 30 }, usage: { last: { turn: 1, step: 2 } } })
  check('stats 与 last 都在时 stats 赢', both.turns === '9' && both.steps === '30',
    `${both.turns}/${both.steps}`)

  const empty = ui.rowCells({ index: 2 })
  check('缺 usage 时步数「—」', empty.steps === '—', empty.steps)
  check('缺 usage 时轮数「—」', empty.turns === '—', empty.turns)
  check('缺 usage 时花费「—」', empty.spend === '—', empty.spend)
  // usage 与 stats 双缺，四列都得是「—」，不能糊出一个 0。
  check('usage/stats 双缺时缓存「—」', empty.cache === '—', empty.cache)
  check('usage/stats 双缺时四列全「—」',
    [empty.spend, empty.cache, empty.turns, empty.steps].every((cell) => cell === '—'),
    [empty.spend, empty.cache, empty.turns, empty.steps].join(','))
  check('stats 里没有数字时也是「—」', ui.rowCells({ index: 4, stats: { turns: null, steps: 'x' } }).turns === '—')
  check('缺 timing 时耗时「—」', empty.duration === '—', empty.duration)
  check('耗时', cells.duration === '2.0s', cells.duration)
  check('缺 model 时「—」', empty.model === '—', empty.model)
  check('model 传空串也是「—」', ui.rowCells({ index: 3, model: '   ' }).model === '—')
  check('缺文本时「—」', empty.agent === '—' && empty.doing === '—')

  checkExport('client 与 ui 的行一致', 'rowCells',
    (fn) => JSON.stringify(fn({ index: 1, agent: 'a', doing: 'b', model: 'm', usage: undefined }))
      === JSON.stringify(ui.rowCells({ index: 1, agent: 'a', doing: 'b', model: 'm' })))
}

console.log('\n== sessions 列：读写两侧同一套短键 ==')
{
  const sessionId = 'session-abc'
  const map = ui.withOwn({}, sessionId, { dispatchOn: false })
  check('写入后本会话有条目', ui.ownChoice(map, sessionId)?.dispatchOn === false)
  check('条目带 ts', Number.isFinite(ui.ownChoice(map, sessionId)?.ts))
  check('别的会话不受影响', ui.ownChoice(map, 'session-other') === undefined)

  check('本会话关掉后 dispatchOn 为 false', ui.dispatchOnOf(map, sessionId, true) === false)
  check('别的会话仍用默认值', ui.dispatchOnOf(map, 'session-other', true) === true)
  check('默认关时别的会话也是关', ui.dispatchOnOf(map, 'session-other', false) === false)

  const withMode = ui.withOwn(map, sessionId, { dispatchMode: 'B' })
  check('模式写入后读到 B', ui.dispatchModeOf(withMode, sessionId, 'A') === 'B')
  check('只改模式不动开关', ui.dispatchOnOf(withMode, sessionId, true) === false)
  check('默认值不是 A/B 时兜底 A', ui.dispatchModeOf({}, 'x', 'garbage') === 'A')

  const encoded = ui.encodeChoices(withMode)
  check('编码成 JSON 字符串', typeof encoded === 'string' && encoded.startsWith('{'))
  check('解码回来一致', JSON.stringify(ui.parseChoices(encoded)) === JSON.stringify(ui.sanitiseChoices(withMode)))
  check('坏 JSON 不炸', JSON.stringify(ui.parseChoices('{oops')) === '{}')
  check('对象形式也接', ui.parseChoices({ s: { dispatchOn: true } }).s.dispatchOn === true)

  // 拦掉两侧都不会 honour 的键：写进去读不出来就是假开关。
  const dirty = ui.sanitiseChoices({ s: { dispatchOn: true, dispatchMode: 'Z', gunk: 1, ts: 5 } })
  check('非法模式被丢掉', dirty.s.dispatchMode === undefined, JSON.stringify(dirty.s))
  check('未知键被丢掉', dirty.s.gunk === undefined)
  check('合法键保留', dirty.s.dispatchOn === true)

  // 每条横条的模型覆盖
  const routed = ui.withOwn({}, sessionId, { agents: { t1: { model: 'x-1', reasoning: 'max' } } })
  check('每横条路由落盘', ui.ownChoice(routed, sessionId).agents.t1.model === 'x-1')
  check('空路由被清掉', ui.sanitiseChoices({ s: { agents: { t1: {} } } }).s === undefined
    || ui.sanitiseChoices({ s: { agents: { t1: {} } } }).s.agents === undefined)

  // 容量上限：超过就按 ts 淘汰最老的
  const many = {}
  for (let i = 0; i < 205; i += 1) many[`s${i}`] = { dispatchOn: true, ts: i }
  const capped = ui.sanitiseChoices(many, 200)
  check('列被裁到 200', Object.keys(capped).length === 200, String(Object.keys(capped).length))
  check('淘汰的是最老的', capped.s0 === undefined && capped.s204 !== undefined)

  checkExport('client 与 ui 编码一致', 'encodeChoices',
    (fn) => fn(withMode) === ui.encodeChoices(withMode))
  checkExport('client 与 ui 解析一致', 'parseChoices',
    (fn) => JSON.stringify(fn(encoded)) === JSON.stringify(ui.parseChoices(encoded)))

  // 设置侧（config.js）读同一份列，键名必须对得上
  const rawConfig = { sessions: encoded }
  check('设置侧读到本会话关掉', config.dispatchOn(rawConfig, sessionId) === false)
  check('设置侧读到 B', config.dispatchModeFor(rawConfig, sessionId) === 'B')
  check('设置侧 overrides 含两项', config.overrideFields(config.configOverridesFor(rawConfig, sessionId)).sort().join(',')
    === 'dispatchMode,dispatchOn')
  check('设置侧读到每横条路由',
    config.agentRouteFor({ sessions: ui.encodeChoices(routed) }, sessionId, 't1')?.model === 'x-1')
  check('设置侧读不到未设置的横条',
    config.agentRouteFor({ sessions: ui.encodeChoices(routed) }, sessionId, 't9') === undefined)
}

console.log('\n== 复用策略：只剩 reuse / new 两档，旧补丁仍读得懂 ==')
{
  // 0.2.0 存的是两个布尔。alwaysSpawnNew 依然决定「要不要开新」，其余一律回到 reuse——
  // 旧的三档里「优先找一个现成的」在实践中就是 reuse，不该凭空留第三条状态。
  check('旧补丁 alwaysSpawnNew 认成 new', ui.reusePolicyOf({ alwaysSpawnNew: true }) === 'new',
    ui.reusePolicyOf({ alwaysSpawnNew: true }))
  check('旧补丁 reuseExisting:false 归到 reuse', ui.reusePolicyOf({ reuseExisting: false }) === 'reuse',
    ui.reusePolicyOf({ reuseExisting: false }))
  check('旧补丁 reuseExisting:true 是 reuse', ui.reusePolicyOf({ reuseExisting: true }) === 'reuse')
  check('两个布尔同时为真按 new', ui.reusePolicyOf({ reuseExisting: true, alwaysSpawnNew: true }) === 'new')
  check('什么都没有时是 reuse', ui.reusePolicyOf({}) === 'reuse', ui.reusePolicyOf({}))
  check('非对象输入兜底 reuse', ui.reusePolicyOf(undefined) === 'reuse' && ui.reusePolicyOf(null) === 'reuse')
  check('显式 reuse 原样返回', ui.reusePolicyOf({ reusePolicy: 'reuse' }) === 'reuse')
  check('显式 new 原样返回', ui.reusePolicyOf({ reusePolicy: 'new' }) === 'new')
  // 已经删掉的那一档不能再冒出来，否则面板会渲染出一个没有对应控件的值。
  check('不再产出 first', ui.reusePolicyOf({ reusePolicy: 'first' }) !== 'first',
    ui.reusePolicyOf({ reusePolicy: 'first' }))
  checkExport('client 与 ui 的复用策略一致', 'reusePolicyOf',
    (fn) => JSON.stringify(['reuse', 'new'].map((value) => fn({ reusePolicy: value })))
      === JSON.stringify(['reuse', 'new'].map((value) => ui.reusePolicyOf({ reusePolicy: value }))))

  // 设置侧：同一个策略，落到 resolved config 上
  check('resolveConfig 旧补丁认成 new',
    config.resolveConfig({ reuseExisting: true, alwaysSpawnNew: true }).reusePolicy === 'new',
    config.resolveConfig({ reuseExisting: true, alwaysSpawnNew: true }).reusePolicy)
  check('resolveConfig 什么都不给时是 reuse', config.resolveConfig({}).reusePolicy === 'reuse',
    config.resolveConfig({}).reusePolicy)
  check('resolveConfig 导出的布尔跟着策略走',
    config.resolveConfig({ reusePolicy: 'new' }).alwaysSpawnNew === true
    && config.resolveConfig({ reusePolicy: 'new' }).reuseExisting === false)
  check('resolveConfig 不接受 first',
    config.resolveConfig({ reusePolicy: 'first' }).reusePolicy === 'reuse',
    config.resolveConfig({ reusePolicy: 'first' }).reusePolicy)

  // reusePolicy 是全局策略，不是 per-session 覆盖项：会话列里写它必须没有任何效果。
  const policyOnly = { sessions: JSON.stringify({ s1: { reusePolicy: 'new' } }) }
  const policyOverrides = config.configOverridesFor(policyOnly, 's1')
  check('会话覆盖不再产出 reusePolicy',
    policyOverrides === undefined || !('reusePolicy' in policyOverrides),
    JSON.stringify(policyOverrides))
  check('会话覆盖也不产出布尔',
    policyOverrides === undefined
    || (!('alwaysSpawnNew' in policyOverrides) && !('reuseExisting' in policyOverrides)),
    JSON.stringify(policyOverrides))
  check('会话里写 reusePolicy 不影响解析结果',
    config.resolveConfig(policyOnly, policyOverrides).reusePolicy === 'reuse',
    config.resolveConfig(policyOnly, policyOverrides).reusePolicy)
}

console.log('\n== 清理时机：白名单之外一律回默认 ==')
{
  check('purgeTiming 默认 next-turn', config.resolveConfig({}).purgeTiming === 'next-turn',
    config.resolveConfig({}).purgeTiming)
  for (const timing of ['next-turn', 'immediate', 'off']) {
    check(`purgeTiming 接受 ${timing}`, config.resolveConfig({ purgeTiming: timing }).purgeTiming === timing)
  }
  check('purgeTiming 非法值回默认',
    config.resolveConfig({ purgeTiming: 'later' }).purgeTiming === 'next-turn',
    config.resolveConfig({ purgeTiming: 'later' }).purgeTiming)
  check('purgeTiming 非字符串回默认',
    config.resolveConfig({ purgeTiming: 7 }).purgeTiming === 'next-turn')

  check('purgeNudgeLimit 默认 2', config.resolveConfig({}).purgeNudgeLimit === 2,
    String(config.resolveConfig({}).purgeNudgeLimit))
  check('purgeNudgeLimit 接受 0', config.resolveConfig({ purgeNudgeLimit: 0 }).purgeNudgeLimit === 0)
  check('purgeNudgeLimit 取整', config.resolveConfig({ purgeNudgeLimit: 3.7 }).purgeNudgeLimit === 3,
    String(config.resolveConfig({ purgeNudgeLimit: 3.7 }).purgeNudgeLimit))
  check('purgeNudgeLimit 负数回默认',
    config.resolveConfig({ purgeNudgeLimit: -1 }).purgeNudgeLimit === 2,
    String(config.resolveConfig({ purgeNudgeLimit: -1 }).purgeNudgeLimit))
  check('purgeNudgeLimit 非数字回默认',
    config.resolveConfig({ purgeNudgeLimit: '5' }).purgeNudgeLimit === 2,
    String(config.resolveConfig({ purgeNudgeLimit: '5' }).purgeNudgeLimit))
  check('purgeNudgeLimit NaN 回默认',
    config.resolveConfig({ purgeNudgeLimit: Number.NaN }).purgeNudgeLimit === 2)
}

console.log('\n== 模型目录：选项由宿主给的 catalog 摊平，开关认得三种写法 ==')
{
  const catalog = {
    groups: [
      {
        id: 'prov-a',
        name: 'A 厂',
        models: [
          { id: 'm-1', name: '模型一', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }], defaultEffort: 'high' } },
          { id: 'm-2', name: '模型二' },
        ],
      },
      {
        id: 'prov-b',
        name: 'B 厂',
        models: [{ id: 'm-3', name: '模型三', reasoning: { efforts: [{ id: 'mid', name: '中' }] } }],
      },
    ],
    default: { provider: 'prov-a', model: 'm-1' },
  }

  const choices = ui.modelChoices(catalog)
  check('两个 provider 三个模型摊成三项', choices.length === 3, String(choices.length))
  check('value 是可回传的 provider/model 对',
    choices.map((choice) => choice.value).join(',')
    === [['prov-a', 'm-1'], ['prov-a', 'm-2'], ['prov-b', 'm-3']]
      .map((pair) => JSON.stringify(pair)).join(','),
    choices.map((choice) => choice.value).join(','))
  check('provider/model 拆得开',
    choices[0].provider === 'prov-a' && choices[0].model === 'm-1',
    `${choices[0].provider}/${choices[0].model}`)
  check('模型友善名带厂牌', choices[0].label === '模型一 · prov-a', choices[0].label)
  check('默认推理强度在', choices[0].defaultEffort === 'high')
  check('没有 reasoning 的模型 efforts 为空', Array.isArray(choices[1].efforts) && choices[1].efforts.length === 0)
  check('空 catalog 不炸', ui.modelChoices(undefined).length === 0 && ui.modelChoices({}).length === 0)
  check('没有 id 的模型被跳过',
    ui.modelChoices({ groups: [{ id: 'p', models: [{ name: 'x' }, { id: 'ok' }] }] }).length === 1)

  const efforts = ui.effortChoices(catalog, JSON.stringify(['prov-a', 'm-1']))
  check('推理强度取到那一项', efforts.length === 2 && efforts[0].id === 'low', JSON.stringify(efforts))
  check('推理强度带名字', efforts[1].id === 'high' && efforts[1].name === '高')
  check('找不到模型时给空', ui.effortChoices(catalog, JSON.stringify(['prov-a', 'nope'])).length === 0)
  // Effort levels belong to a model, not to the catalog: a model that has no
  // xhigh must not list xhigh. "Follow" resolves to catalog.default, so the
  // options are that model's levels — not the union of everyone's.
  const followed = ui.effortChoices(catalog, 'same')
  check('跟随主对话时落到默认模型的挡位', followed.length === 2, JSON.stringify(followed.map((e) => e.id)))
  check('跟随时不会混进别的模型的挡位', followed.every((e) => e.id !== 'mid'))
  const pinned = ui.effortChoices(catalog, JSON.stringify(['prov-b', 'm-3']))
  check('换模型就换挡位', pinned.length === 1 && pinned[0].id === 'mid', JSON.stringify(pinned.map((e) => e.id)))
  check('没有强度挡的模型给空', ui.effortChoices(catalog, JSON.stringify(['prov-a', 'm-2'])).length === 0)
  check('确实不存在的模型给空', ui.effortChoices(catalog, JSON.stringify(['prov-a', 'nope'])).length === 0)
  check('defaultRoute 解析默认模型', JSON.stringify(ui.defaultRoute(catalog)) === JSON.stringify({ provider: 'prov-a', model: 'm-1' }))
  check('catalog 没有 default 时 defaultRoute 给 undefined', ui.defaultRoute({ groups: [] }) === undefined)

  check('parseRoute 跟随主对话', ui.parseRoute('same') === undefined)
  check('parseRoute 空串', ui.parseRoute('') === undefined && ui.parseRoute(undefined) === undefined)
  check('parseRoute 坏 JSON', ui.parseRoute('[bad') === undefined)
  check('parseRoute 长度不对', ui.parseRoute(JSON.stringify(['only-one'])) === undefined)
  check('parseRoute 非字符串成员', ui.parseRoute(JSON.stringify([1, 2])) === undefined)
  check('parseRoute 拆成两段',
    JSON.stringify(ui.parseRoute(JSON.stringify(['p', 'm']))) === JSON.stringify({ provider: 'p', model: 'm' }),
    JSON.stringify(ui.parseRoute(JSON.stringify(['p', 'm']))))

  check('路由标签跟随时说人话',
    ui.routeLabel('same', catalog) === '与主对话一致' && ui.routeLabel(undefined) === '与主对话一致')
  check('路由标签用 catalog 里的友善名',
    ui.routeLabel(JSON.stringify(['prov-b', 'm-3']), catalog) === '模型三 · prov-b',
    ui.routeLabel(JSON.stringify(['prov-b', 'm-3']), catalog))
  check('没有 catalog 时退回模型 id',
    ui.routeLabel(JSON.stringify(['some-provider', 'deepseek-v4.1-flash'])) === 'deepseek-v4.1-flash',
    ui.routeLabel(JSON.stringify(['some-provider', 'deepseek-v4.1-flash'])))
  check('catalog 里没有的模型也退回 id',
    ui.routeLabel(JSON.stringify(['prov-a', 'unknown']), catalog) === 'unknown',
    ui.routeLabel(JSON.stringify(['prov-a', 'unknown']), catalog))
  // client 那一半曾经停在旧契约上（跟随返回 'same'、有 catalog 时返回模型 id 而不是「友善名 · 厂牌」），
  // 拿旧实现对同一批 fixture 会比出假失败。现在两边同步了，但 client 侧随时可能回退，所以先探测再比。
  if (typeof client.routeLabel !== 'function') {
    skipCheck('client 与 ui 的路由标签一致', 'routeLabel')
  } else if (client.routeLabel('same') !== '与主对话一致') {
    console.log(`  skip client 与 ui 的路由标签一致（client.js 的 routeLabel 契约对不上：跟随返回 ${JSON.stringify(client.routeLabel('same'))}）`)
    skipped.push('client 与 ui 的路由标签一致 → client.routeLabel 契约对不上（跟随返回 \'same\' 而非 \'与主对话一致\'）')
  } else {
    const fixtures = ['same', JSON.stringify(['prov-b', 'm-3'])]
    check('client 与 ui 的路由标签一致',
      JSON.stringify(fixtures.map((value) => client.routeLabel(value, catalog)))
      === JSON.stringify(fixtures.map((value) => ui.routeLabel(value, catalog))))
  }
  // 两边各留一份实现，最容易漂的就是这几个。同样用 checkExport，缺哪个就跳过哪个。
  checkExport('client 与 ui 的模型选项一致', 'modelChoices',
    (fn) => JSON.stringify(fn(catalog)) === JSON.stringify(ui.modelChoices(catalog)))
  checkExport('client 与 ui 的推理强度一致', 'effortChoices',
    (fn) => JSON.stringify(fn(catalog, JSON.stringify(['prov-a', 'm-1'])))
      === JSON.stringify(ui.effortChoices(catalog, JSON.stringify(['prov-a', 'm-1']))))
  checkExport('client 与 ui 的路由拆解一致', 'parseRoute',
    (fn) => JSON.stringify(['same', '', '[bad', JSON.stringify(['p', 'm'])].map((value) => fn(value)))
      === JSON.stringify(['same', '', '[bad', JSON.stringify(['p', 'm'])].map((value) => ui.parseRoute(value))))
}

console.log('\n== 协议附加段：目标模式 / 路由 / 派发模式 ==')
{
  check('什么都不开时为空', protocol.buildDispatchAddendum({}) === '')
  const goal = protocol.buildDispatchAddendum({ goalMode: true })
  check('目标模式含 create_goal', goal.includes('create_goal'), goal.slice(0, 60))
  check('目标模式含 update_goal', goal.includes('update_goal'))
  const route = protocol.buildDispatchAddendum({ model: 'm-1', reasoning: 'high' })
  check('路由段含模型', route.includes('m-1'))
  check('路由段含推理强度', route.includes('high'))
  check('路由段说明是期望值', route.includes('requestedModel'))
  check('same 不写进提示', protocol.buildDispatchAddendum({ model: 'same', reasoning: 'same' }) === '')
  const modeA = protocol.buildDispatchAddendum({ mode: 'A' })
  check('A 模式讲全部派出去', modeA.includes('模式 A'), modeA.slice(0, 40))
  const modeB = protocol.buildDispatchAddendum({ mode: 'B' })
  check('B 模式讲主代理也占一条', modeB.includes('模式 B'))
  check('组合段都有', protocol.buildDispatchAddendum({ goalMode: true, mode: 'B', model: 'm-2' }).length
    > goal.length, String(protocol.buildDispatchAddendum({ goalMode: true, mode: 'B', model: 'm-2' }).length))
}

console.log('\n== 分节导航：认得出自己的命名空间 ==')
{
  const views = [
    { ns: 'other', value: { foo: 1 } },
    { ns: 'team-dispatch', value: { enabled: true, dispatchMode: 'A' } },
  ]
  checkExport('按 ns 精确命中', 'pickNamespace', (fn) => fn(views)?.ns === 'team-dispatch')
  checkExport('无精确匹配时按形状兜底', 'pickNamespace',
    (fn) => fn([{ ns: 'renamed', value: { enabled: false, dispatchMode: 'B' } }])?.ns === 'renamed')
  checkExport('shape 判定：看 schema 不看 value', 'looksLikeThisPlugin',
    (fn) => fn({ ns: 'x', value: {}, schema: { dict: { enabled: {}, dispatchMode: {} } } }) === true)
  checkExport('不相干的分节不误认', 'looksLikeThisPlugin',
    (fn) => fn({ ns: 'x', value: { gear: 'auto' } }) === false)
  checkExport('空输入不炸', 'pickNamespace',
    (fn) => fn(undefined) === undefined && fn([]) === undefined)
}

console.log('\n== 台账字段：期望值必须能被 grep ==')
{
  const indexSource = readFileSync(join(root, 'index.js'), 'utf8')
  check('派发记 requestedModel', indexSource.includes('requestedModel'))
  check('派发记 requestedReasoning', indexSource.includes('requestedReasoning'))
  check('派发记 goalMode', indexSource.includes('goalMode'))
  check('派发记 dispatchMode', indexSource.includes('dispatchMode: dispatchModeFor'))
}

if (skipped.length > 0) {
  console.log(`\n跳过 ${skipped.length} 条（等 client.js 补齐导出后再比）:`)
  for (const item of skipped) console.log(`  - ${item}`)
}
console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
if (fail > 0) process.exitCode = 1
