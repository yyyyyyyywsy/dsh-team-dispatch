/**
 * The tools this plugin adds: the serial escape valve, the roster, and the
 * requirement list the user asked for.
 *
 * Both are plain objects in the shape `tools.register` accepts — the same shape
 * dsh-fast-mode's `shell_parallel` uses, so no `@deepseek-ai/dsh-tools` import is
 * needed and the plugin keeps zero dependencies.
 *
 * @module dsh-team-dispatch/tools
 */

import { CODE, SERIAL_REASONS, SERIAL_REASON_CODES } from './protocol.js'
import { decideSerialAck } from './guard.js'
import { clearDirectionPending, noteRosterMatch, noteReuseSkip, sessionKey as resolveSessionKey, taskStats, wokeThisTurn } from './state.js'
import { addRequirement, appendToRequirement, deleteRequirement, findSimilar, parseBook, parseEntryLine, requirementStats, REQ_KINDS, REQ_SCOPES, setRequirementStatus, syncRequirements, visibleRequirements } from './requirements.js'

const SERIAL_ACK = 'team_serial_ack'
const ROSTER = 'team_roster'
const REQUIREMENT = 'team_requirement'

const jsonOutput = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

/**
 * Build both tool definitions.
 *
 * @param {object} options
 * @param {object} options.roster - the roster service.
 * @param {object} options.store - the session store.
 * @param {Function} options.ledger - ledger writer.
 * @param {Function} options.cfgFor - (sessionId) => resolved config.
 * @param {Function} options.sessionKey - (agent) => session key.
 * @param {object} [options.requirements] - 用户要求清单服务，{ read, write }，由调用方注入。
 * @param {object} [options.notes] - 模型自己梳理的清单服务，同一套 { read, write }，另一份文件。
 * @returns {object[]} registry-ready tool definitions.
 */
export function buildTools ({ roster, store, ledger, cfgFor, sessionKey = resolveSessionKey, requirements, notes }) {
  const serialAck = {
    name: SERIAL_ACK,
    description: [
      'Declare that this batch of work must run serially, so the dispatch gate lets subagent calls through.',
      'Only three reasons are legitimate: real_dependency (B needs A\'s output), same_files (two workers would write the same file),',
      'shared_state (one port, one login, one artifact being written). If you cannot name one of these, the work should be split and dispatched instead.',
      'A `turn` declaration expires when the user speaks again; a `session` one holds for the rest of the session.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        reason: {
          type: 'string',
          enum: SERIAL_REASON_CODES,
          description: Object.entries(SERIAL_REASONS).map(([key, text]) => `${key}: ${text}`).join('; '),
        },
        detail: {
          type: 'string',
          description: 'Concretely why this batch cannot be split: which dependency, which file, which shared state.',
        },
        scope: {
          type: 'string',
          enum: ['turn', 'session'],
          description: 'How long the declaration holds. Defaults to turn.',
        },
      },
      required: ['reason'],
    },
    output: jsonOutput,
    isConcurrencySafe: () => true,
    async execute (args, exec) {
      const key = sessionKey(exec && exec.agent)
      const cfg = cfgFor(key)
      const snap = store.snapshotFor(key)
      const decision = decideSerialAck({ args })
      if (decision.kind === 'deny') {
        return { ok: false, code: CODE.DISPATCH_REQUIRED, reason: decision.reason }
      }
      snap.soloAck = decision.ack
      ledger({
        session: key,
        turn: snap.turn,
        event: 'serial_ack',
        tool: SERIAL_ACK,
        taskBoard: taskStats(snap).created,
        reason: `${decision.ack.reason}: ${decision.ack.detail}`,
      }, cfg)
      return {
        ok: true,
        reason: decision.ack.reason,
        scope: decision.ack.scope,
        detail: decision.ack.detail,
        hint: decision.ack.scope === 'turn'
          ? '本轮已声明串行；用户再说下一句时失效。'
          : '本会话已声明串行；做完重启一轮前不必重复声明。',
      }
    },
  }

  const rosterTool = {
    name: ROSTER,
    description: [
      'Read or update the cross-session agent roster — the only way to find an agent handed a job in an earlier conversation,',
      'because list_agents sees only the current session tree.',
      'list: every recorded agent. match: the records whose responsibility scope overlaps the given query, best first —',
      'an overlapping record MUST be reused with send_message instead of spawning a new agent.',
      'skip: give up reuse for this turn and record why — the only way past the reuse gate when a candidate overlaps.',
      'append: record one agent right after you dispatch it (name | scope | what it did | artifact | time).',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'append', 'match', 'skip', 'merge'],
          description: 'What to do with the roster. skip records why you are not reusing an overlapping agent; it is what lets a new spawn through.',
        },
        into: {
          type: 'string',
          description: 'For merge: the agent that keeps the direction. It must have been sent the handover this turn.',
        },
        query: {
          type: 'string',
          description: 'For match: the task description or its key words. For skip: why the candidates do not fit. For merge: the merged direction and what was handed over.',
        },
        limit: {
          type: 'number',
          description: 'For match: how many candidates to return (default 5).',
        },
        name: {
          type: 'string',
          description: 'For append: the agent name, a plain serial such as t1 — never a verdict like build-auditor.',
        },
        scope: {
          type: 'string',
          description: 'For append: which area it owns — modules, protocol stacks, files, root-cause classes.',
        },
        done: {
          type: 'string',
          description: 'For append: what it did this time.',
        },
        artifact: {
          type: 'string',
          description: 'For append: where its output is.',
        },
        used: {
          type: 'string',
          description: 'For append: when it was last used. Defaults to now.',
        },
      },
      required: ['action'],
    },
    output: jsonOutput,
    isConcurrencySafe: () => true,
    async execute (args, exec) {
      const key = sessionKey(exec && exec.agent)
      const cfg = cfgFor(key)
      const action = args && typeof args.action === 'string' ? args.action : 'list'
      if (action === 'append') {
        const result = roster.append({
          name: args.name,
          scope: args.scope,
          done: args.done,
          artifact: args.artifact,
          used: args.used,
        })
        ledger({
          session: key,
          turn: store.snapshotFor(key).turn,
          event: 'roster_append',
          tool: ROSTER,
          taskBoard: taskStats(store.snapshotFor(key)).created,
          reason: typeof args.name === 'string' ? args.name : '',
          // 方向写进台账：花名册是跨会话共用的一个文件，同名（t1）在不同
          // 对话里各是一件事，只有带会话的台账能分清这条方向是谁的（req-22）。
          owner: typeof args.name === 'string' ? args.name.trim() : '',
          scope: typeof args.scope === 'string' ? args.scope.trim() : '',
        }, cfg)
        clearDirectionPending(store.snapshotFor(key), args.name)
        return result
      }
      if (action === 'merge') {
        const into = typeof args.into === 'string' ? args.into.trim() : ''
        const from = typeof args.name === 'string' ? args.name.trim() : ''
        if (into === '' || from === '') {
          return {
            ok: false,
            error: 'need-names',
            reason: 'team_roster action=merge 要带 name（被合并掉的代理）和 into（留下的那个）。',
          }
        }
        // 转接必须先真的发生过。插件读不到消息正文，但能核对「这一轮有没有跟留下
        // 的那个说过话」——没说过就合并，等于把被合并方的活和进度凭空丢掉。
        if (!wokeThisTurn(store.snapshotFor(key)).includes(into)) {
          return {
            ok: false,
            error: 'need-handover',
            reason: [
              `合并会让 ${from} 干的活和进度凭空消失，这个插件不替你许愿。`,
              `下一步：先用 send_message 把 ${from} 干过什么、进度、近况、结果发给 ${into}，`,
              '发成功了再回来调 team_roster action=merge，带上合并后的方向和这次转接的摘要。',
            ].join(''),
          }
        }
        const merged = roster.merge({
          from,
          into,
          scope: typeof args.scope === 'string' ? args.scope : '',
          note: typeof args.query === 'string' ? args.query : '',
        })
        if (merged.ok !== true) {
          const why = {
            'self-merge': '不能把方向并给自己，换一个留下的代理。',
            'no-survivor': `花名册里查不到 ${into}，先 append 登记它。`,
            'no-source': `花名册里查不到 ${from}，先 append 登记它。`,
            'need-scope': '要带 scope 写合并后的方向，否则台账上两个方向还是一团。',
            'need-note': '要在 query 里写这次转接交代了什么，下一轮照着接。',
          }[merged.error] ?? '合并没成，先 list 看一眼花名册现状。'
          return { ok: false, error: merged.error, reason: why }
        }
        ledger({
          session: key,
          turn: store.snapshotFor(key).turn,
          event: 'roster_merge',
          tool: ROSTER,
          taskBoard: taskStats(store.snapshotFor(key)).created,
          reason: `${from}->${into}`,
          owner: into,
          scope: typeof args.scope === 'string' ? args.scope.trim() : '',
        }, cfg)
        return {
          ok: true,
          merged: { from, into },
          rows: merged.rows,
          hint: `${from} 空出来了。下一步用 team_roster action=append 给它记一个新方向，再派它去做——空着的名额不写方向，面板和注入都看不见它。`,
        }
      }
      if (action === 'match') {
        const result = roster.match(args.query, args.limit)
        // 闸门靠这个戳放行：本 turn 咨询过花名册，spawn 才不被 REUSE_REQUIRED 拒。
        // 只写名字不写查询词——放行判据是「看过」，不是「查得准」。
        noteRosterMatch(store.snapshotFor(key), result.records.map((record) => record.name))
        ledger({
          session: key,
          turn: store.snapshotFor(key).turn,
          event: 'roster_hit',
          tool: ROSTER,
          taskBoard: taskStats(store.snapshotFor(key)).created,
          reason: `query=${typeof args.query === 'string' ? args.query.slice(0, 120) : ''} hits=${result.count}`,
        }, cfg)
        return result
      }
      if (action === 'skip') {
        // 复用闸门唯一的正当出口：把「为什么这些候选都不合适」写成一条记录。
        // 只写进回复不算——插件读不到回复正文，那样等于没有出口或者没有闸门。
        const why = typeof args.query === 'string' ? args.query.trim() : ''
        if (why === '') {
          return {
            ok: false,
            error: 'empty-reason',
            reason: 'team_roster action=skip 要带 query 写清为什么这些候选都不合适；空理由不算放弃。',
          }
        }
        noteReuseSkip(store.snapshotFor(key))
        ledger({
          session: key,
          turn: store.snapshotFor(key).turn,
          event: 'roster_skip',
          tool: ROSTER,
          taskBoard: taskStats(store.snapshotFor(key)).created,
          reason: why.slice(0, 200),
        }, cfg)
        return { ok: true, skipped: true, reason: why, hint: '本 turn 记过了，再派一次就放行。' }
      }
      return roster.list()
    },
  }

  const requirementTool = {
    name: REQUIREMENT,
    description: [
      'Record what the user asked for across this conversation. This list is separate from the task board:',
      'the board holds work already dispatched, this holds what the user said, so a request made an hour ago',
      'is still visible. Open items get injected into the protocol every turn.',
      'add: append one requirement. sync: replace the whole list (a leading "[x] " marks an item done, "[~] " marks it in progress).',
      'list: read it back. done / start / reopen / delete: change one item by id. start marks it in progress so a claimed item',
      'does not look untouched — and still is not claimed finished.',
      'kind sorts the list: need (default) is work that must be done; direction / note / constraint are things the user said',
      'that are not work — they are kept and shown, but they never block delivery. Only open needs count as owed work.',
      'A constraint or a direction has no finished state: it holds until it is obsolete or wrong, and then you delete it.',
      'skip: when a message really does not belong in the list, pass items with a leading "[skip] " (sync) or scope="skip" (add).',
      'A skipped row is counted as reviewed but never injected and never shown in the panel; it only unlocks the gate.',
      'Two lists, same shape: list="user" (default) holds what the user said; list="notes" holds what you worked out yourself',
      '(a plan, a direction you inferred, a constraint from the environment). Never put your own plan on the user list —',
      'that turns your decision into a requirement nobody made. A note that only restates a user row is a duplicate: drop it.',
      'Adding something close to an existing row merges it into that row instead of opening a second one.',
      'What goes where — get this wrong and the wrong list is what gets read every turn:',
      'THE USER LIST (default) holds what the user actually asked for, in their words. If you can point at the sentence',
      'they said and read it back, it goes here. Your own plan, your inferred steps, your todo about "adding an icon" —',
      'those are never a user requirement. Putting one there makes a decision of yours look like an instruction nobody gave.',
      'THE NOTES LIST ("notes") holds what you worked out yourself: the plan, the direction you inferred, a constraint you',
      'found in the environment. Kind note / direction / constraint all live here.',
      'kind is a separate question from which list: need = work someone must do (only needs count as owed work);',
      'constraint / direction / note = a fact that is not work, kept because forgetting it causes rework. A user sentence',
      'can absolutely be a constraint ("只能离线跑") — it stays on the user list with kind constraint. Being said by the user',
      'decides the LIST; being work or not decides the KIND. Do not demote a user requirement to "notes" just because',
      'you also wrote a plan for it.',
      'A misfiled row is fixed by adding the same text again with the right kind: it reclassifies in place instead of',
      'opening a second row.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'sync', 'list', 'done', 'start', 'wait', 'reopen', 'delete'],
          description: 'What to do with the requirement list. start marks one item in_progress before you work on it; wait marks it as blocked on the user (he must log in, install something, plug in the device, or decide) — a waiting item is shown but does not hold the turn open; done marks it finished. None of these apply to a constraint or a direction: they are never finished, only obsolete — delete those instead.',
        },
        text: {
          type: 'string',
          description: 'For add: the requirement, in the words the user used.',
        },
        kind: {
          type: 'string',
          enum: REQ_KINDS,
          description: 'need = work someone must do (only needs count as owed work). direction / note / constraint = a fact that is not work; recorded and shown, never blocks delivery. Kind is not the same question as which list: a user sentence can be a constraint. Saying it again with a different kind reclassifies the row in place.',
        },
        items: {
          type: 'array',
          items: { type: 'string' },
          description: 'For sync: one requirement per line. A leading "[x] " marks it done, "[~] " marks it in progress. A leading "[约束]" / "[方向]" / "[说明]" / "[需求]" (or the English words) sets the kind. Both can be combined in any order. A leading "[跳过]" / "[skip] " means the message was reviewed and deliberately not recorded: it unlocks the requirement gate without adding a visible row.',
        },
        scope: {
          type: 'string',
          enum: REQ_SCOPES,
          description: 'For add: clean (default) records a visible row. skip records only that the message was reviewed and deliberately left out — it unlocks the requirement gate and stays out of the injected list and the panel.',
        },
        list: {
          type: 'string',
          enum: ['user', 'notes'],
          description: 'Which list this call reads or writes. user (default) is what the user said, in their own words. notes is what you worked out yourself — a plan, a direction, a constraint you inferred. Keep the two apart: a note is never evidence that the user asked for something, and a note that restates a user requirement is a duplicate, not a record.',
        },
        id: {
          type: 'string',
          description: 'For done / start / reopen / delete: the item id, such as req-3.',
        },
      },
      required: ['action'],
    },
    output: jsonOutput,
    isConcurrencySafe: () => true,
    async execute (args, exec) {
      const key = sessionKey(exec && exec.agent)
      if (requirements == null) {
        return { ok: false, error: 'unavailable', reason: '需求清单服务没注入，这一项没开。' }
      }
      const action = args && typeof args.action === 'string' ? args.action : 'list'
      // 往哪本账上写：默认是用户说的那份，scope='notes' 是模型自己梳理的那份。
      // 两本账格式、状态、工具全一样，差别只在「谁说的」，所以不另开工具。
      const onNotes = args && args.list === 'notes'
      const target = onNotes ? notes : requirements
      if (target == null) {
        return { ok: false, error: 'unavailable', reason: '这份清单的服务没注入，这一项没开。' }
      }
      const book = parseBook(await target.read(key))
      // 每次改完都写回，再按新书算统计——统计在工具层算，调用方不用自己数。
      const reply = async (next, extra) => {
        await target.write(key, next)
        return { ok: true, ...extra, stats: requirementStats(next), items: visibleRequirements(next) }
      }
      const missing = (id) => ({ ok: false, error: 'not-found', reason: `清单里没有 ${id} 这一条。` })

      if (action === 'add') {
        // scope=skip 走跳过：只留「判过」的痕迹，不记账面条目。
        if (args.scope === 'skip') {
          const result = syncRequirements(book, [{ text: typeof args.text === 'string' ? args.text : '', scope: 'skip' }])
          if (result.book.items.length === book.items.length) {
            return { ok: false, error: 'text-required', reason: '跳过也要写清楚跳的是什么，空文本没法记。' }
          }
          return reply(result.book, { skipped: true })
        }
        const text = typeof args.text === 'string' ? args.text : ''
        // 差不多的一条已经在册上，就补在原条目后面，不新开一条。
        // 用户提过的地方补细节最常见：另起一条会让同件事在清单上裂成两半。
        const similar = findSimilar(book, text)
        if (similar !== null && similar.item.text !== text.trim()) {
          const merged = appendToRequirement(book, similar.item.id, text)
          if (!merged.error) {
            return reply(merged.book, { item: merged.item, mergedInto: similar.item.id })
          }
        }
        const result = addRequirement(book, text, onNotes ? 'agent' : 'user', args.kind, onNotes ? 'note' : undefined)
        if (result.error) return { ok: false, error: result.error, reason: '需求文本是空的，没什么可记。' }
        // 同文本还 open 的时候 addRequirement 把原来那条原样还回来，不会重复加
        return reply(result.book, { item: result.item })
      }

      if (action === 'sync') {
        const list = (Array.isArray(args.items) ? args.items : []).map((line) => {
          const entry = parseEntryLine(typeof line === 'string' ? line : String(line ?? ''))
          return { text: entry.text, status: entry.status, kind: entry.kind, scope: entry.scope }
        })
        const result = syncRequirements(book, list)
        return reply(result.book ?? result, {})
      }

      if (action === 'done' || action === 'start' || action === 'wait' || action === 'reopen') {
        // 约束和方向没有「做完」这一档（req-149）。一句「只能离线」不会因为
        // 代码写完了就不成立，标成 done 只会让下一轮真需要它的时候找不到。
        // 它们的出口只有 delete：「过时了 / 当初就写错了」。
        const targetItem = (book.items || []).find((it) => it.id === args.id)
        if (targetItem != null && action !== 'reopen'
          && (targetItem.kind === 'constraint' || targetItem.kind === 'direction')) {
          const label = targetItem.kind === 'constraint' ? '约束' : '方向'
          return {
            ok: false,
            error: 'not-a-task',
            reason: `${args.id} 是${label}，不是活：它没有「做完」这一档。成立就留着，过时或写错了才用 action=delete 删掉。`,
          }
        }
        // start 是「接了，还没交」。三态的意义就在于别把在办的说成做完，
        // 也别让一条活挂在那儿谁都看不出有没有人跟。
        // wait 是「卡在用户身上」：他得登录、装依赖、把设备接上、或者拍板。
        // 这一档不算欠账，所以收尾门不再拦它——再拦也只是让模型空转，
        // 它手里没有用户的答案，变不出答案来。
        const next = action === 'done'
          ? 'done'
          : (action === 'start' ? 'in_progress' : (action === 'wait' ? 'waiting' : 'open'))
        const result = setRequirementStatus(book, args.id, next)
        if (result.error) return missing(args.id)
        return reply(result.book, {})
      }

      if (action === 'delete') {
        const result = deleteRequirement(book, args.id)
        if (result.error) return missing(args.id)
        return reply(result.book, {})
      }

      return { ok: true, notes: onNotes, stats: requirementStats(book), items: visibleRequirements(book) }
    },
  }

  return [serialAck, rosterTool, requirementTool]
}

export const TOOL_NAMES = Object.freeze({ SERIAL_ACK, ROSTER, REQUIREMENT })
