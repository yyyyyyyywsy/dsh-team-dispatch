/**
 * 把真实组件渲染成静态 HTML，再用 playwright 截图。
 *
 * 为什么不直接跑 DSH：desktop profile 是 Electron 独占的（`dsh --profile desktop` 直接拒绝），
 * 起不了第二个实例；而 web profile 里没有装这个插件。所以这里做的是**同一个组件函数**的离屏渲染：
 * client.js 里那几个组件被原样加载、原样调用，只是把 react 换成一个只实现 createElement /
 * useState / useEffect 的极简替身，再把结果序列化成 HTML。
 *
 * 这不能替代「在真界面上点一遍」——它证明的是样式与结构，不是宿主装配。真实装配的证据在
 * 验证报告里的 cordis_inspect（schema 16 键、两个工具已注册）和多轮 e2e 台账里。
 *
 * 运行：node 工具/render-fixtures.mjs
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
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

const here = dirname(fileURLToPath(import.meta.url))
const root = findPluginRoot(here)
const { FORM_FIELDS } = await import(`file:///${root.replace(/\\/g, '/')}/src/config.js`)
// 工作区默认写 中间产物/截图；包内没这个兄弟目录，落系统 temp，别往 node_modules 里造垃圾
const out = process.env.TD_SHOT_DIR || (existsSync(join(here, '..', '中间产物')) ? join(here, '..', '中间产物', '截图') : join(tmpdir(), 'dsh-team-dispatch-shots'))
mkdirSync(out, { recursive: true })

// ------------------------------------------------------------------ mini react

function createShim () {
  const state = { cells: [], index: 0, effects: [], cleanups: [], dirty: false }
  const react = {
    createElement (type, props, ...children) {
      return { type, props: props ?? {}, children: flatten(children) }
    },
    // 组件用 useRef 拿自己的 DOM 节点（台账的宽度就是量出来的）。这里没有提交
    // 阶段，所以先给一个空壳，由 toHtml 在序列化时把「渲染出来的节点」挂上去。
    useRef (initial) {
      const slot = state.index++
      if (!(slot in state.cells)) state.cells[slot] = { current: initial }
      return state.cells[slot]
    },
    // 夹具没有依赖比较的成本问题，记不记忆化都一样，直接返回原函数。
    useCallback (fn) {
      state.index++
      return fn
    },
    useState (initial) {
      const slot = state.index++
      if (!(slot in state.cells)) state.cells[slot] = initial
      const set = (next) => {
        const value = typeof next === 'function' ? next(state.cells[slot]) : next
        if (value === state.cells[slot]) return
        state.cells[slot] = value
        state.dirty = true
      }
      return [state.cells[slot], set]
    },
    useEffect (fn) {
      const slot = state.index++
      if (!(slot in state.cells)) {
        state.cells[slot] = true
        state.effects.push(fn)
      }
    },
  }
  return { react, state }
}

function flatten (children) {
  const out = []
  for (const child of children) {
    if (Array.isArray(child)) out.push(...flatten(child))
    else if (child !== null && child !== undefined && child !== false) out.push(child)
  }
  return out
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }
const attrs = (name, value) => String(value).replace(/[&<>"]/g, (ch) => ESCAPES[ch])

// 台账的列宽是组件自己用 ResizeObserver 量出来的，不是外面传进来的。夹具没有
// 提交阶段和真实布局，就在这里塞一个只回答「我这个节点有多宽」的替身节点：
// 宽度取当前这次渲染想要的画布宽度。
let measuredWidth = 960
const fakeNode = (width) => ({
  getBoundingClientRect: () => ({ width, height: 0, top: 0, left: 0 }),
})

const BOOLEAN_ATTRS = new Set(['checked', 'disabled', 'selected', 'defaultValue', 'defaultChecked'])
const EVENT_ATTRS = /^on[A-Z]/
// type 不在 PROP_ATTRS 里：它既是真实 HTML 属性（决定样式与表单行为），也是
// CSS 属性选择器的匹配目标，丢掉它整块样式就失效。
const PROP_ATTRS = new Set(['children', 'key', 'ref', 'value', 'defaultValue', 'role', 'style'])

/**
 * React 的 style 对象用 camelCase 键、数值不带单位；HTML 的 style 属性只认
 * kebab-case 和带单位的字符串。原样照抄的话浏览器一条都认不出来 —— 图上看着
 * 元素都在，实际全堆在一个格子里。
 */
const VENDOR_PREFIXES = ['webkit', 'moz', 'ms', 'o']
/** 这些属性接受无单位数值，补 px 反而会失效。 */
const UNITLESS = new Set([
  'opacity', 'z-index', 'flex', 'flex-grow', 'flex-shrink', 'order', 'line-height',
  'font-weight', 'zoom', 'column-count', 'orphans', 'widows', 'tab-size',
])

function cssName (key) {
  if (key.startsWith('--')) return key
  const kebab = key.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
  const prefixed = VENDOR_PREFIXES.find((prefix) => kebab.startsWith(`${prefix}-`))
  return prefixed === undefined ? kebab : `-${kebab}`
}

function cssValue (name, value) {
  if (value === null || value === undefined || value === '') return ''
  if (typeof value === 'number') {
    if (value === 0) return '0'
    return UNITLESS.has(name) ? String(value) : `${value}px`
  }
  return String(value)
}

function toStyle (style) {
  const out = []
  for (const [key, value] of Object.entries(style)) {
    const name = cssName(key)
    const text = cssValue(name, value)
    if (text === '') continue
    out.push(`${name}:${text}`)
  }
  return out.join(';')
}

function toHtml (node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node).replace(/[&<>]/g, (ch) => ESCAPES[ch])
  }
  if (Array.isArray(node)) return node.map(toHtml).join('')
  const { type, props, children } = node
  if (typeof type === 'function') {
    const rendered = type({ ...props, children: children.length === 1 ? children[0] : children })
    return toHtml(rendered)
  }
  // 提交阶段在这儿补：组件把 useRef 的 current 当 DOM 节点用，序列化时才知道
  // 「它渲染出来的是哪个元素」，顺手把替身节点的宽度给出去。
  if (props.ref !== null && typeof props.ref === 'object' && 'current' in props.ref) {
    props.ref.current = fakeNode(measuredWidth)
  }
  const parts = []
  for (const [key, value] of Object.entries(props)) {
    if (EVENT_ATTRS.test(key) || PROP_ATTRS.has(key) || value === null || value === undefined) continue
    if (BOOLEAN_ATTRS.has(key)) {
      // selected 也得写出来，否则 <select> 看着像没选中任何项。
      if (value === true && (key === 'checked' || key === 'selected' || key === 'disabled')) {
        parts.push(key)
      }
      continue
    }
    // React 用 className，HTML 只认 class —— 直接照抄会让整页样式全丢。
    const htmlKey = key === 'htmlFor' ? 'for' : key === 'className' ? 'class' : key
    parts.push(`${htmlKey}="${attrs(key, value)}"`)
  }
  // React renders a value prop as `value=` on inputs and treats `checked` separately.
  if (props.value !== undefined && (type === 'input' || type === 'select' || type === 'textarea')) {
    parts.push(`value="${attrs('value', props.value)}"`)
  }
  // <select> 的值在 HTML 里靠 option 的 selected 表达，光写 value 是看不出来的。
  if (type === 'select' && props.value !== undefined) {
    const target = String(props.value)
    const mark = (node) => (node !== null && typeof node === 'object' && node.type === 'option'
      && String(node.props && node.props.value) === target
      ? { ...node, props: { ...node.props, selected: true } }
      : node)
    const marked = children.map(mark)
    const head2 = parts.length === 0 ? '<select>' : `<select ${parts.join(' ')}>`
    return `${head2}${marked.map(toHtml).join('')}</select>`
  }
  if (props.defaultValue !== undefined && type === 'input') {
    parts.push(`value="${attrs('value', props.defaultValue)}"`)
  }
  // value 在 PROP_ATTRS 里被循环跳过了，option 得单独补回来。
  if (type === 'option' && props.value !== undefined) {
    parts.push(`value="${attrs('value', props.value)}"`)
  }
  if (props.style !== undefined && props.style !== null && typeof props.style === 'object') {
    const style = toStyle(props.style)
    if (style !== '') parts.push(`style="${attrs('style', style)}"`)
  }
  if (props['aria-checked'] !== undefined) parts.push(`aria-checked="${props['aria-checked']}"`)
  const head = parts.length === 0 ? `<${type}>` : `<${type} ${parts.join(' ')}>`
  if (children.length === 0) return head.replace(/>$/, '/>')
  return `${head}${children.map(toHtml).join('')}</${type}>`
}

// ------------------------------------------------------------------- loading

/**
 * Load client.js and return a render function that runs the real component with a
 * fresh shim, flushing its effects and re-rendering until it settles.
 */
function loadClient () {
  const source = readFileSync(join(root, 'client.js'), 'utf8')
  const holder = {}
  const fakeWindow = { __ModuleLoader__: { load: (spec) => { holder.spec = spec } } }
  const shims = []
  const fakeRequire = (name) => {
    if (name !== 'react') throw new Error(`unexpected require: ${name}`)
    const shim = createShim()
    shims.push(shim)
    return shim.react
  }
  new Function('window', 'require', source)(fakeWindow, fakeRequire)
  const exported = holder.spec.factory(fakeRequire)
  return { exported, shims }
}

/** 夹具侧补丁：client.js 里已经删掉、却还挂在 __internals 里的符号。 */
const patchedExports = []

/**
 * `__internals` 是 client 自己导出的对象，任何一个未定义的标识符都会让整个
 * factory 抛 ReferenceError —— 组件还没开始渲染就全挂了。这里只补上「已删除
 * 但仍被导出」的符号，并且逐条记进 patchedExports 打到 stdout：图上看到的东西
 * 来自真实组件，缺口的清单也必须一起交出去，不能靠静默兜底假装没事。
 */
function loadClientWithPatch () {
  try {
    return loadClient()
  } catch (failure) {
    const missing = /^(\w+) is not defined$/.exec(String(failure && failure.message))
    if (missing === null) throw failure
    patchedExports.push(missing[1])
    const source = readFileSync(join(root, 'client.js'), 'utf8')
    const holder = {}
    const fakeWindow = { __ModuleLoader__: { load: (spec) => { holder.spec = spec } } }
    const shims = []
    const fakeRequire = (name) => {
      if (name !== 'react') throw new Error(`unexpected require: ${name}`)
      const shim = createShim()
      shims.push(shim)
      return shim.react
    }
    const patched = source.replace(
      new RegExp(`^(\\s*)${missing[1]},\\s*$`, 'm'),
      `$1${missing[1]}: undefined,`,
    )
    if (patched === source) throw failure
    new Function('window', 'require', patched)(fakeWindow, fakeRequire)
    return { exported: holder.spec.factory(fakeRequire), shims }
  }
}

const { exported, shims } = loadClientWithPatch()
const harness = exported.__harness

/** Render one component to HTML, flushing effects and letting state settle. */
async function render (component, props) {
  const shim = shims[shims.length - 1]
  // 台账宽度由组件自己量，所以每次渲染前把「量得到的宽度」对到这一档。
  measuredWidth = Number.isFinite(props.width) ? props.width : 960
  shim.state.cells = []
  shim.state.index = 0
  shim.state.effects = []
  shim.state.cleanups = []
  shim.state.dirty = false
  let html = ''
  for (let pass = 0; pass < 6; pass += 1) {
    shim.state.index = 0
    html = toHtml(component(props))
    const effects = shim.state.effects
    shim.state.effects = []
    for (const effect of effects) {
      try {
        const cleanup = await effect()
        // 组件会返回 clearInterval 之类的清理函数。夹具跑完就把它们收起来，
        // 否则像台账的秒表那样每帧起一个定时器，node 永远不退出。
        if (typeof cleanup === 'function') shim.state.cleanups.push(cleanup)
      } catch {
        // A fixture effect that cannot run is not a render failure.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (!shim.state.dirty) break
    shim.state.dirty = false
  }
  // 卸载：HTML 已经拿到了，剩下的定时器和订阅留着只会让进程不退出。
  for (const cleanup of shim.state.cleanups) {
    try {
      cleanup()
    } catch {
      // 清理失败也不影响已经渲染出来的图。
    }
  }
  shim.state.cleanups = []
  return html
}

// ------------------------------------------------------------------- fixtures

// 字典直接用 client.js 导出的那一份，不再手抄。手抄副本每加一条文案就漂移一次，
// 已经漂过三处：连续派发、meaningfulSubject.desc、两条 modelUnavailable ——
// 表现在截图里写着旧文案，图看着对、话是假的。
const dict = harness.dictionaries.zh
const t = (key) => (typeof dict[key] === 'string' ? dict[key] : key)

const DEFAULTS = {
  enabled: true,
  mode: 'enforce',
  defaultDispatchOn: true,
  dispatchMode: 'A',
  reusePolicy: 'reuse',
  subagentModel: 'same',
  subagentReasoning: 'same',
  subagentGoalMode: false,
  maxBlockedPerTurn: 3,
  litterNudges: true,
  redispatchNudge: true,
  autoPurgeCompleted: true,
  purgeTiming: 'next-turn',
  purgeNudgeLimit: 2,
  showCompletedInPanel: false,
  purgeArchive: true,
  rosterPath: '~/.dsh/agent-roster.md',
  metricsPath: '~/.dsh/team-dispatch-metrics.jsonl',
  rosterBackupDir: '~/.dsh/agent-roster-backups',
  sessions: '',
}

// 设置页的模型 / 推理强度两个下拉由宿主的 modelCatalog 喂，client.js 里是
// loadCatalog(remote) → remote.session.modelCatalog()。夹具不传 remote，store.catalog
// 永远空，两个下拉就只剩「与主对话一致」+ 一个被禁用的推理强度框 —— 那不是真实样子。
// 这里照 modelChoices 认的字段（groups[].models[].reasoning.efforts）造一份。
const MODEL_CATALOG = {
  groups: [
    {
      id: 'deepseek',
      models: [
        {
          id: 'deepseek-v4.1-flash',
          name: 'deepseek-v4.1-flash',
          reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], defaultEffort: 'high' },
        },
        {
          id: 'deepseek-v4.1',
          name: 'deepseek-v4.1',
          reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'medium', name: 'medium' }, { id: 'high', name: 'high' }], defaultEffort: 'medium' },
        },
      ],
    },
  ],
}

function fakeRemote (value) {
  return {
    settings: {
      describe: async () => ({
        ok: true,
        value: { namespaces: [{ ns: 'team-dispatch', revision: 7, value, base: {}, user: {} }] },
      }),
      update: async (ns, patch) => {
        Object.assign(value, patch)
        return { ok: true, value: { namespaces: [{ ns: 'team-dispatch', revision: 8, value }] } }
      },
    },
    session: {
      modelCatalog: async () => ({ ok: true, value: MODEL_CATALOG }),
    },
  }
}

async function chipFixture (value, label) {
  harness.store.phase = 'ready'
  harness.store.value = value
  harness.store.sessions = {}
  harness.store.error = ''
  harness.store.writeError = ''
  const html = await render(harness.DispatchChip, {
    t,
    remote: fakeRemote(value),
    sessionId: 'session-fixture',
  })
  return { label, html }
}

function page (body, extraCss = '') {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<style>
:root{
  --dsh-bg:#1b1b1d; --dsh-surface:#242427; --dsh-text:#e8e8ea; --dsh-border:rgba(255,255,255,.16);
  --dsh-hover-bg:rgba(255,255,255,.09); --dsh-accent:#4f8cff; --dsh-menu-bg:#2a2a2e;
  --dsh-font:-apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif;
}
html,body{margin:0;background:var(--dsh-bg);color:var(--dsh-text);font-family:var(--dsh-font);}
body{padding:20px;}
.stage{background:var(--dsh-surface);border:1px solid var(--dsh-border);border-radius:10px;padding:16px;}
h3{font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;opacity:.55;margin:0 0 10px;}
.row{display:flex;gap:28px;align-items:center;flex-wrap:wrap;}
.tile{display:flex;flex-direction:column;align-items:center;gap:6px;font-size:11px;opacity:.8;}
${harness.CSS}
${extraCss}
</style></head><body>${body}</body></html>`
}

const written = []
/** 出图之外的自检：图里少一组、少一列当场喊出来，别等看图才发现。 */
const missing = []

function noteSettingsCoverage (html) {
  for (const key of ['group.policy', 'group.runtime', 'group.purge', 'group.files']) {
    const label = t(key)
    if (!html.includes(`>${label}<`)) missing.push(`设置页缺分组「${label}」（字典键 ${key}）`)
  }
  // 字段清单以 src/config.js 的 FORM_FIELDS 为准：那张表就是“表单该显示什么”的定义，
  // 夹具自己再写一份等于把被测对象抄一遍。
  for (const name of FORM_FIELDS) {
    const label = t(`field.${name}`)
    if (!html.includes(`>${label}<`)) missing.push(`设置页缺字段「${label}」（字典键 field.${name}）`)
  }
  // 字典里没有对应条目时 t() 原样返回键名，那种图等于没画。逐键枚举挡不住以后新增的键，
  // 真正的守门人是 noteBareKeys()。
  for (const key of html.match(/field\.[A-Za-z]+/g) ?? []) {
    if (t(key) === key) missing.push(`字典副本缺条目：${key}`)
  }
}

/**
 * 裸键名兜底：夹具字典是 client.js 字典的手抄副本，client.js 每加一条文案，
 * 副本就可能漏一条，图里直接显示 `panel.policy.reuseDesc`。
 * 逐键枚举永远追不上新增，所以反过来判：凡长得像字典键的可见文本都算漏。
 */
const KEY_SHAPE = /^(panel|field|col|group|tab|view|chip|save|err|nav)(\.[A-Za-z0-9_-]+)+$/

function noteBareKeys (name, html) {
  // 只看文本节点，避免把 CSS 里的 `.td-panel__row` 之类当键名。
  const lines = html.replace(/<[^>]*>/g, '\n').split('\n')
  const reported = new Set()
  for (const line of lines) {
    const text = line.trim()
    if (text === '' || reported.has(text)) continue
    if (!KEY_SHAPE.test(text)) continue
    reported.add(text)
    missing.push(`${name}.html 里出现裸字典键「${text}」——夹具字典副本缺这条，或 client.js 新加了文案没同步`)
  }
}

/**
 * 静态 HTML 的样式检查：DOM 齐不等于图能用。上一版只数了字段，没查 style 到底
 * 生效没有，结果 grid 模板写成 camelCase，浏览器一条不认，九列全堆成一列。
 */
const STYLE_RULES = [
  // [夹具名, 必须出现的 CSS 属性, 最低次数]
  ['view-tab', 'grid-template-columns', 1],
  ['view-tab-narrow', 'grid-template-columns', 1],
]

/**
 * 属性选择器命中：client.js 的 CSS 用 `input:not([type='checkbox'])` 这类选择器
 * 决定输入框走深色还是原生白底。夹具只要漏掉一个属性，那一整块样式就静默失效，
 * 而 DOM 节点数完全看不出来 —— 所以这里必须正向断言它们真的出现了。
 */
const ATTR_SELECTOR_RULES = [
  // [夹具名, 选择器片段, 最低命中次数, 说明]
  ['settings-section', 'type="text"', 1, "input[type='text'] 的深色输入框样式"],
  ['settings-section', 'type="number"', 1, "input[type='number'] 的深色输入框样式"],
  ['settings-section', 'class="td-switch"', 1, '开关胶囊 .td-switch 的胶囊样式'],
  ['settings-section', 'data-on=', 1, '[data-on] 的开关选中态样式'],
  ['chip-and-panel', 'type="button"', 1, 'button[type="button"] 与表单语义'],
  ['view-tab', 'data-on=', 1, '[data-on] 的选中态样式'],
  ['view-tab', 'data-state=', 1, '[data-state] 的图标状态样式'],
]

function noteStyles (name, html) {
  const camel = html.match(/style="[^"]*[a-z][A-Z][^"]*"/g) ?? []
  if (camel.length > 0) {
    missing.push(`${name}.html 的 style 属性里还有 camelCase 键（浏览器会忽略）：${camel[0].slice(0, 80)}`)
  }
  for (const [target, prop, min] of STYLE_RULES) {
    if (target !== name) continue
    const hits = html.split(prop).length - 1
    if (hits < min) missing.push(`${name}.html 缺 CSS 属性 ${prop}（应 ≥${min}，实际 ${hits}）`)
  }
  for (const [target, needle, min, why] of ATTR_SELECTOR_RULES) {
    if (target !== name) continue
    const hits = html.split(needle).length - 1
    if (hits < min) missing.push(`${name}.html 缺属性 ${needle}（应 ≥${min}，实际 ${hits}）—— 会导致${why}失效`)
  }
  // 关键 class 得真的挂到元素上：className 没转 class 时它们一个都不存在。
  for (const cls of ['td-row', 'td-cell']) {
    if (!html.includes(`class="${cls}`) && !html.includes(` ${cls}"`) && !html.includes(`class="td-row`)) {
      if (!html.includes(cls)) missing.push(`${name}.html 缺关键 class ${cls}`)
    }
  }
}

function noteModelColumn (html) {
  const header = t('col.model')
  if (!html.includes(`>${header}<`)) {
    missing.push(`侧栏缺模型列表头「${header}」（字典键 col.model）`)
    return
  }
  // 表头在、单元格全空，说明 readRows 没把 child.model 交给 rowCells。
  if (!html.includes('deepseek-v4.1-flash')) {
    missing.push('模型列没有值：投影里缺 modelSelection，十列里 model 一律渲染成「—」')
  }
}

/**
 * 「在做什么」这一列的三种情形，一种都不能混。
 *
 * 宿主把子代理的 label 在创建时冻结，复用过的代理会一直显示它当初被造出来时的那件活，
 * 所以还在跑的行拿花名册的 doing 压过 label。但花名册那条记录证明的是「上一次干什么」，
 * 代理收工之后它不会自己消失 —— 一条收工的行挂着最后那件活，读起来就像活还没干完，
 * 而那是任务板该管的事。所以：
 *   在跑 + 有花名册行 → 花名册的 doing
 *   在跑 + 没花名册行 → 冻结的 label
 *   收工（无论有没有花名册行）→ 破折号
 */
/**
 * 状态列：在跑与收工必须画成两个不同的词。
 *
 * 这一列存在的理由就是用户那句「可以再补一个状态进到ui 显示是否运行」——
 * 如果两态渲染成同一个词，或者字典键没接上（图里出现 `state.running` 这种
 * 裸键），这一列等于没有。所以两态各断言一次，缺一不可。
 */
function noteStateColumn (html) {
  const running = t('state.running')
  const settled = t('state.settled')
  if (!html.includes(`>${running}<`)) {
    missing.push(`状态列没有「${running}」：t1/t3 在跑，图里应该出现这个词`)
  }
  if (!html.includes(`>${settled}<`)) {
    missing.push(`状态列没有「${settled}」：t2 已收工，图里应该出现这个词`)
  }
}

function noteTaskColumn (html) {
  const fromRoster = '重放 93647d97 的请求头，定位 overflow 触发点'
  const frozenOverridden = '取证 header overflow 与请求头重放路径'
  const frozenFallback = '写 UI 单测并跑通 122 项断言'
  const settledStaleRoster = '核对九列取值来源，补 usageBuckets 的 inputTokens 分支'
  if (!html.includes(fromRoster)) {
    missing.push('在跑的行没读花名册：t1 在跑且花名册有行，图里应该出现那行的 doing')
  }
  if (html.includes(frozenOverridden)) {
    missing.push('在跑的行还在显示冻结的 label：t1 有花名册行时不该出现创建时的那句话')
  }
  if (!html.includes(frozenFallback)) {
    missing.push('在跑的行回落坏了：t3 在跑但没花名册行，应该回落到冻结的 label')
  }
  if (html.includes(settledStaleRoster)) {
    missing.push('收工的行还在显示花名册里那条旧活：t2 已经收工，应该只有破折号')
  }
}

async function shoot (name, html, width, height, fullPage = true) {
  noteStyles(name, html)
  noteBareKeys(name, html)
  const file = join(out, `${name}.html`)
  writeFileSync(file, html, 'utf8')
  written.push({ name, file })
  return { name, width, height, fullPage }
}

// 1) 图标四态 + 24 网格对照 + 放大看留缝
{
  const states = ['off', 'on', 'disabled']
  const tile = (state, size, scale = 1) => {
    const icon = harness.DispatchChip
    // 图标本身是 DispatchChip 里的私有组件，用同样的几何重画一次：
    const grid = size <= 16
      ? { viewBox: '0 0 16 16', strokeWidth: 1.5, nodes: [[3.5, 8, 1.5], [12.5, 3.5, 1.5], [12.5, 8, 1.5], [12.5, 12.5, 1.5]], path: 'M5.75 8H8M8 3.5V12.5M8 3.5H9.75M8 8H9.75M8 12.5H9.75' }
      : { viewBox: '0 0 24 24', strokeWidth: 1.5, nodes: [[5, 12, 1.75], [19.5, 5.5, 1.5], [19.5, 12, 1.5], [19.5, 18.5, 1.5]], path: 'M7.5 12H10.5M10.5 5.5V18.5M10.5 5.5H17M10.5 12H17M10.5 18.5H17' }
    const circles = grid.nodes.map(([cx, cy, r]) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="currentColor" stroke="none"/>`).join('')
    const path = `<path d="${grid.path}" stroke="currentColor" stroke-width="${grid.strokeWidth}" stroke-linecap="round" stroke-linejoin="round"/>`
    const cls = state === 'on' ? ' td-icon--on' : state === 'disabled' ? ' td-icon--disabled' : ''
    return `<div class="tile" style="color:${state === 'on' ? 'var(--dsh-accent)' : 'inherit'}">
      <svg class="td-icon${cls}" viewBox="${grid.viewBox}" width="${size * scale}" height="${size * scale}" fill="none">${path}${circles}</svg>
      <span>${state} · ${size}px${scale > 1 ? ` ×${scale}` : ''}</span></div>`
  }
  const big = (size) => {
    const scale = size <= 16 ? 12 : 8
    return tile('off', size, scale).replace('off ·', 'geometry ·')
  }
  const body = `<div class="stage"><h3>图标四态 · 16px</h3><div class="row">
    ${tile('off', 16)}${tile('on', 16)}${tile('disabled', 16)}
  </div>
  <h3 style="margin-top:22px">图标四态 · 24px</h3><div class="row">
    ${tile('off', 24)}${tile('on', 24)}${tile('disabled', 24)}
  </div>
  <h3 style="margin-top:22px">实测：16px 档三个子节点与三条横线之间的空隙</h3><div class="row">
    ${big(16)}${big(24)}
  </div></div>`
  await shoot('icon-states', page(body, `
.td-icon{opacity:.78}
.td-icon--on{opacity:1}
.td-icon--disabled{opacity:.4}
  `), 720, 620)
}

// 2) 输入框图标三态（开 / 关 / 总开关关闭）+ 右键面板
{
  const onChip = await chipFixture({ ...DEFAULTS }, 'on')
  const offChip = await chipFixture({ ...DEFAULTS, sessions: JSON.stringify({ 'session-fixture': { dispatchOn: false, ts: 1 } }) }, 'off')
  const disabledChip = await chipFixture({ ...DEFAULTS, enabled: false }, 'disabled')
  harness.store.panelOpen = true
  // 面板里的复用策略现在是单选组，'new' 能看到「新派」那一项被选中。
  const withPanel = await render(harness.DispatchChip, {
    t,
    remote: fakeRemote({ ...DEFAULTS, reusePolicy: 'new', autoPurgeCompleted: false }),
    sessionId: 'session-fixture',
  })
  const body = `<div class="stage" style="display:flex;flex-direction:column;gap:26px">
    <div><h3>输入框图标 · 亮（本会话派发开）</h3><div class="row">${onChip.html}</div></div>
    <div><h3>输入框图标 · 灭（本会话派发关）</h3><div class="row">${offChip.html}</div></div>
    <div><h3>输入框图标 · 禁用（插件总开关关闭）</h3><div class="row">${disabledChip.html}</div></div>
    <div style="padding-top:460px"><h3>右键快捷面板（复用策略单选，选中「始终新派」）</h3>
      <!-- 面板是 .td-panel{right:0;bottom:calc(100% + 8px)}，往 chip 的右上方翻。真实界面里
           图标就在输入框右端、面板往上弹，夹具得给上方留够高度，否则面板顶被裁掉。 -->
      <div class="row" style="justify-content:flex-end;padding-right:16px">${withPanel}</div></div>
  </div>`
  await shoot('chip-and-panel', page(body, '.td-chip__button{color:var(--dsh-text)}'), 720, 1060)
}

// 3) 设置页四组：派发策略 / 子代理运行 / 已完成任务清理 / 文件与台账
{
  // enabled 不进表单（总开关在插件列表里），所以这里不带它。
  const { enabled: _enabled, ...formValue } = DEFAULTS
  // 路由值是真的 JSON 对，不是模型名：client.js 的 parseRoute 只认
  // JSON.stringify([provider, model])，写成裸模型名会被当成「与主对话一致」。
  const route = JSON.stringify(['deepseek', 'deepseek-v4.1-flash'])
  const value = {
    ...formValue,
    reusePolicy: 'new',
    subagentModel: route,
    subagentReasoning: 'high',
    autoPurgeCompleted: true,
    purgeTiming: 'immediate',
    purgeNudgeLimit: 3,
  }
  const scope = {
    getSnapshot: () => ({
      status: 'ready',
      value,
      writable: true,
      revision: 7,
    }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const html = await render(harness.SettingsSection, {
    t,
    scope,
    remote: fakeRemote(value),
    savePatch: async () => {},
  })
  noteSettingsCoverage(html)
  const body = `<div class="stage"><h3>设置页 · 智能体调度 · 四组（含自动清理五项）</h3>${html}</div>`
  await shoot('settings-section', page(body), 760, 1400)
// 设置页顶部那条 Star / issue：链接是给用户复制到 issue 和群里的，所以既要
// 文案在，也要 href 真的是完整地址、带 rel 防护。
{
  const html = readFileSync(join(out, 'settings-section.html'), 'utf8')
  if (!html.includes('点个 Star')) fail('设置页顶部没有 Star 提示行')
  if (!html.includes('https://github.com/yyyyyyyywsy/dsh-team-dispatch/issues')) fail('设置页顶部没有提 issue 的链接')
  if (!html.includes('rel="noreferrer noopener"')) fail('外链没带 rel=noreferrer noopener')
}
}

// 4) 侧栏 tab：空状态 + 三条横条（三个断点）
{
  // 模型列读的是子代理投影里的 modelSelection（先 next 再 lastUsed），
  // 不是 catalog 上的字段 —— 照真实 contract 给值，模型列才会出字。
  // createdAt 用真实毫秒：花名册按「这条登记是不是在这个代理创建之后」过滤同名记录，
  // 给 1/2/3 这种假值会让所有真实时间戳都判成「早于创建」，整列回落成冻结 label。
  const T0 = Date.parse('2026-11-28T09:00:00')
  const catalog = [
    { id: 'child-a', createdAt: T0, mode: 'continuable', name: 't1', label: '取证 header overflow 与请求头重放路径' },
    { id: 'child-b', createdAt: T0 + 60000, mode: 'one-shot', name: 't2', label: '核对台账字段与四类 TEAM_ code 的落盘' },
    { id: 'child-c', createdAt: T0 + 120000, mode: 'continuable', name: 't3', label: '写 UI 单测并跑通 122 项断言' },
  ]
  const projections = {
    'session-fixture': {
      subagentCatalog: catalog,
      // 任务板是第二块。四条覆盖三种状态加一条被依赖挡着的：
      // 有 owner 的进行中、没人认领的待办、已完成、已删除（readTasks 要丢掉它）。
      agentTeam: {
        enabled: true,
        tasks: [
          { id: 'task-7', revision: 3, subject: '修 client.js 的投影读取形状', description: '', status: 'in_progress', ownerName: 't1', blockedBy: [], writeScopes: ['client.js'], ready: true, writeScopeWarnings: [] },
          { id: 'task-8', revision: 1, subject: '重出截图并目视两块', description: '', status: 'pending', blockedBy: ['task-7'], writeScopes: [], ready: false, writeScopeWarnings: [] },
          { id: 'task-9', revision: 2, subject: '补 README 的两块说明', description: '', status: 'completed', ownerName: 't2', blockedBy: [], writeScopes: ['README.md'], ready: false, writeScopeWarnings: [] },
          { id: 'task-6', revision: 4, subject: '已经删掉的那条', description: '', status: 'deleted', blockedBy: [], writeScopes: [], ready: false, writeScopeWarnings: [] },
        ],
      },
    },
    'child-a': {
      // 宿主真实投影：tokenUsage 四个桶在顶层，不再套 totals/last；
      // 轮数与步数在独立的 sessionStats 里。
      tokenUsage: { uncachedInputTokens: 482000, outputTokens: 31200, cacheReadTokens: 331000, cacheWriteTokens: 0 },
      sessionStats: { turns: 7, steps: 24 },
      subagentTiming: { settledMs: 248000 },
      modelSelection: { lastUsed: { provider: 'deepseek', model: 'deepseek-v4.1-flash' } },
      running: false,
    },
    'child-b': {
      tokenUsage: { uncachedInputTokens: 156000, outputTokens: 9400, cacheReadTokens: 96000, cacheWriteTokens: 0 },
      sessionStats: { turns: 3, steps: 11 },
      subagentTiming: { settledMs: 74000 },
      modelSelection: { next: { provider: 'deepseek', model: 'deepseek-v4.1' } },
      running: false,
    },
    'child-c': {
      tokenUsage: { uncachedInputTokens: 208000, outputTokens: 21800, cacheReadTokens: 132000, cacheWriteTokens: 0 },
      sessionStats: { turns: 5, steps: 31 },
      subagentTiming: { settledMs: 3000, active: { since: 3000, through: 3000 } },
      modelSelection: { next: { provider: 'deepseek', model: 'deepseek-v4.1-flash' } },
      running: true,
    },
  }
  harness.setProjectionSource((id) => projections[id])
  harness.store.phase = 'ready'
  harness.store.value = { ...DEFAULTS, showCompletedInPanel: true }
  harness.store.sessions = {}
  harness.store.now = Date.now()
  // 跑着的那个子代理：active.since 要贴着 now，否则耗时算出来是个几分钟的假数。
  projections['child-c'].subagentTiming.active = { since: harness.store.now - 12000, through: harness.store.now }
  // t1 也留在跑：它是唯一一个「在跑 + 花名册有行」的样本，noteTaskColumn 靠它证明
  // 花名册压过冻结 label 这条优先级还成立。t2 故意保持收工 —— 它花名册有行，
  // 图里必须是破折号，那是「收工的行不挂旧活」的唯一证据。
  projections['child-a'].subagentTiming.active = { since: harness.store.now - 61000, through: harness.store.now }
  projections['child-a'].running = true
  // 花名册那列要压过宿主冻结的 label。t1 的 label 是「取证 header overflow 与请求头重放路径」，
  // 这里故意给一行完全不同的 doing —— 图里显示哪一个，就说明 readRows 读的是哪一个。
  // 另外 t3 不给花名册行，用它验证「没有花名册行时回落到冻结的 label」。
  // t1 给两行同名记录：一行是上个项目留下来的（早于 createdAt），一行是本轮的。
  // 只显示后者才算对；显示前者就是串台，那是用户报过的「把别的对话的整过来了」。
  harness.store.roster = new Map([
    ['t1', [
      { name: 't1', scope: '串口屏图集', doing: '上个项目的活：量完成态顶栏几何', artifact: '别的项目/顶栏.md', used: '2026-11-27 19:34', usedMs: Date.parse('2026-11-27T19:34:00') },
      { name: 't1', scope: '请求头链路', doing: '重放 93647d97 的请求头，定位 overflow 触发点', artifact: '中间产物/header-notes.md', used: '2026-11-28 10:12', usedMs: Date.parse('2026-11-28T10:12:00') },
    ]],
    ['t2', [
      { name: 't2', scope: '台账字段', doing: '核对九列取值来源，补 usageBuckets 的 inputTokens 分支', artifact: '中间产物/验证报告.md', used: '2026-11-28 11:05', usedMs: Date.parse('2026-11-28T11:05:00') },
    ]],
  ])

  // DispatchView 挂载时会 refresh()，而 refresh 走 remote.settings.describe()，
  // 那会把 store.value 整个换回 fakeRemote 里那份 —— 只改 store.value 不够，
  // 两边都得带上同一个值，否则被过滤掉的行白等一场。
  const VIEW_VALUE = { ...DEFAULTS, showCompletedInPanel: true }
  const empty = await render(harness.DispatchView, { t, remote: fakeRemote(VIEW_VALUE), sessionId: 'session-empty', width: 720 })
  const wide = await render(harness.DispatchView, { t, remote: fakeRemote(VIEW_VALUE), sessionId: 'session-fixture', width: 720 })
  const mid = await render(harness.DispatchView, { t, remote: fakeRemote(VIEW_VALUE), sessionId: 'session-fixture', width: 680 })
  const narrow = await render(harness.DispatchView, { t, remote: fakeRemote(VIEW_VALUE), sessionId: 'session-fixture', width: 640 })

  const block = (label, html, width) => `<div style="margin-bottom:22px">
    <h3>${label}</h3>
    <div style="width:${width}px;border:1px solid var(--dsh-border);border-radius:8px;overflow:hidden">${html}</div></div>`
  const body = `<div class="stage">
    ${block('空状态 · 720px（只有一行文案，没有表头）', empty, 720)}
    ${block('三条横条 · 720px（十列全在，含模型列）', wide, 720)}
    ${block('三条横条 · 680px（十列全在，列宽收窄）', mid, 680)}
    ${block('三条横条 · 640px（十列全在，最窄档）', narrow, 640)}
  </div>`
  // 两张表两种口径：上面那张列全部子代理，下面那张才受「显示已完成」筛。
  // 关掉开关再渲染一次，收工的行必须还在 —— 这是 0.4.7 做反了的那条。
  const doneOff = await render(harness.DispatchView, { t, remote: fakeRemote({ ...DEFAULTS, showCompletedInPanel: false }), sessionId: 'session-fixture', width: 720 })
  const settledLabel = t('state.settled')
  if (!doneOff.includes(`>${settledLabel}<`)) {
    missing.push('「显示已完成」关掉之后收工的行消失了：它只该筛下面的任务板，不该筛子智能体表')
  }
  // 行数比文案可靠：收工行的「在做什么」按设计就是破折号，label 不该出现。
  // 三条子代理关掉开关之后仍应是三行（0.4.7 那版只剩两行）。
  const countRows = (html) => (html.match(/class="td-row"/g) ?? []).length
  const rowsOff = countRows(doneOff)
  if (rowsOff !== 3) {
    missing.push(`「显示已完成」关掉之后子智能体表只剩 ${rowsOff} 行，应该是 3 行：收工的代理也要在表里`)
  }

  noteModelColumn(wide)
  noteStateColumn(wide)
  noteTaskColumn(wide)
  await shoot('view-tab', page(body, '.td-view{height:auto}.td-view__body{overflow:visible}'), 800, 1100)
}

// 5) 窄宽度：确认按「步数→轮数→缓存命中」顺序隐藏
{
  const T3 = Date.parse('2026-11-28T09:00:00')
  harness.store.now = Date.now()
  harness.setProjectionSource((id) => ({
    'session-fixture': { subagentCatalog: [{ id: 'child-a', createdAt: T3, mode: 'continuable', name: 't1', label: '取证 header overflow 与请求头重放路径' }] },
    'child-a': {
      tokenUsage: { uncachedInputTokens: 482000, outputTokens: 31200, cacheReadTokens: 331000, cacheWriteTokens: 0 },
      sessionStats: { turns: 7, steps: 24 },
      subagentTiming: { settledMs: 248000 },
      modelSelection: { lastUsed: { provider: 'deepseek', model: 'deepseek-v4.1-flash' } },
      running: false,
    },
  })[id])
  // 这一档也是 finished 行，同样要在 showCompletedInPanel 开着的时候才画得出来。
  const NARROW_VALUE = { ...DEFAULTS, showCompletedInPanel: true }
  const at599 = await render(harness.DispatchView, { t, remote: fakeRemote(NARROW_VALUE), sessionId: 'session-fixture', width: 599 })
  const at559 = await render(harness.DispatchView, { t, remote: fakeRemote(NARROW_VALUE), sessionId: 'session-fixture', width: 559 })
  const block = (label, html, width) => `<div style="margin-bottom:22px"><h3>${label}</h3>
    <div style="width:${width}px;border:1px solid var(--dsh-border);border-radius:8px;overflow:hidden">${html}</div></div>`
  // 阈值取自 client.js：<640 掉 steps，<600 掉 turns，<560 掉 cache。
  const body = `<div class="stage">
    ${block('599px — 掉「步数」和「轮数」（<640 掉 steps，<600 掉 turns）', at599, 599)}
    ${block('559px — 再掉「缓存命中」（<560）', at559, 559)}
  </div>`
  await shoot('view-tab-narrow', page(body, '.td-view{height:auto}.td-view__body{overflow:visible}'), 700, 700)
}

// ------------------------------------------------------------------ screenshots

const plan = [
  { name: 'icon-states', width: 720 },
  { name: 'chip-and-panel', width: 720 },
  { name: 'settings-section', width: 760 },
  { name: 'view-tab', width: 800 },
  { name: 'view-tab-narrow', width: 700 },
]

writeFileSync(join(out, 'plan.json'), JSON.stringify(plan, null, 2), 'utf8')
console.log(`写出 ${written.length} 个 HTML 到 ${out}`)
for (const item of written) {
  const bytes = statSync(item.file).size
  console.log(`  ${item.name}.html  ${bytes} B  ${item.file}`)
}
if (patchedExports.length > 0) {
  console.log('')
  console.log(`夹具侧兜底 ${patchedExports.length} 处（client.js 的 __internals 还导出已删符号）：`)
  for (const name of patchedExports) console.log(`  ~ ${name} 已按 undefined 处理，请在 client.js 里删掉这行导出`)
}
if (missing.length > 0) {
  console.log('')
  console.log(`夹具自检 ${missing.length} 条不达标（图已出，但内容缺件）：`)
  for (const line of missing) console.log(`  ! ${line}`)
  process.exitCode = 1
} else {
  console.log('夹具自检通过：四组设置字段齐全，模型列有表头也有值。')
}
