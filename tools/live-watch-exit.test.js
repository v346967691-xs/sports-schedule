/**
 * 盯场班次的退出码分档（2026-12-03 拆档）。
 *
 * 背景：旧口径「写入失败 || 通知失败 || 任一源失败 → exitCode 2」在 40 个班次里
 * 报了 5 次红，抽样 4/5 是单个联赛源抖动、数据完好。下游 `check-cloud.js --live`
 * 才是数据健康的权威判据，它 always 会跑，所以这里只需要对「核心产出丢失」报红。
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const { judgeExit } = require('./live-watch')

const ok = () => ({ ok: true, checkedAt: '2026-12-03T02:00:00.000Z' })
const bad = () => ({ ok: false, checkedAt: '2026-12-03T02:00:00.000Z', error: 'ETIMEDOUT' })
const healthy = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`espn:c${i}:x`, ok()]))

test('全部源正常时退出码 0，且不产生任何告警', () => {
  const v = judgeExit({ writeFailed: false, notify: { sent: 0, failed: 0 }, sourceHealth: healthy(20) })
  assert.equal(v.code, 0)
  assert.deepEqual(v.warnings, [])
  assert.deepEqual(v.errors, [])
})

test('只有个别源失败时退出码仍为 0，但必须写明失败数量与键名', () => {
  const health = { ...healthy(19), 'espn:fra:ligue1': bad() }
  const v = judgeExit({ writeFailed: false, notify: { sent: 0, failed: 0 }, sourceHealth: health })
  assert.equal(v.code, 0, '单个源抖动不应让整班报红')
  assert.equal(v.warnings.length, 1)
  assert.match(v.warnings[0], /1\/20/)
  assert.match(v.warnings[0], /espn:fra:ligue1/)
  assert.deepEqual(v.errors, [])
})

test('失败源过多时告警仍只是告警，不升级成红（阈值不看数量，只看是否全灭）', () => {
  const health = { ...healthy(10) }
  Object.keys(health).slice(0, 9).forEach((k) => { health[k] = bad() })
  const v = judgeExit({ writeFailed: false, notify: { sent: 0, failed: 0 }, sourceHealth: health })
  assert.equal(v.code, 0)
  assert.equal(v.warnings.length, 1)
  assert.match(v.warnings[0], /9\/10/)
})

test('所有上游源同时失败判定为上游整体不可用，退出码 2', () => {
  const health = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`espn:c${i}:x`, bad()]))
  const v = judgeExit({ writeFailed: false, notify: { sent: 0, failed: 0 }, sourceHealth: health })
  assert.equal(v.code, 2)
  assert.equal(v.errors.length, 1)
  assert.match(v.errors[0], /全部失败/)
  assert.deepEqual(v.warnings, [], '全灭时不再重复刷源级告警')
})

test('云端写入失败是本班核心产出丢失，退出码 2', () => {
  const v = judgeExit({ writeFailed: true, notify: { sent: 0, failed: 0 }, sourceHealth: healthy(20) })
  assert.equal(v.code, 2)
  assert.equal(v.errors.length, 1)
  assert.match(v.errors[0], /云端写入失败/)
})

test('写入失败时即使只有部分源失败，也只报写入这一条 error（不刷重复）', () => {
  const health = { ...healthy(19), 'espn:esp:laliga': bad() }
  const v = judgeExit({ writeFailed: true, notify: { sent: 0, failed: 0 }, sourceHealth: health })
  assert.equal(v.code, 2)
  assert.equal(v.errors.length, 1)
  assert.equal(v.warnings.length, 1)
})

test('通知部分失败只降级为告警，不阻断（下一班次会重试）', () => {
  const v = judgeExit({ writeFailed: false, notify: { sent: 5, failed: 3 }, sourceHealth: healthy(20) })
  assert.equal(v.code, 0)
  assert.equal(v.warnings.length, 1)
  assert.match(v.warnings[0], /通知/)
})

test('写入失败时不再为通知失败单独告警（同因同果，避免刷两条）', () => {
  const v = judgeExit({ writeFailed: true, notify: { sent: 0, failed: 3 }, sourceHealth: healthy(20) })
  assert.equal(v.code, 2)
  assert.equal(v.warnings.filter((w) => /通知/.test(w)).length, 0)
})

test('无赛早退班次（一个源都没探到）不算上游不可用，退出码 0', () => {
  const v = judgeExit({ writeFailed: false, notify: { sent: 0, failed: 0 }, sourceHealth: {} })
  assert.equal(v.code, 0, '没有源记录时不能因为 0/0 被判成全灭')
  assert.deepEqual(v.errors, [])
})

test('缺字段的源记录按失败处理，不会因为 undefined 崩掉判定', () => {
  const health = { ...healthy(5), 'espn:ita:seriea': undefined }
  const v = judgeExit({ writeFailed: false, notify: { sent: 0, failed: 0 }, sourceHealth: health })
  assert.equal(v.code, 0)
  assert.match(v.warnings[0], /espn:ita:seriea/)
})
