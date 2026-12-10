/**
 * The roster: the one cross-session record of who did what.
 *
 * `list_agents` only sees the current session tree, and DSH does not persist
 * agent instances, so an agent handed a job last week cannot be found through
 * the host. This file is the only place that survives. It is a plain Markdown
 * table, one record per line, fields separated by ` | `, so it stays readable
 * and editable by hand.
 *
 * @module dsh-team-dispatch/roster
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const HEADER = '代理名 | 职责范围 | 干过什么 | 产物路径 | 最后使用时间'

/** Fields of one roster row, in file order. */
const FIELDS = ['name', 'scope', 'done', 'artifact', 'used']

/** A backup name that sorts lexically by time. */
function stamp () {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * Split one table row into its five columns.
 *
 * Hand-edited rows drift: a second artifact path appended as an extra column, a
 * field-legend line that looks like a row, a stray pipe inside a cell. Dropping
 * such a row would silently lose a real agent from the one file that exists to
 * find them, so the split is lenient in a fixed way: the first three cells are
 * name/scope/done, the last is the timestamp, and everything between is joined
 * back into the artifact column.
 *
 * @param {string} line - one line of the file.
 * @returns {object|null} a record, or null when the line is not a row.
 */
export function parseRow (line) {
  if (typeof line !== 'string') return null
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('-')) return null
  if (trimmed.startsWith(HEADER)) return null
  // The file's own legend lines use the same ` | ` layout as a record, so they
  // must be excluded by their lead-in, not by the column count.
  if (/^(字段|格式|用途|说明)[:：]/.test(trimmed)) return null
  const cells = trimmed.split('|').map((cell) => cell.trim())
  if (cells.length < 5) return null
  if (cells[0] === '' || cells[0] === '代理名') return null
  const middle = cells.slice(3, -1).filter((cell) => cell !== '').join(' ')
  return {
    name: cells[0],
    scope: cells[1],
    done: cells[2],
    artifact: middle,
    used: cells[cells.length - 1],
  }
}

/**
 * Read the roster.
 *
 * A missing file is not an error: the roster does not exist until the first
 * `append`, and a session that has never dispatched anybody has nothing to read.
 *
 * @param {string} path - absolute roster path.
 * @returns {{exists: boolean, path: string, records: object[], text: string}}
 */
export function readRoster (path) {
  try {
    if (!existsSync(path)) return { exists: false, path, records: [], text: '' }
    const text = readFileSync(path, 'utf8')
    const records = text.split(/\r?\n/).map(parseRow).filter(Boolean)
    return { exists: true, path, records, text }
  } catch {
    // A roster that cannot be read is an empty roster, never a thrown hook.
    return { exists: false, path, records: [], text: '' }
  }
}

/**
 * The roster as the panel wants it: one row per agent, with what it did last
 * spelled out as `doing`.
 *
 * The spawn-time `label` never changes, so a reused agent keeps showing its
 * first job. The last column of this file is the only thing that moves.
 *
 * @param {string} path - absolute roster path.
 * @returns {object[]}
 */
export function rosterRows (path) {
  return readRoster(path).records.map((record) => ({
    name: record.name,
    scope: record.scope,
    doing: record.done,
    artifact: record.artifact,
    used: record.used,
    usedMs: usedMsOf(record.used),
  }))
}

/**
 * The `used` column as epoch ms, or undefined when it cannot be read.
 *
 * Rows get written as "2026-11-27 19:20" and, from a hurried run, as
 * "2026-11-27 本轮". The clock time is the only part that lets the table tell
 * one agent's history from another's; a row without it cannot be placed in
 * time, so it returns undefined and the caller drops it instead of guessing.
 *
 * @param {string} used - the last column of a roster row.
 * @returns {number|undefined}
 */
export function usedMsOf (used) {
  if (typeof used !== 'string') return undefined
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(used.trim())
  if (match === null) return undefined
  const [, year, month, day, hour, minute] = match
  const ms = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:00`)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * Match a task description against the scope column.
 *
 * Whole-string equality would never hit; every character of the query is not
 * useful either. Chinese has no spaces, so the split is on punctuation and on
 * ASCII word boundaries, and any token of two or more characters counts as a
 * hit. A record's score is how many distinct tokens it matched.
 *
 * @param {object[]} records - roster records.
 * @param {string} query - the task description or keywords.
 * @param {number} [limit] - how many records to return.
 * @returns {object[]} the best matches, best first.
 */
export function matchRoster (records, query, limit = 5) {
  const text = typeof query === 'string' ? query : ''
  const tokens = new Set()
  const chunks = text
    .split(/[\s,，、;；:：()（）[\]【】/\\|"'`~!！?？。.]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2)
  for (const chunk of chunks) {
    tokens.add(chunk)
    // Chinese has no spaces, so a whole clause arrives as one token and would
    // only match verbatim. Sliding windows of two and three characters make an
    // overlapping phrase ("串口屏协议" vs "串口屏") hit without tokenizing CJK.
    if (/[\u4e00-\u9fff]/.test(chunk)) {
      for (const size of [2, 3]) {
        for (let i = 0; i + size <= chunk.length; i += 1) {
          tokens.add(chunk.slice(i, i + size))
        }
      }
    }
  }
  if (tokens.size === 0) return []
  const scored = []
  for (const record of records) {
    const scope = `${record.scope} ${record.done}`
    let score = 0
    for (const token of tokens) {
      if (scope.includes(token)) score += 1
    }
    if (score > 0) scored.push({ ...record, score })
  }
  scored.sort((a, b) => b.score - a.score)
  // One two-character overlap is noise ("文件" hits half the roster); with a
  // long query, require two distinct hits before calling it a reuse candidate.
  const floor = tokens.size >= 4 ? 2 : 1
  return scored.filter((entry) => entry.score >= floor).slice(0, Math.max(1, limit))
}

/**
 * Append one record, backing the file up first.
 *
 * The backup goes to the directory the caller configured, not beside the
 * roster: the roster lives in the DSH home, and keeping its history next to the
 * project's other backups is what the user asked for.
 *
 * @param {object} input
 * @param {string} input.path - roster path.
 * @param {string} input.backupDir - where the pre-write copy goes.
 * @param {object} input.record - { name, scope, done, artifact, used }.
 * @returns {{path: string, backup: string|null, line: string, created: boolean}}
 */
export function appendRoster ({ path, backupDir, record }) {
  const normalized = {}
  for (const field of FIELDS) {
    const value = record && typeof record[field] === 'string' ? record[field].trim() : ''
    // A pipe inside a cell would split the row on the next read.
    normalized[field] = value.replace(/\|/g, '/')
  }
  if (normalized.used === '') normalized.used = new Date().toISOString().slice(0, 16).replace('T', ' ')
  const line = FIELDS.map((field) => normalized[field]).join(' | ')

  const exists = existsSync(path)
  let backup = null
  if (exists && typeof backupDir === 'string' && backupDir !== '') {
    try {
      mkdirSync(backupDir, { recursive: true })
      backup = join(backupDir, `agent-roster.md.bak.${stamp()}`)
      copyFileSync(path, backup)
    } catch {
      // A backup that cannot be written must not stop the append: the record
      // is more valuable than its history.
      backup = null
    }
  }

  try {
    mkdirSync(dirname(path), { recursive: true })
  } catch {
    // Already there, or the write below will report the real problem.
  }

  if (!exists) {
    writeFileSync(path, [
      '# 代理花名册（跨会话复用）',
      '',
      '用途：`list_agents` 只列当前会话树里的代理，新对话看不到上一个对话的队友。这个文件是唯一能跨会话找回它们的地方。',
      '',
      `格式：一行一条，字段用 \` | \` 分隔。字段：${HEADER}`,
      '',
      '## 登记表',
      '',
      `${line}\n`,
    ].join('\n'))
    return { path, backup, line, created: true }
  }

  const text = readFileSync(path, 'utf8')
  const needsNewline = text !== '' && !text.endsWith('\n')
  writeFileSync(path, `${text}${needsNewline ? '\n' : ''}${line}\n`)
  return { path, backup, line, created: false }
}

/**
 * 合并两个方向。
 *
 * 后期方向变多元时，相近的两个该收成一个：留下的那个接手被合并方干过什么、
 * 进度、近况、结果，空出来的那个去做新方向。台账要跟着动——不然面板上还挂着
 * 两个方向，主代理下一轮又照着旧台账派活。
 *
 * 写两行而不是改一行：花名册是 append-only 的流水，改历史行会在下一次读取时
 * 被手改格式、多一列、漏一列这些情况咬到。同样一个名字多行，读取侧按最后一行
 * 算最新状态（`rosterRows` 与面板都是这么解释的）。
 *
 * @param {object} input
 * @param {string} input.path - absolute roster path.
 * @param {string} input.backupDir - where to copy the file before writing.
 * @param {string} input.from - 被合并掉的代理。
 * @param {string} input.into - 留下的代理。
 * @param {string} input.scope - 合并后的方向描述。
 * @param {string} input.note - 这次转接交代了什么。
 * @param {string} [input.used] - timestamp override.
 * @returns {{ok: boolean, error?: string, rows?: object[]}}
 */
export function mergeRoster ({ path, backupDir, from, into, scope, note, used }) {
  const source = typeof from === 'string' ? from.trim() : ''
  const target = typeof into === 'string' ? into.trim() : ''
  if (source === '' || target === '') return { ok: false, error: 'need-names' }
  if (source === target) return { ok: false, error: 'self-merge' }
  const records = readRoster(path).records
  if (!records.some((record) => record.name === target)) return { ok: false, error: 'no-survivor' }
  if (!records.some((record) => record.name === source)) return { ok: false, error: 'no-source' }
  const mergedScope = typeof scope === 'string' && scope.trim() !== '' ? scope.trim() : ''
  const handover = typeof note === 'string' && note.trim() !== '' ? note.trim() : ''
  if (mergedScope === '') return { ok: false, error: 'need-scope' }
  if (handover === '') return { ok: false, error: 'need-note' }

  const survivor = appendRoster({
    path,
    backupDir,
    record: {
      name: target,
      scope: mergedScope,
      done: `并入 ${source}：${handover}`,
      artifact: '',
      used,
    },
  })
  const retired = appendRoster({
    path,
    backupDir,
    record: {
      name: source,
      scope: `已并入 ${target}`,
      done: `转交给 ${target}：${handover}`,
      artifact: '',
      used,
    },
  })
  return { ok: true, rows: [survivor, retired] }
}

/**
 * The roster service used by the tool and by the protocol text.
 *
 * @param {{path: () => string, backupDir: () => string}} paths - resolved config accessors.
 */
export function createRoster (paths) {
  return {
    list () {
      const result = readRoster(paths.path())
      return {
        exists: result.exists,
        path: result.path,
        count: result.records.length,
        records: result.records,
        hint: result.exists
          ? '按「职责范围」列做相近匹配：重叠的必须用 send_message 唤醒老代理。'
          : '表还没建，append 会自动建。',
      }
    },
    append (record) {
      const result = appendRoster({ path: paths.path(), backupDir: paths.backupDir(), record })
      return {
        ok: true,
        path: result.path,
        created: result.created,
        backup: result.backup,
        line: result.line,
        hint: '已登记。下次新会话开工先 list 或 match，别当第一次。',
      }
    },
    merge (payload) {
      return mergeRoster({
        path: paths.path(),
        backupDir: paths.backupDir(),
        from: payload && payload.from,
        into: payload && payload.into,
        scope: payload && payload.scope,
        note: payload && payload.note,
      })
    },
    match (query, limit) {
      const result = readRoster(paths.path())
      const hits = matchRoster(result.records, query, limit)
      return {
        exists: result.exists,
        path: result.path,
        count: hits.length,
        records: hits,
        hint: hits.length > 0
          ? '职责重叠的必须复用：send_message 唤醒，并在消息里补「上次之后发生了什么」。'
          : '没有职责重叠的老代理，可以新建，新建后立刻 append 登记。',
      }
    },
  }
}
