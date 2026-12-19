const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const path = require('node:path')
const writer = require('./brief-write')

function match(comp, hs, as, options = {}) {
  return { comp, status: 'finished', bo: '5',
    home: { zh: 'AL', abbr: 'AL', score: hs }, away: { zh: 'T1', abbr: 'T1', score: as }, ...options }
}

test('notification summaries share the daily brief narrative with sport-correct wording', () => {
  const thriller = match('worlds', 3, 2)
  assert.equal(writer.narrative(thriller).key, 'thriller')
  assert.equal(writer.summary(thriller), 'AL打满五局力克T1')
  assert.equal(writer.summary(match('kpl', 4, 3, { bo: '7' })), 'AL打满七局力克T1')
  assert.equal(writer.summary(match('worlds', 3, 0)), 'AL3-0零封T1')
  assert.equal(writer.summary(match('worlds', 3, 1)), 'AL3-1击败T1')
  assert.equal(writer.summary(match('ucl', 0, 0)), 'AL与T1互交白卷')
  assert.equal(writer.summary(match('ucl', 1, 1)), 'AL1-1战平T1')
  assert.equal(writer.summary(match('nba', 112, 110)), 'AL112-110险胜T1')
  assert.equal(writer.summary(match('ucl', 1, 4, {
    home: { zh: '加拉塔萨雷', score: 1 }, away: { zh: '巴塞罗那', score: 4 },
  })), '巴塞罗那4-1大胜加拉塔萨雷')
  for (const comp of ['ucl', 'nba', 'worlds', 'kpl']) {
    assert.doesNotMatch(writer.summary(match(comp, 3, 1)), /逆转|绝杀|进球者|已结束/)
  }
})

test('summary shortens complete sentences without cutting names or guessing missing results', () => {
  const long = match('worlds', 3, 2, {
    home: { name: 'Team With An Extremely Long Name', abbr: 'ABC', score: 3 },
    away: { name: 'Another Team With An Extremely Long Name', abbr: 'DEF', score: 2 },
  })
  assert.equal(writer.summary(long), 'ABC打满五局力克DEF')
  delete long.home.abbr; delete long.away.abbr
  assert.equal(writer.summary(long), '打满五局，主队3-2取胜')
  assert.ok(Array.from(writer.summary(long)).length <= 20)
  assert.equal(writer.summary(match('ucl', null, 1)), '赛果数据待补齐')
  assert.equal(writer.summary(match('ucl', 1, 0, { status: 'live' })), '赛果数据待补齐')
  assert.equal(writer.summary(match('ucl', 0, 0, { statusText: '已延期' })), '比赛延期，等待新赛程')
  assert.equal(writer.summary(match('ucl', 3, 2, { statusText: '点球大战' })), 'AL点球战胜T1')
  assert.equal(writer.summary(match('ucl', 1, 1, { statusText: '点球大战' })), '双方经点球大战决出胜负')
})

async function liveLoop({ flags = ['--notify'], rounds = 1, pushFails = false, notifyFails = false,
  only = 'ucl', windowMinutes = 1, nearKeys = ['ucl'], kplRows = [], lolRows = [], cbaRows = [], cbaNear = false } = {}) {
  const filename = path.join(__dirname, 'live-watch.js')
  const requireActual = createRequire(filename)
  const events = [], logs = []
  let time = Date.parse('2026-10-14T00:00Z'), scans = 0
  class Clock extends Date { static now() { return time } }
  const cloud = { database: { from() {
    const query = { select: () => query, eq: () => query, maybeSingle: async () => ({ data: null }) }
    return query
  } } }
  const box = {
    module: { exports: {} }, __dirname, __filename: filename,
    process: { argv: ['node', filename, `--only=${only}`, '--every=60', `--minutes=${windowMinutes}`,
      ...(rounds === 1 ? ['--once'] : []), ...flags], env: {} },
    console: { log: (...args) => logs.push(args), warn: (...args) => logs.push(args), error: (...args) => logs.push(args) },
    Date: Clock, AbortSignal, AbortController,
    setTimeout: callback => { time += 60000; callback() }, clearTimeout,
    require: name => {
      if (name === '@tencent-ai/workbuddy-cloud-sdk') return { createWorkBuddyCloud: () => cloud }
      if (name === './match-notification-push') return { main: async () => {
        events.push('notify')
        if (notifyFails && events.filter(e => e === 'notify').length === 1) throw new Error('stub transient failure')
        return { processed: 0, sent: 0 }
      } }
      return requireActual(name)
    },
    scanStub: async () => { scans++; return { rows: [{ id: 'ucl-123', st: 'finished', hs: 1, as: 4 }], liveComps: nearKeys } },
    cbaStub: async () => ({ rows: cbaRows, near: cbaNear }),
    kplStub: async () => kplRows, lolStub: async () => lolRows,
    pushStub: async () => { events.push('publish'); return !pushFails },
  }
  vm.createContext(box)
  vm.runInContext(fs.readFileSync(filename, 'utf8'), box, { filename })
  vm.runInContext('scan = scanStub; scanCba = cbaStub; scanKpl = kplStub; scanLol = lolStub; push = pushStub', box)
  await box.module.exports.main()
  return { events, logs, scans, exitCode: box.process.exitCode }
}

test('live loop publishes final scores before checking notifications, including unchanged rounds', async () => {
  const result = await liveLoop({ rounds: 2 })
  assert.equal(result.scans, 2)
  assert.deepEqual(result.events, ['publish', 'notify', 'notify'])
  assert.equal(result.exitCode, undefined)
})

test('notification failures are reported while score refresh and the next delivery check continue', async () => {
  const result = await liveLoop({ rounds: 2, notifyFails: true })
  assert.equal(result.scans, 2)
  assert.deepEqual(result.events, ['publish', 'notify', 'notify'])
  assert.equal(result.exitCode, 2)
})

test('dry/default scans never consume consent, and failed score publication prevents delivery', async () => {
  for (const flags of [[], ['--notify', '--dry']]) {
    assert.deepEqual((await liveLoop({ flags })).events, ['publish'])
  }
  const failed = await liveLoop({ pushFails: true })
  assert.deepEqual(failed.events, ['publish'])
  assert.equal(failed.exitCode, 2)
})

test('finished KPL, LoL and CBA scores remain published but do not keep an idle loop running', async () => {
  for (const options of [
    { only: 'kpl', kplRows: [{ id: 'kpl-1', st: 'finished', hs: 3, as: 2 }] },
    { only: 'worlds', lolRows: [{ id: 'worlds-1', st: 'finished', hs: 3, as: 1 }] },
    { only: 'cba', cbaRows: [{ id: 'cba-1', st: 'finished', hs: 100, as: 90 }] },
  ]) {
    const result = await liveLoop({ ...options, rounds: 99, windowMinutes: 14, nearKeys: [] })
    assert.equal(result.scans, 3, options.only)
    assert.equal(result.events[0], 'publish')
    assert.equal(result.events.filter(e => e === 'notify').length, 3)
  }
})

test('ongoing KPL and LoL series and a near-start fixture retain minute-by-minute checks', async () => {
  for (const options of [
    { only: 'kpl', kplRows: [{ id: 'kpl-1', st: 'live', hs: 2, as: 2 }], nearKeys: [] },
    { only: 'worlds', lolRows: [{ id: 'worlds-1', st: 'live', hs: 1, as: 1 }], nearKeys: [] },
    { nearKeys: ['ucl'] },
    { cbaNear: true, nearKeys: [] },
  ]) {
    const result = await liveLoop({ ...options, rounds: 99, windowMinutes: 5 })
    assert.ok(result.scans > 3)
    assert.equal(result.events.filter(e => e === 'notify').length, result.scans)
  }
})

test('near-start protection covers the pre-60 reminder before the next trigger, excludes old/far fixtures', () => {
  const {nearStart}=require('./live-watch')
  const now=Date.parse('2026-10-18T00:00Z')
  const at=minutes=>new Date(now+minutes*60000).toISOString()
  assert.equal(nearStart(at(74),now),true)
  assert.equal(nearStart(at(15),now),true)
  assert.equal(nearStart(at(-20),now),true)
  assert.equal(nearStart(at(76),now),false)
  assert.equal(nearStart(at(-31),now),false)
})

// Run the real collector and writer against a virtual clock. Record every cloud operation,
// including the conditional readback, so a hidden heartbeat during sleep fails the test.
async function splitLoop(options = {}) {
  const filename = path.join(__dirname, 'live-watch.js')
  const actual = createRequire(filename)
  const slot = Date.parse('2026-12-12T01:30:00Z')
  let time = slot + (options.offset ?? 90000), stored
  const scans = [], events = [], writes = []
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [time])) }
    static now() { return time }
  }
  function record(op) { events.push({ op, round: scans.length, at: time - slot }) }
  const query = {
    select() { return this }, eq() { return this },
    async maybeSingle() {
      record('read')
      if (!scans.length) return { data: null }
      if (options.readError || options.failReadAt === scans.length) throw Error('offline')
      time += options.readDelay || 0
      return { data: { generated_at: options.stale ? new Date(slot).toISOString() : stored.generated_at } }
    },
    async upsert(row) {
      record('write')
      if (options.failWrite === scans.length) return { error: { message: 'offline' } }
      stored = JSON.parse(JSON.stringify(row))
      writes.push(stored)
      return {}
    },
  }
  const cloud = { database: { from: () => query } }
  const box = {
    module: { exports: {} }, Date: Clock, __dirname, __filename: filename,
    process: { argv: ['node', filename, '--minutes=5', '--every=30', '--notify'],
      env: { LIVE_SPLIT_ENABLED: 'true', LIVE_SHIFT_START_MS: String(slot + 40000), ...options.env } },
    console: { log() {}, warn() {}, error() {} },
    setTimeout(fn, ms) { time += ms; fn() }, clearTimeout,
    require(name) {
      if (name === '@tencent-ai/workbuddy-cloud-sdk') return { createWorkBuddyCloud: () => cloud }
      if (name === './match-notification-push') return { main: async () => {
        record('notify')
        return { failed: options.failNotify === scans.length ? 1 : 0, sent: 0 }
      } }
      return actual(name)
    },
    async scanStub(comps, all, health, keys) {
      scans.push({ at: time - slot, full: comps === all })
      time += scans.length > 4 ? options.lateCost || 2000 : 2000
      for (const key of keys) health[key] = { ok: !(options.badSource && key === 'kpl'), checkedAt: new Clock().toISOString() }
      const idle = options.idle || scans.length > (options.finishAfter ?? Infinity)
      const rows = idle || options.nearOnly ? [] : [{ id: 'ucl-1', st: 'live', hs: scans.length === options.failWrite ? 1 : 0, as: 0 }]
      return { rows, liveComps: idle ? [] : ['ucl'] }
    },
  }
  vm.createContext(box)
  vm.runInContext(fs.readFileSync(filename, 'utf8'), box, { filename })
  vm.runInContext(`
    scan = comps => scanStub(comps, TARGETS, sourceHealth, expectedSources())
    scanCba = async () => ({ rows: [], near: false })
    scanKpl = scanLol = scanTennis = async () => []
  `, box)
  await box.module.exports.main()
  return { scans, events, writes, exit: box.process.exitCode }
}

test('healthy shifts use 4+6+6 polls, no cloud traffic in gaps, fresh writes before delivery', async () => {
  const { scans, events, writes, exit } = await splitLoop()
  assert.equal(exit, undefined)
  assert.deepEqual(scans.map(s => s.at / 1000), [90,120,150,180,630,660,690,720,750,780,1230,1260,1290,1320,1350,1380])
  assert.deepEqual(scans.flatMap((s,i) => s.full ? [i+1] : []), [1,5,10,11,16])
  assert.deepEqual([...new Set(events.map(e => Math.floor(e.at / 300000)))], [0,2,4])
  for (const round of [5,11]) assert.deepEqual(events.filter(e => e.round === round).map(e => e.op), ['write', 'notify'])
  assert.equal(events.filter(e => e.op === 'notify').length, 16)
  assert.equal(writes.length, 5)
  assert.equal(writes[1].generated_at, '2026-12-12T01:40:32.000Z')
  assert.equal(writes[3].generated_at, '2026-12-12T01:50:32.000Z')
  assert.ok(Object.values(writes[1].data.sources).every(s => s.checkedAt === writes[1].generated_at))
})

test('late healthy shifts finish continuous polling and only recover future windows', async () => {
  for (const [offset, starts] of [[149000,[630000,1230000]], [330000,[1230000]], [930000,[]]]) {
    const { scans } = await splitLoop({ offset })
    assert.deepEqual(scans.slice(0,10).map(s => s.at), Array.from({length:10}, (_,i) => offset + i*30000))
    assert.equal(scans.length, 10 + starts.length * 6)
    starts.forEach((at,i) => assert.deepEqual(scans[10+i*6], { at, full:true }))
  }
})

test('second segment needs live games, healthy delivery and its own confirmed heartbeat', async () => {
  for (const options of [{failReadAt:10}, {failWrite:10}, {failNotify:9}, {finishAfter:9}]) {
    assert.equal((await splitLoop(options)).scans.length, 10)
  }
})

test('split never extends idle, near-only, failed or disabled shifts', async () => {
  for (const options of [
    { idle: true }, { nearOnly: true }, { offset:149000, stale:true }, { offset:330000, badSource:true },
    { offset:149000, finishAfter:9 }, { offset:149000, failNotify:8 }, { offset:149000, failWrite:10 },
    { env: { LIVE_SHIFT_START_MS: '' } }, { env: { LIVE_SPLIT_ENABLED: 'false' } },
    { badSource: true }, { stale: true }, { readError: true }, { readDelay: 59000 },
    { failWrite: 4 }, { failNotify: 2 },
  ]) {
    const { scans, events, exit } = await splitLoop(options)
    assert.equal(scans.length, options.idle ? 3 : options.readDelay ? 9 : 10, JSON.stringify(options))
    assert.ok(scans.at(-1).at < 930000, JSON.stringify(options))
    assert.equal(exit, options.failNotify || options.failWrite === 10 ? 2 : undefined)
    if (options.failWrite) assert.deepEqual(events.filter(e => e.round === options.failWrite).map(e => e.op), ['write'])
  }
})

test('after the pause a failed write retries before notification, all-failed delivery stays red', async () => {
  const { events, exit } = await splitLoop({ failWrite: 5, failNotify: 6 })
  assert.deepEqual(events.filter(e => e.round === 5).map(e => e.op), ['write'])
  assert.deepEqual(events.filter(e => e.round === 6).map(e => e.op), ['write', 'notify'])
  assert.equal(exit, 2)
})

test('a finished match allows second-segment early exit and slow scans do not start another late round', async () => {
  assert.equal((await splitLoop({ finishAfter: 4 })).scans.length, 7)
  const { scans } = await splitLoop({ lateCost: 70000 })
  assert.deepEqual(scans.slice(4).map(s => s.at), [630000,700000,770000,1230000,1300000,1370000])
})
