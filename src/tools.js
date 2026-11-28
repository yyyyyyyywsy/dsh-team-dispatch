/**
 * The two tools this plugin adds: the serial escape valve and the roster.
 *
 * Both are plain objects in the shape `tools.register` accepts — the same shape
 * dsh-fast-mode's `shell_parallel` uses, so no `@deepseek-ai/dsh-tools` import is
 * needed and the plugin keeps zero dependencies.
 *
 * @module dsh-team-dispatch/tools
 */

import { CODE, SERIAL_REASONS, SERIAL_REASON_CODES } from './protocol.js'
import { decideSerialAck } from './guard.js'
import { noteRosterMatch, taskStats } from './state.js'

const SERIAL_ACK = 'team_serial_ack'
const ROSTER = 'team_roster'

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
 * @returns {object[]} registry-ready tool definitions.
 */
export function buildTools ({ roster, store, ledger, cfgFor, sessionKey }) {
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
      'append: record one agent right after you dispatch it (name | scope | what it did | artifact | time).',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'append', 'match'],
          description: 'What to do with the roster.',
        },
        query: {
          type: 'string',
          description: 'For match: the task description or its key words.',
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
        }, cfg)
        return result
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
      return roster.list()
    },
  }

  return [serialAck, rosterTool]
}

export const TOOL_NAMES = Object.freeze({ SERIAL_ACK, ROSTER })
