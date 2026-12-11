// 用户要求清单的纯函数层。只做数据变换，不读文件不发请求

// 四态：待办 / 正在处理 / 等人 / 已完成。
// 中间那档不是为了好看——一条活被认领之后，清单上还写着「待办」，
// 主代理和用户都看不出它到底有没有人管；而只写「已完成」又会撒谎。
// 「等人」是第四档，不是第三档的变体：它说的是这条活卡在用户身上
// （要登录、要装依赖、要把设备接上、要他拍板），主代理再使劲也推不动。
// 把它当「没做完」记，收尾门就会一直拦着，换来的只是模型去调没用的工具凑步数。
export const REQ_STATUSES = Object.freeze(['open', 'in_progress', 'waiting', 'done'])

// 没做完的两种。判定「还欠不欠账」只认这个函数，别在各处自己写 === 'open'，
// 加一档状态时漏掉一处，那一处就会把在办的事当成干完了。
// waiting 故意不在这里：卡在用户身上的活不欠主代理的账，它该被显示、被提醒，
// 但不该挡住这一轮结束。
export function isOpenStatus (status) {
  return status === 'open' || status === 'in_progress'
}

// 清单里的条目分两种：要干的活，和用户说过但不用干的背景（方向、说明、约束）。
// 只有 need 算活；其余照样记下来，不然用户下次问「我上次说的那个限制呢」就找不到。
// 不分类的话，要么漏记用户的真要求，要么把一句「随便你怎么做」也变成一条待办。
export const REQ_KINDS = Object.freeze(['need', 'direction', 'note', 'constraint'])

// 条目的可见性。clean 就是正常记着、注入、面板显示；skip 是「这一条我判断过，
// 确实不该进清单」——它只留下一个数量，正文不注入、面板不显示。
// 为什么还要留痕：需求闸门问的是「你到底看没看过用户这句话」，全空白的清单
// 和「看过、判定不用记」在磁盘上长得一样。留个计数就能把这两件事分开，
// 又不至于把一条没必要的要求塞进上下文里反复提醒。
export const REQ_SCOPES = Object.freeze(['clean', 'skip'])

// 行首的方括号标记。中英文都认，写 sync 的时候不用查词表。
const KIND_MARKS = Object.freeze({
  需求: 'need', need: 'need',
  方向: 'direction', direction: 'direction',
  说明: 'note', note: 'note',
  约束: 'constraint', constraint: 'constraint',
})

// [跳过] / [skip]：这条不记账面，只记一笔「判过」。
const SKIP_MARKS = Object.freeze({ 跳过: 'skip', 不记: 'skip', skip: 'skip', 无需记录: 'skip' })

export const KIND_LABEL = Object.freeze({
  need: '需求',
  direction: '方向',
  note: '说明',
  constraint: '约束',
})

// 背景条目按身份分组。这三类永远不会被「做完」清掉，条数只会往上积，
// 混着排成一长串就是一面墙，没人读第二遍（req-184）。
export const OTHER_GROUPS = Object.freeze(['约束', '方向', '说明'])

// 每组最多列几条。超出的是「用 action=list 看全」——注入里要留的是
// 那几条真的在用，不是一份完整档案。面板那边另有自己的折叠。
export const OTHER_GROUP_LIMIT = 3

export function isKind (value) {
  return typeof value === 'string' && REQ_KINDS.includes(value)
}


export function isScope (value) {
  return typeof value === 'string' && REQ_SCOPES.includes(value)
}

/**
 * 一行 sync 文本拆成 { text, status, kind }。
 *
 * 标记可以叠加、顺序随意（`[x] [约束] …` 和 `[约束] [x] …` 一个意思），
 * 所以这里是循环剥前缀而不是按固定格式正则。
 */
export function parseEntryLine (raw) {
  let text = typeof raw === 'string' ? raw.trim() : ''
  let status
  let kind
  let scope
  for (;;) {
    // [ ] 也是标记：没打勾而已。不认它，方括号就会留在正文里，面板上整行看着像没解析干净。
    const mark = /^\[([^\]]{0,12})\]\s*/.exec(text)
    if (mark === null) break
    const inner = mark[1].trim().toLowerCase()
    if (inner === 'x') status = 'done'
    else if (inner === '') status = 'open'
    // [~] / [正在处理] / [doing]：认领了但没交。sync 时能把这一档写回去。
    else if (inner === '~' || inner === '正在处理' || inner === 'doing' || inner === 'in_progress') status = 'in_progress'
    // [等] / [等人] / [waiting] / [等用户]：卡在用户身上，主代理推不动。
    else if (inner === '等' || inner === '等人' || inner === '等用户' || inner === 'waiting' || inner === 'blocked') status = 'waiting'
    else if (Object.prototype.hasOwnProperty.call(KIND_MARKS, inner)) kind = KIND_MARKS[inner]
    else if (Object.prototype.hasOwnProperty.call(SKIP_MARKS, inner)) scope = SKIP_MARKS[inner]
    else break
    text = text.slice(mark[0].length)
  }
  // 模型 sync 时常把整行「[ ] req-37 文本」抄进正文，id 是独立字段，正文里不该再有。
  text = text.replace(/^req-\d+\s+/, '')
  return { text: text.trim(), status, kind, scope }
}

// 空清单。seq 是自增号，删掉的 id 不回收
export function emptyBook () {
  return { seq: 0, items: [] }
}

// req-12 里抠出 12，认不出来当 0
function idNumber (id) {
  const m = /^(?:req|note)-(\d+)$/.exec(id)
  return m ? Number(m[1]) : 0
}

// 存盘读回来的一律走这里。坏数据当空清单，不许抛
export function parseBook (raw) {
  let data = raw
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (text === '') return emptyBook()
    try {
      data = JSON.parse(text)
    } catch {
      return emptyBook()
    }
  }
  if (data === null || typeof data !== 'object') return emptyBook()
  if (!Array.isArray(data.items)) return emptyBook()

  const items = []
  let maxId = 0
  for (const row of data.items) {
    if (!row || typeof row !== 'object') continue
    const id = typeof row.id === 'string' ? row.id : ''
    // 老清单的 text 里常带着「[ ] req-37 」这种抄整行留下的前缀，直接显示就是脏数据。
    // 走一遍 parseEntryLine，标记剥掉、id 去掉，正文才只剩那句话本身。
    const parsed = parseEntryLine(typeof row.text === 'string' ? row.text : '')
    const text = parsed.text
    if (id === '' || text === '') continue
    items.push({
      id,
      text,
      // 老文件里只有 open / done。四态读回来时 done 优先，其次看这一行的标记。
      status: row.status === 'done' || parsed.status === 'done'
        ? 'done'
        : (row.status === 'in_progress' || parsed.status === 'in_progress'
          ? 'in_progress'
          : (row.status === 'waiting' || parsed.status === 'waiting' ? 'waiting' : 'open')),
      // 老清单里没有 kind 这一列，按句子补一次：全当 need 的话，
      // 「不许动数据库」这种也会挂进待办，面板上就分不出活和红线。
      kind: isKind(row.kind) ? row.kind : (parsed.kind || inferKind(text)),
      // 老清单没有这一列，一律当正常条目
      scope: isScope(row.scope) ? row.scope : (parsed.scope === 'skip' ? 'skip' : 'clean'),
      source: typeof row.source === 'string' && row.source !== '' ? row.source : 'user',
      ts: Number.isFinite(row.ts) ? row.ts : 0
    })
    const n = idNumber(id)
    if (n > maxId) maxId = n
  }
  // seq 落后于 items 会撞 id，按最大的补回来
  const seq = Number.isInteger(data.seq) && data.seq > maxId ? data.seq : maxId
  return { seq, items }
}

// 写盘用，末尾留一个换行方便 diff
export function encodeBook (book) {
  const seq = book && Number.isInteger(book.seq) ? book.seq : 0
  const items = book && Array.isArray(book.items) ? book.items : []
  return JSON.stringify({ seq, items }) + '\n'
}

// 约束句的特征是否定祈使：不许 / 不能 / 不得 / 禁止 / 只能。这类话不是「去做一件事」，
// 是「做事的时候别越线」，混进待办里会让人去清一件根本清不掉的东西。
const CONSTRAINT_CUE = /(不许|不准|不得|禁止|只许|只能|不要|不能|别再|别用)/

export function inferKind (text) {
  const clean = typeof text === 'string' ? text.trim() : ''
  if (clean === '') return 'need'
  return CONSTRAINT_CUE.test(clean) ? 'constraint' : 'need'
}

export function addRequirement (book, text, source, kind, prefix) {
  const clean = typeof text === 'string' ? text.trim() : ''
  if (clean === '') return { error: 'text-required' }
  // 显式传了就用传的；没传才按句子猜。模型从不传 kind，光靠参数默认值等于永远判成需求。
  const type = isKind(kind) ? kind : inferKind(clean)
  const tag = typeof prefix === 'string' && prefix !== '' ? prefix : 'req'

  const items = book && Array.isArray(book.items) ? book.items : []
  // 同样的文本还没做完就不再记一条，返回原来那条。
  //
  // 这里按文本找**不分身份**：分类写错了（用户的要求被记成了约束）是最常见的
  // 一种错，而改分类唯一能走的入口就是再 add 一次同一条文本并带上对的 kind。
  // 之前这里带了 `it.kind === type`，结果错分类的条目永远纠正不了——再 add 一次
  // 只会多出一条重复的，两条一起挂在清单上。
  const same = items.find((it) => it.text === clean && it.status === 'open')
  if (same) {
    if (isKind(kind) && kind !== same.kind) {
      const at = items.indexOf(same)
      const next = items.slice()
      next[at] = { ...same, kind }
      return { book: { seq: book.seq, items: next }, item: next[at], reclassified: true }
    }
    if (same.kind === type) return { book, item: same }
    return { book, item: same }
  }

  const seq = (book && Number.isInteger(book.seq) ? book.seq : 0) + 1
  const item = {
    id: tag + '-' + seq,
    text: clean,
    status: 'open',
    kind: type,
    source: typeof source === 'string' && source !== '' ? source : 'user',
    ts: Date.now()
  }
  return { book: { seq, items: [...items, item] }, item }
}

// sync 的一行可能是 "[x] [约束] 别动数据库"，也可能是 { text, status, kind }
function readEntry (entry) {
  if (typeof entry === 'string') return parseEntryLine(entry)
  if (!entry || typeof entry !== 'object') return { text: '', status: undefined, kind: undefined }
  return {
    text: typeof entry.text === 'string' ? entry.text.trim() : '',
    // 三态都得认。漏掉 in_progress 的后果不是「少显示一档」，而是 sync 一次就把
    // 认领过的条目降回 open——模型以为自己在重写清单，实际上把进度清零了。
    status: REQ_STATUSES.includes(entry.status) ? entry.status : undefined,
    kind: isKind(entry.kind) ? entry.kind : undefined,
    scope: isScope(entry.scope) ? entry.scope : undefined,
  }
}

// 整体替换。同文本沿用旧 id 和旧状态，不然面板上的行会跳
export function syncRequirements (book, list) {
  const old = book && Array.isArray(book.items) ? book.items : []
  const rows = Array.isArray(list) ? list : []
  // 全是 [跳过] 的一批不替换清单，只往后追加标记。
  // sync 的字面语义是「这就是完整清单」，可模型想说的是「这些我判过、不用记」。
  // 照替换执行，一次合法的跳过动作就顺手把之前记着的真需求全抹了。
  if (rows.length > 0 && rows.every((entry) => readEntry(entry).scope === 'skip')) {
    return { book: appendSkips(book, rows) }
  }

  const byText = new Map()
  for (const it of old) if (!byText.has(it.text)) byText.set(it.text, it)

  const items = []
  const seen = new Set()
  let seq = book && Number.isInteger(book.seq) ? book.seq : 0
  for (const entry of rows) {
    const { text, status, kind, scope } = readEntry(entry)
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    const prev = byText.get(text)
    if (prev) {
      // 老行没写标记就沿用原来的身份，写了才改——sync 重写整份清单时，
      // 模型经常只抄文本，这时候把 kind 清成 need 等于把分类丢了。
      items.push({ ...prev, text, status: status || prev.status, kind: kind || prev.kind, scope: scope || prev.scope })
      continue
    }

    // 逐字对不上的句子，先看是不是已有条目的另一种说法。
    // sync 每次都是「整份重写」，模型换个说法把同一件事再说一遍太常见；
    // 不在这里合，清单一轮长一条重复的，久了没人愿意读它。
    const type = kind || inferKind(text)
    // 先看这一批里已经收下的，再看上一份清单里没被抄进来的。
    // 只看旧清单的话，同一批里自己重复的两条永远看不见对方。
    const near = findSimilar({ seq, items }, text) || findSimilar(book, text)
    if (near && near.item.kind === type) {
      const at = items.findIndex((it) => it.id === near.item.id)
      if (at >= 0) {
        // 老条目这次已经抄进来了，把这句当补充接在后面
        const cur = items[at]
        if (!cur.text.includes(text)) items[at] = { ...cur, text: `${cur.text}；${text}` }
      } else {
        // 老条目这次没被抄进来，但它和这句是一件事：沿用它的 id 和状态，接上后半句。
        // 丢掉旧 id 会让面板上认领过的进度凭空消失。
        items.push({
          ...near.item,
          text: near.item.text.includes(text) ? near.item.text : `${near.item.text}；${text}`,
          status: status || near.item.status,
          kind: type,
          scope: scope || near.item.scope,
        })
      }
      continue
    }

    seq += 1
    items.push({ id: 'req-' + seq, text, status: status || 'open', kind: type, scope: scope || 'clean', source: 'user', ts: Date.now() })
  }
  return { book: { seq, items } }
}

// 跳过标记只留最近几条：它不进上下文也不上面板，攒着没意义，
// 存在的唯一目的是「证明判过」。
const SKIP_KEEP = 5

function appendSkips (book, rows) {
  const items = book && Array.isArray(book.items) ? book.items.slice() : []
  let seq = book && Number.isInteger(book.seq) ? book.seq : 0
  for (const entry of rows) {
    const { text } = readEntry(entry)
    if (text === '') continue
    if (items.some((it) => it.text === text && it.scope === 'skip')) continue
    seq += 1
    items.push({ id: 'req-' + seq, text, status: 'open', kind: 'note', scope: 'skip', source: 'user', ts: Date.now() })
  }
  const skips = items.filter((it) => it.scope === 'skip')
  const drop = new Set(skips.slice(0, Math.max(0, skips.length - SKIP_KEEP)).map((it) => it.id))
  return { seq, items: drop.size === 0 ? items : items.filter((it) => !drop.has(it.id)) }
}

// 顺序就是优先级：注入按数组顺序输出，越靠上越先做（req-182）。
// 只用 up/down 不用任意下标——面板上给的也是上下两个按钮，跳位没有对应手势。
// neighborId 是面板上「看得见的隔壁那一条」。用户清单那一段只画 need，
// 中间夹着的约束/方向不显示，所以按 items 里的相邻位置换会点到看不见的
// 那条，屏幕上一点变化都没有——这就是「箭头点了没反应」。
export function moveRequirement (book, id, direction, neighborId) {
  if (direction !== 'up' && direction !== 'down') return { error: 'bad-direction' }
  const items = book && Array.isArray(book.items) ? book.items : []
  const at = items.findIndex((it) => it.id === id)
  if (at < 0) return { error: 'not-found' }
  let to = direction === 'up' ? at - 1 : at + 1
  if (typeof neighborId === 'string' && neighborId !== '') {
    const near = items.findIndex((it) => it.id === neighborId)
    if (near < 0) return { error: 'not-found' }
    to = near
  }
  if (to < 0 || to >= items.length) return { book: { seq: book.seq, items } }
  const next = items.slice()
  next[at] = items[to]
  next[to] = items[at]
  return { book: { seq: book && Number.isInteger(book.seq) ? book.seq : 0, items: next } }
}

export function setRequirementStatus (book, id, status) {
  if (!REQ_STATUSES.includes(status)) return { error: 'bad-status' }
  const items = book && Array.isArray(book.items) ? book.items : []
  const at = items.findIndex((it) => it.id === id)
  if (at < 0) return { error: 'not-found' }
  const next = items.slice()
  next[at] = { ...items[at], status }
  return { book: { seq: book.seq, items: next } }
}

export function deleteRequirement (book, id) {
  const items = book && Array.isArray(book.items) ? book.items : []
  const next = items.filter((it) => it.id !== id)
  if (next.length === items.length) return { error: 'not-found' }
  // seq 不动，删掉的号不能回收
  return { book: { seq: book && Number.isInteger(book.seq) ? book.seq : 0, items: next } }
}

// 把 done 的全摘掉，open 原样留着。seq 不动，id 不重排——回收号会撞车
export function removeDoneRequirements (book) {
  const items = book && Array.isArray(book.items) ? book.items : []
  const kept = items.filter((it) => it.status !== 'done' || it.scope === 'skip')
  const removed = items.filter((it) => it.status === 'done' && it.scope !== 'skip').map((it) => it.id)
  return {
    book: { seq: book && Number.isInteger(book.seq) ? book.seq : 0, items: kept },
    removed,
  }
}

export function openRequirements (book) {
  const items = book && Array.isArray(book.items) ? book.items : []
  return items.filter((it) => isOpenStatus(it.status) && it.scope !== 'skip')
}

// 只有真需求算欠账。方向、说明、约束照样列出来给人看，但不该把交付拦下来——
// 拦的是「用户交代的活还没干」，不是「用户还说过一句话」。
export function openNeeds (book) {
  return openRequirements(book).filter((it) => it.kind !== 'note' && it.kind !== 'direction' && it.kind !== 'constraint')
}

// 非需求那几条：照样记着，只是不挡交付。
export function openNonNeeds (book) {
  return openRequirements(book).filter((it) => it.kind === 'note' || it.kind === 'direction' || it.kind === 'constraint')
}

// 卡在用户身上的活。它们不属于 open（不欠账），但也不是 done：
// 主代理推不动，只能等用户登录、装依赖、把设备接上、拍板。
export function waitingNeeds (book) {
  const items = book && Array.isArray(book.items) ? book.items : []
  return items.filter((it) => it.status === 'waiting' && it.scope !== 'skip'
    && it.kind !== 'note' && it.kind !== 'direction' && it.kind !== 'constraint')
}

// 约束与方向不分来源：用户提的和主代理自己推的，最后都落在同一组里。
// 分开摆没有意义——它们都不是「活」，都只在一个条件下才该消失（过时或写错），
// 而看的人只关心「现在有哪些前提还成立」，不关心这句话当初谁说的。
export function backgroundItems (...books) {
  const out = []
  for (const book of books) {
    if (book == null) continue
    for (const it of openNonNeeds(book)) {
      // 同一个 id 可能两本都有（不会，但账本合并时手滑过），按 id 去重省得渲染两行。
      if (out.some((seen) => seen.id === it.id)) continue
      out.push(it)
    }
  }
  return out
}

export function doneRequirements (book) {
  const items = book && Array.isArray(book.items) ? book.items : []
  return items.filter((it) => it.status === 'done' && it.scope !== 'skip')
}

// 跳过的条数。闸门用它判断「看过、判过」，但注入和面板都不碰它们。
export function skippedRequirements (book) {
  const items = book && Array.isArray(book.items) ? book.items : []
  return items.filter((it) => it.scope === 'skip')
}

// 记账面的那些。面板、注入、工具回执都只认这一份。
export function visibleRequirements (book) {
  const items = book && Array.isArray(book.items) ? book.items : []
  return items.filter((it) => it.scope !== 'skip')
}

export function requirementStats (book) {
  const items = book && Array.isArray(book.items) ? book.items : []
  let open = 0
  let openNeed = 0
  let inProgress = 0
  let waiting = 0
  let skipped = 0
  for (const it of items) {
    if (it.scope === 'skip') {
      skipped += 1
      continue
    }
    // 等人的不欠账，但它确实是「还没结束」，所以单独数一格，别混进 open。
    if (it.status === 'waiting') {
      waiting += 1
      continue
    }
    if (!isOpenStatus(it.status)) continue
    open += 1
    if (it.status === 'in_progress') inProgress += 1
    if (it.kind !== 'note' && it.kind !== 'direction' && it.kind !== 'constraint') openNeed += 1
  }
  // total 是记账面上的条数（不含跳过），skipped 单独一格：
  // 两者相加才是文件里真正有多少条。闸门认的是 recorded——
  // 「看过并判过」也算看过，否则跳过之后闸门会重新立起来，白跳一次。
  // inProgress 是 open 的子集，不是第四种独立的数：加起来不能重复计数。
  // waiting 不进 open（它不欠账），但要单独报出去——面板和注入都得看得见它，
  // 否则一条「等你操作」的活会从清单上凭空消失。
  return {
    total: items.length - skipped,
    open,
    openNeed,
    inProgress,
    waiting,
    done: items.length - skipped - open - waiting,
    skipped,
    recorded: items.length,
  }
}

// 每轮往上下文里注入的那段。三组分开：用户提的要求、主代理自己梳理的、
// 以及约束与方向。前两组是活，第三组不是活——它只是「现在还成立的前提」。
//
// 拆成三组不是为了排版好看。原来两本混在一段里，用户看到八条「待办」，
// 其中一半是「编译要自己调命令行」这种根本做不完的前提，于是他分不清
// 到底还剩几件真活，也分不清哪几条会挡住收尾。
export function requirementBlock (book, notesBook, options) {
  const needs = openNeeds(book)
  const own = notesBook == null ? [] : openNeeds(notesBook)
  // 卡在用户身上的活：不算欠账，但必须显示出来——不显示，模型就不知道
  // 这一轮为什么停在这里，也不知道下一步该催用户做什么。
  const blockedOnUser = waitingNeeds(book)
  const others = backgroundItems(book, notesBook)
  if (needs.length === 0 && own.length === 0 && others.length === 0 && blockedOnUser.length === 0) return ''
  const limit = options && Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 20
  const mark = (it) => (it.status === 'in_progress' ? '[~]' : (it.status === 'waiting' ? '[等]' : '[ ]'))
  const lines = []

  // 标题按「还差几条活」写，不按总条数：写总条数的话，一句约束挂在那儿，
  // 模型就会以为还有活没干，收尾时被顶回来却找不到该做什么。
  const head = needs.length > 0
    ? `## 用户要求清单（还差 ${needs.length} 条没做完）`
    : '## 用户要求清单（没有待办的活）'
  lines.push(head)
  // 等人的单开一行说明。写进标题会把「还差几条」搅浑，藏起来又会让模型
  // 以为自己漏了一条。放在这里：说清它们不挡收尾，但要记得去催。
  if (blockedOnUser.length > 0) {
    lines.push(`有 ${blockedOnUser.length} 条卡在用户身上，不算你的欠账，不挡这一轮结束：`
      + blockedOnUser.slice(0, 5).map((it) => `${it.id} ${it.text}`).join('；')
      + '。等你操作完再接着做。')
  }
  lines.push('这些是用户从头到尾提的全部要求，不是任务板。任务板只记已经派出去的活，这里记的是用户说过的话。')
  // 顺序就是优先级（req-182）：面板上挪上下、这里就是列出的先后。
  // 明写一句，否则模型看到一串并列条目只会挑顺手的做。
  if (needs.length > 1) lines.push('顺序就是优先级：越靠上越先做，用户可以在面板上挪。')
  // 行首标记按状态走：待办是空框，在办的是 [~]。只写文字状态太啰嗦，
  // 而两种都写成 [ ] 的话，模型看不出哪条已经有人认领了，会重复开工。
  for (const it of needs.slice(0, limit)) lines.push(`- ${mark(it)} ${it.id} ${it.text}`)
  if (needs.length > limit) lines.push(`还有 ${needs.length - limit} 条没列出来，用 team_requirement action=list 看全`)
  if (needs.length > 0) {
    // 中间那句是给「在办」用的：长时间只挂 open 会让人看不出到底谁在跟，
    // 而直接标 done 又是撒谎，所以认领后先标 in_progress。
    lines.push(`还剩 ${needs.length} 条没干，抓点紧：接手一条就先标 in_progress（team_requirement action=start id=${needs[0].id}），`
      + '做完再改成 done（action=done），清单全清空之前不许说「都做完了」。')
  }

  // 主代理自己梳理的那份：格式一样、状态一样，但它是判断不是要求。
  // 单开一组是因为混进上面那组之后，下一轮它就成了「用户说过」的前提。
  if (own.length > 0) {
    lines.push('')
    lines.push(`## 主代理总结的清单（${own.length} 条，这些不是用户要求）`)
    lines.push('这是主代理自己梳理出来的：打算怎么做、从环境推出来的判断、还没拿准的方案。')
    for (const it of own.slice(0, limit)) {
      // need 在这组里不能印成「需求」：这一段标题刚说过「这些不是用户要求」，
      // 下一行再来个「需求」，读的人就又当成用户提的了。换成「待办」。
      const label = it.kind === 'need' ? '待办' : (KIND_LABEL[it.kind] ?? '')
      lines.push(`- ${mark(it)} ${it.id} ${label} ${it.text}`.replace(/\s+/g, ' ').replace(' )', ')'))
    }
    if (own.length > limit) lines.push(`还有 ${own.length - limit} 条没列出来，用 team_requirement action=list list="notes" 看全`)
    lines.push('做完的标 done、想错或过时的删掉，都带上 list="notes"'
      + '（team_requirement action=delete list="notes" id=<条目 id>）。别把它当「用户说过」。')
  }

  // 约束与方向不分来源：用户提的和主代理自己推的并在一组，
  // 因为看的人只关心「现在还有哪些前提成立」，不关心这句话当初谁说的。
  // 它们没有「做完」这一档——一句「只能离线」永远不会做完，只有过时或写错。
  if (others.length > 0) {
    lines.push('')
    lines.push(`## 其他说明（${others.length} 条，不分来源）`)
    // 「别忘」这半句是给模型的，不是给人看的备注：这些条目散在清单末尾，
    // 又不像待办那样有勾可选，最容易被当成背景噪音跳过。而它们恰恰是最贵的——
    // 忘了一条约束，前面干的活全部返工（req-181）。
    lines.push('这些不是活，也没有「做完」这一档：不用为它们改代码，也不用等它们结束。')
    lines.push('但它们是真话：动代码、改方案、收尾之前先回头对一遍，忘一条就得返工。')
    // 按身份分组：约束、方向、补充说明各有各的用法，混着排成一长串，
    // 读的人只看到一堵墙。它们又永远不会被删，条数只会越积越多（req-184）。
    for (const group of OTHER_GROUPS) {
      const rows = others.filter((it) => (KIND_LABEL[it.kind] ?? '说明') === group)
      if (rows.length === 0) continue
      lines.push(`${group}（${rows.length} 条）：`)
      for (const it of rows.slice(0, OTHER_GROUP_LIMIT)) {
        const who = it.id.startsWith('note-') || own.includes(it) ? '（主代理记的）' : ''
        lines.push(`- ${it.id} ${it.text}${who}`)
      }
      if (rows.length > OTHER_GROUP_LIMIT) {
        lines.push(`  这组还有 ${rows.length - OTHER_GROUP_LIMIT} 条没列，用 team_requirement action=list 看全`)
      }
    }
    lines.push('只有过时或写错了才删：team_requirement action=delete id=<条目 id>'
      + '（主代理记的那几条再带上 list="notes"）。别为了「清空」把还成立的约束删掉。')
  }
  return lines.join('\n')
}

// sessionId 里带路径分隔符会跑出目录，先洗一遍
export function requirementPath (dir, sessionId) {
  const base = String(dir == null ? '' : dir).replace(/[\\/]+$/, '')
  const name = String(sessionId == null ? '' : sessionId).replace(/[^A-Za-z0-9_-]/g, '_')
  return base + '/' + name + '.json'
}

// 模型自己那份记在同一目录，文件名多个后缀。
// 两份清单格式完全一样、读写的还是这同一套函数——差别只在谁的嘴说出来的。
export function notesPath (dir, sessionId) {
  const base = String(dir == null ? '' : dir).replace(/[\\/]+$/, '')
  const name = String(sessionId == null ? '' : sessionId).replace(/[^A-Za-z0-9_-]/g, '_')
  return base + '/' + name + '.notes.json'
}

// 比「像不像」用的字符二元组集合。中文没空格，按词切不现实，
// 二元组够用了：说同一件事的两句话，重合的组不会少。
function stripPunct (text) {
  return String(text == null ? '' : text).replace(/[\s，。、；：（）()「」"'`~!?？！,.;:-]+/g, '')
}

function bigrams (text) {
  const clean = stripPunct(text)
  const set = new Set()
  for (let i = 0; i < clean.length - 1; i += 1) set.add(clean.slice(i, i + 2))
  if (clean.length === 1) set.add(clean)
  return set
}

// 0 到 1，越大越像。空文本一律 0，别让空串跟谁都能配上。
export function similarity (a, b) {
  const left = bigrams(a)
  const right = bigrams(b)
  if (left.size === 0 || right.size === 0) return 0
  let hit = 0
  for (const gram of left) if (right.has(gram)) hit += 1
  return hit / Math.min(left.size, right.size)
}

// 中文长句里的 ASCII 词和数字是硬锚：cf-design、stm32、req-137 这种东西，
// 换一种说法也还在。两句都是长句时，二元组会被各自的措辞摊薄——同一件事
// 换个问法就能掉到 0.3 以下，光看二元组等于永远合不上。
function anchors (text) {
  const out = new Set()
  for (const hit of String(text == null ? '' : text).matchAll(/[A-Za-z][A-Za-z0-9_.-]{1,}|[0-9]{1,}/g)) {
    out.add(hit[0].toLowerCase())
  }
  return out
}

// 0 到 1，越大越像。按较短那侧算：一条长句里提到锚，另一条只有锚也算数。
export function anchorOverlap (a, b) {
  const left = anchors(a)
  const right = anchors(b)
  if (left.size === 0 || right.size === 0) return 0
  let hit = 0
  for (const token of left) if (right.has(token)) hit += 1
  return hit / Math.min(left.size, right.size)
}

// 「已经有一条差不多的了」。先完全一致，再按相似度过线。
// 阈值写死 0.5：再低会把「改一下颜色」和「改一下字体」判成同一条，
// 再高就抓不住同一件事的两种说法。
export const SIMILAR_THRESHOLD = 0.5

// 共享硬锚时二元组只用来兜底：两条都说 cf-design、都在说过时设计要删，
// 措辞差得远也是一件事。这个下限防的是「都提了 stm32 所以合成一条」——
// 光有锚不算，还得有个话题量。
export const ANCHOR_THRESHOLD = 0.2

// 长句才走锚这条后门。二元组被摊薄是长句特有的毛病：短句「stm32 那边加个串口」
// 和「stm32 时钟配错了」二元组已经算得够准（0.44），再放锚进去反而把两件事焊一起。
export const LONG_ENOUGH = 24

function bothLong (a, b) {
  return stripPunct(a).length >= LONG_ENOUGH && stripPunct(b).length >= LONG_ENOUGH
}

export function findSimilar (book, text, options) {
  const clean = String(text == null ? '' : text).trim()
  if (clean === '') return null
  const items = book && Array.isArray(book.items) ? book.items : []
  const includeDone = options && options.includeDone === true
  let best = null
  for (const it of items) {
    if (it.scope === 'skip') continue
    if (!includeDone && !isOpenStatus(it.status)) continue
    const score = it.text === clean ? 1 : similarity(it.text, clean)
    const shared = score >= ANCHOR_THRESHOLD && anchorOverlap(it.text, clean) >= 1 && bothLong(it.text, clean)
    if (score < SIMILAR_THRESHOLD && !shared) continue
    if (best === null || score > best.score) best = { item: it, score }
  }
  return best
}

// 补细节：在原来的条目后面接一段，不新开一条。
// 用「；」接，因为原句多半是完整句子，再加个句号读起来像两条。
export function appendToRequirement (book, id, more) {
  const add = String(more == null ? '' : more).trim()
  if (add === '') return { error: 'text-required' }
  const items = book && Array.isArray(book.items) ? book.items : []
  const at = items.findIndex((it) => it.id === id)
  if (at < 0) return { error: 'not-found' }
  const old = items[at]
  // 已经包含就不重复接，同一个细节补两遍是噪音
  if (old.text.includes(add)) return { book, item: old, unchanged: true }
  const next = items.slice()
  next[at] = { ...old, text: `${old.text}；${add}` }
  return { book: { seq: book.seq, items: next }, item: next[at] }
}
