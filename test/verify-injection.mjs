/**
 * 端到端验证协议段注入链路。
 *
 * 走的是真 apply + 真 section text 回调，只把 ctx 换成假的。四条断言分别对应
 * 「父会话开着子代理能拿到」「父会话关着子代理拿不到」「改配置下一轮就生效」
 * 「meaningfulSubject 开关能翻文案」。
 *
 *   node 工具/verify-injection.mjs
 */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, '..')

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

console.log(`\n${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
