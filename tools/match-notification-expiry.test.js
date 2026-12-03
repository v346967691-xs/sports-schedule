/**
 * 赛果通知的时效守卫（2026-12-03）。
 *
 * 事故背景：`result` 类通知原先永不过期，队列积压的行一旦被 claim 就照发，
 * 曾给 1 位用户补发 18 天前的赛果。这里把「什么算太旧」钉死，防止有人把
 * `result` 分支改回 `return false`。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { expired } = require('./match-notification-push')

const HOUR = 3600 * 1000
const now = Date.parse('2026-12-03T12:00:00Z')
const finished = (startIso) => ({ comp: 'nba', status: 'finished', start: startIso })

test('刚打完的赛果照常发送', () => {
  assert.equal(expired(finished(new Date(now - 20 * 60000).toISOString()), 'result', now), false)
})

test('跨夜延迟仍在窗口内（开赛 7 小时后）照发', () => {
  assert.equal(expired(finished(new Date(now - 7 * HOUR).toISOString()), 'result', now), false)
})

test('积压超过 8 小时的赛果判过期，不再补发', () => {
  assert.equal(expired(finished(new Date(now - 9 * HOUR).toISOString()), 'result', now), true)
})

test('18 天前的老赛果必须被挡住（历史事故场景）', () => {
  assert.equal(expired(finished(new Date(now - 18 * 24 * HOUR).toISOString()), 'result', now), true)
})

test('边界：正好 8 小时不过期，超过 1 秒即过期', () => {
  assert.equal(expired(finished(new Date(now - 8 * HOUR).toISOString()), 'result', now), false)
  assert.equal(expired(finished(new Date(now - 8 * HOUR - 1000).toISOString()), 'result', now), true)
})

test('开赛时间不可解析的赛果不发（不知道是哪场，宁可漏）', () => {
  assert.equal(expired({ comp: 'nba', status: 'finished', start: 'not-a-date' }, 'result', now), true)
  assert.equal(expired({ comp: 'nba', status: 'finished' }, 'result', now), true)
})

test('缺 comp 的脏数据一律过期', () => {
  assert.equal(expired({ status: 'finished', start: new Date(now).toISOString() }, 'result', now), true)
  assert.equal(expired(null, 'result', now), true)
})

test('赛前提醒的既有口径不受影响（pre60 / 已退役的 pre15）', () => {
  const soon = { comp: 'nba', status: 'upcoming', start: new Date(now + 40 * 60000).toISOString() }
  assert.equal(expired(soon, 'pre60', now), false)
  assert.equal(expired(Object.assign({}, soon, { status: 'live' }), 'pre60', now), true)
  assert.equal(expired(soon, 'pre15', now), true, 'pre15 已退役，任何情况都判过期')
})
