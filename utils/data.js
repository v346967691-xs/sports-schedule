/**
 * 赛程数据源
 *
 * data/matches.js / data/meta.js 由 `node tools/sync.js` 生成，随小程序一起打包，
 * 运行时不发网络请求 —— 小程序 request 域名白名单不允许直接访问第三方体育站点。
 *
 * 注意：数据刻意存成 JS 模块（module.exports）而不是 .json。
 * 小程序原生的 require 并不保证能加载独立的 .json 文件，一旦加载失败会在页面模块
 * 加载阶段就抛错、整页白屏。这里再包一层 try/catch，保证数据出问题也只是列表为空，
 * 不会再把整个小程序拖白。
 */

const snapshot = require('./snapshot')
const matchStatus = require('./match-status')
const nbaNames = require('./nba-names')
const nbaPlayers = require('./nba-players')
const footballPlayers = require('./football-players')
const tennisNames = require('./tennis-names')
const tennisInsightsView = require('./tennis-insights')
const tennisCadence = require('./tennis-refresh')
const tennisInsights = {}
let tennisInsightsReadAt = 0
let tennisInsightsPending = null
const tennisEvent = require('./tennis-event')
let tennisEventArchiveAt = 0
let tennisEventArchive = (() => {
  try {
    const payload = require('../data/tennis-events')
    tennisEventArchiveAt = Date.parse(payload.generatedAt) || 0
    return tennisEvent.archiveRows(payload).map(tennisNames.localizeMatch)
  } catch (err) { return [] }
})()
const worldsArchive = require('./worlds-archive')
let archiveMatches = {}
let archiveDetails = {}
let archiveReadAt = 0
let archivePending = null

const META_FALLBACK = { generatedAt: '', range: { from: '', to: '' }, categories: [], competitions: [] }

/* 积分榜：同样是「本地包兜底 + 打开即读云端」。
   文件缺失时整个数值就是一个空表，页面会显示「暂无积分榜」，不会白屏。 */
const STANDINGS_FALLBACK = { generatedAt: '', tables: {} }

/* 射手榜 / 助攻榜：与积分榜同一个套路（本地包兜底 + 云端覆盖）。
   ⚠️ 它和积分榜是**两张独立的表**，各有各的赛事覆盖面：
     有积分榜的赛事不一定有射手榜（欧协联就没有），反之亦然（欧国联有榜没榜）。
      所以页面上「积分榜 / 射手榜 / 助攻榜」三档各自判断可用性，别互相推导。 */
const SCORERS_FALLBACK = { generatedAt: '', tables: {} }

// 旧版内置榜和云缓存都可能有胜负记录却没有场次。只在换快照时修正一次。
function normalizeStandings(snapshot) {
  const nba = snapshot && snapshot.tables && snapshot.tables.nba
  if (!nba) return snapshot
  const groups = (nba.groups || []).map(group => ({
    ...group,
    rows: (group.rows || []).map(row => {
      const games = Number(row.wins) + Number(row.losses)
      return games > 0 && Number.isInteger(games) ? { ...row, played: games } : row
    }),
  }))
  return { ...snapshot, tables: { ...snapshot.tables, nba: { ...nba, groups } } }
}

let standingsData = (() => {
  try {
    return normalizeStandings(require('../data/standings.js'))
  } catch (err) {
    console.error('[赛程助手] 积分榜数据加载失败', err)
    return STANDINGS_FALLBACK
  }
})()

let scorersData = (() => {
  try {
    return require('../data/scorers.js')
  } catch (err) {
    console.error('[赛程助手] 射手榜数据加载失败', err)
    return SCORERS_FALLBACK
  }
})()

/* KPL 选手数据榜：**只在云端**（见 refreshKplRank 的注释），本地没有兜底文件。 */
let kplRankData = null

let meta = (() => {
  try {
    return require('../data/meta.js')
  } catch (err) {
    console.error('[赛程助手] meta 数据加载失败', err)
    return META_FALLBACK
  }
})()

let tennisRankings = (() => {
  try { return require('../data/tennis-rankings.js') } catch (err) { return { generatedAt: '', tours: {} } }
})()

let cache = null
let scopedMatches = null
let scopedWithPostponed = null
let scopedSource = null
let scopedWeekly = null

/* 云端赛程缓存：打开即读，无需重新发布即可看到最新比分（每小时由定时任务刷新云端） */
const cloudClient = require('./cloud')
const THROTTLE_MS = 5 * 60 * 1000 // 同一端最多每 5 分钟才请求一次云端，避免频繁打接口
let lastRefreshAt = 0
let inflight = null // 并发刷新共享同一个请求，避免 onLaunch 与 onShow 重复打接口
let dataSource = 'bundle' // 'bundle' 本地兜底包 | 'cloud' 云端快照
// 是否已完成至少一次云端探测（成功/失败都算）。
// 🔴 见 staleInfo()：没它就无法区分「数据真的旧」和「还没来得及问」，前者才该警告。
let cloudProbed = false

/* ------------------------------------------------------------------ 实时比分
 *
 * 🔴 为什么需要这一层：`schedule_cache` 一行 **891KB**，云端只能 15 分钟刷一次
 *    （再密就是 790MB/天的流量）。而篮球一节才 12 分钟 —— 9.5 分钟的平均延迟
 *    等于「实时看比分」这个功能不存在。
 *    所以把**进行中的比赛**单独拆到云表 `live_scores`（约 2KB，60 秒刷一次），
 *    这里按 id 在内存里给比赛对象打补丁。
 *
 * ⚠️ 打补丁而不是替换：小表只有比分/状态/节次，队名和赛程信息都在大表里。
 *    小表里没有的比赛一律不动 —— 大表仍是唯一的事实来源。
 */
const LIVE_THROTTLE_MS = 45 * 1000 // 实时表很小（~2KB），可以比大表刷得勤得多
let liveMap = {} // id -> { st, stt, hs, as, ls }
let liveInflight = null
let lastLiveAt = 0
let liveGeneratedAt = ''

/** 把实时补丁盖到内存里的比赛对象上（原地改，页面重新 query 就能看到） */
function applyLive() {
  const ids = Object.keys(liveMap)
  if (!ids.length) return 0
  let n = 0
  matches(true).forEach((m) => {
    const p = liveMap[m.id]
    if (!p) return
    const at = Date.parse(p.at || liveGeneratedAt)
    const base = Date.parse(meta.generatedAt || '')
    // 半小时批次之间保留最新已知比分，视图另标“待更新”；仍拒绝倒退和未来时间。
    if (!Number.isFinite(at) || at < base || at < (m._liveAt || 0) || Date.now() - at > 45 * 60000 || at > Date.now() + 60000) return
    const wasPostponed = matchStatus.postponed(m)
    if (p.st) m.status = p.st
    if (wasPostponed && (p.st === 'live' || p.st === 'finished') && p.stt == null) m.statusText = ''
    if (p.stt != null && !(catOf(m.comp)==='tennis'&&p.stt==='已结束'&&/退赛|不战|retir|walk.?over/.test(m.statusText||''))) m.statusText = p.stt
    if(catOf(m.comp)==='tennis'){
      if(p.sd){m.home.seed=p.sd[0];m.away.seed=p.sd[1]}
      if(m.status!=='finished')delete m.winnerId
      else if(p.wi&&[m.home,m.away].some(side=>side&&String(side.id)===String(p.wi)))m.winnerId=String(p.wi)
    }
    if (p.hs != null && m.home) m.home.score = p.hs
    if (p.as != null && m.away) m.away.score = p.as
    if (p.ls) {
      if (catOf(m.comp) === 'tennis') m.sets = p.ls
      else m.linescores = p.ls
    }
    Object.assign(m,matchStatus.normalize(m))
    if (wasPostponed !== matchStatus.postponed(m)) scopedSource = null
    if(m.status!=='finished')delete m.winnerId
    m._liveAt = at
    n += 1
  })
  return n
}

/** 当前有没有进行中的比赛（页面据此决定要不要起轮询定时器） */
function hasLive() {
  return matches().some((m) => m.status === 'live')
}

/** 前台轻量定时器发现临近开赛；窗口外不发比分请求。 */
function needsLivePoll(match) {
  const near = m => m.status === 'live' || (m.status === 'upcoming'
    && Date.parse(m.start) - Date.now() <= 30 * 60000
    && Date.parse(m.start) - Date.now() >= -6 * 3600000)
  return match ? matchStatus.schedulable(match) && near(match) : matches().some(near)
}

/**
 * 只拉实时小表并打补丁。赛程页 / 详情页在有 live 比赛时定时调它。
 * ⚠️ 与 refresh() 用**各自独立**的节流窗口：大表 5 分钟、小表 45 秒。
 * @returns {Promise<{updated:boolean, patched:number, reason?:string}>}
 */
async function refreshLive(force) {
  if (!cloudClient.isReady()) return { updated: false, patched: 0, reason: 'no-cloud' }
  const now = Date.now()
  if (!force && now - lastLiveAt < LIVE_THROTTLE_MS) {
    return { updated: false, patched: 0, reason: 'throttled' }
  }
  if (liveInflight) return liveInflight
  lastLiveAt = now
  liveInflight = (async () => {
    try {
      const { data, error } = await cloudClient.cloud.database
        .from('live_scores')
        .select('data, generated_at')
        .eq('id', 'latest')
        .maybeSingle()
      if (error || !data || !data.data || !Array.isArray(data.data.rows)) {
        return { updated: false, patched: 0, reason: 'invalid' }
      }
      const map = {}
      data.data.rows.forEach((r) => {
        if (r && r.id) map[r.id] = r
      })
      liveMap = map
      liveGeneratedAt = data.generated_at || data.data.generatedAt || ''
      const patched = applyLive()
      require('./nba-picks').observe(matches())
      return { updated: true, patched, at: data.generated_at }
    } catch (err) {
      console.warn('[赛程助手] 实时比分读取失败，沿用上一次数据', err)
      return { updated: false, patched: 0, reason: 'error' }
    }
  })().finally(() => { liveInflight = null })
  return liveInflight
}

/**
 * ⚠️ data/matches.js 存的是**紧凑格式**（球队共享字典 + 短键名），
 *    直接读会拿到 `{v, teams, matches}` 而不是比赛数组 —— 必须过 decodeSnapshot。
 *    解码结果缓存在 cache 里，只在第一次读的时候解一次。
 *    （云端 schedule_cache 里还是老格式的扁平数组，decodeSnapshot 会原样返回。）
 */
function matches(includePostponed = false) {
  if (!cache) {
    try {
      // eslint-disable-next-line
      cache = snapshot.decodeSnapshot(require('../data/matches.js')).map(tennisNames.localizeMatch).map(nbaNames.match)
        .map(match => Object.assign({}, match, { _snapshotAt: Date.parse(meta.generatedAt || '') }))
    } catch (err) {
      console.error('[赛程助手] 赛程数据加载失败', err)
      cache = []
    }
  }
  // 范围只随赛程/赛事日历变化；teamForm 等高频查询不能反复扫描完整网球日历。
  // 保留比赛对象引用，实时比分原地更新后仍立即可见。
  if (scopedSource !== cache || scopedWeekly !== tennisRankings.weekly) {
    const scope = require('./tennis-scope')
    // 两种快照共用同一入口。普通延期保留详情、关注关系及后续补丁，退出赛程列表。
    scopedWithPostponed = cache.filter(m => !matchStatus.obsoleteAsianCup(m) && scope.allows(m, tennisRankings.weekly))
    scopedMatches = scopedWithPostponed.filter(m => !matchStatus.postponed(m))
    scopedSource = cache
    scopedWeekly = tennisRankings.weekly
  }
  return (includePostponed ? scopedWithPostponed : scopedMatches).slice()
}

function categories() {
  return meta.categories
}

function competitions() {
  return meta.competitions
}

function compMap() {
  const map = {}
  meta.competitions.forEach((c) => { map[c.key] = c })
  return map
}

function compOf(key) {
  const c = compMap()[key]
  return c || { key, name: key, full: key, cat: 'football', accent: '#6B7280' }
}

/**
 * 某个赛事属于哪个大类（football / basketball / esports）。
 *
 * ⚠️ 榜单页靠它决定「给哪几档」：足球要射手榜/助攻榜，篮球要数据榜，
 *    电竞只给积分榜（外加 KPL 的选手榜）。别在页面里另写一份赛事白名单。
 */
function catOf(compKey) {
  return compOf(compKey).cat || 'football'
}

function findMatch(id) {
  const current = matches(true).find((m) => m.id === id)
  const archived = tennisEventArchive.find(m => m.id === id && require('./tennis-scope').allows(m, tennisRankings.weekly) && Date.parse(m.eventEnd || m.start) + 30 * 86400000 >= Date.now())
  if (current && archived && tennisEventArchiveAt > Math.max(current._liveAt || 0, Date.parse(meta.generatedAt) || 0)) {
    return tennisEvent.mergeRows([current], [archived])[0]
  }
  return current || archived
    || (worldsArchive.archiveActive() ? archiveMatches[id] : null) || null
}

function tennisEventRows() {
  const older = [], newer = []
  matches(true).filter(m => m.comp === 'atp' || m.comp === 'wta').forEach(match => {
    const observedAt = Math.max(match._liveAt || 0, Date.parse(meta.generatedAt) || 0)
    ;(observedAt >= tennisEventArchiveAt ? newer : older).push(match)
  })
  return tennisEvent.mergeRows(tennisEvent.mergeRows(older, tennisEventArchive), newer)
    .filter(m => !matchStatus.postponed(m) && require('./tennis-scope').allows(m, tennisRankings.weekly))
}

function tennisEvents() {
  return tennisEvent.eventsOf(tennisEventRows()).filter(event => Date.parse(event.end) + 30 * 86400000 >= Date.now())
}

function tennisEventForMatch(match) {
  if (!match || !['atp', 'wta'].includes(match.comp)) return null
  const archived = tennisEventArchive.find(row => row.id === match.id)
  return tennisEvent.identity(tennisEvent.mergeRows(archived ? [archived] : [], [match])[0])
}

function tennisEventMatches(key) {
  return tennisEventRows().filter(match => tennisEvent.identity(match).key === key)
    .sort((a, b) => String(a.start).localeCompare(String(b.start)))
}

async function refreshTennisInsights(force) {
  if (!cloudClient.isReady()) return false
  if (tennisInsightsPending) return tennisInsightsPending
  if (!force && Date.now() - tennisInsightsReadAt < tennisCadence.POINTS_MS) return false
  tennisInsightsReadAt = Date.now()
  tennisInsightsPending = Promise.all(['atp', 'wta'].map(async tour => {
    try {
      const result = await cloudClient.cloud.database.from('team_roster').select('payload').eq('id', `${tour}:tennis-live`).maybeSingle()
      const payload = tennisInsightsView.decode(result.data && result.data.payload)
      if (result.error || !payload || payload.tour !== tour || !Array.isArray(payload.players)) return false
      if (tennisInsights[tour] && payload.asOf < tennisInsights[tour].asOf) return false
      const changed = !tennisInsights[tour] || tennisInsights[tour].checkedAt !== payload.checkedAt
      tennisInsights[tour] = payload
      return changed
    } catch (err) { return false }
  })).then(results => results.some(Boolean)).finally(() => { tennisInsightsPending = null })
  return tennisInsightsPending
}

function tennisInsightPayload(tour) { return tennisInsights[tour] || null }

function tennisLiveBoard(tour, chinaOnly) { return tennisInsightsView.board(tennisInsights[tour], chinaOnly) }

/** 本届有界日桶归档；失败返回已有缓存，绝不改变普通赛程 query 的窗口。 */
async function loadWorldsArchive() {
  if (!worldsArchive.archiveActive()) { archiveMatches = {}; archiveDetails = {}; return [] }
  const values = () => Object.values(archiveMatches).sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
  if (!cloudClient.isReady() || Date.now() - archiveReadAt < THROTTLE_MS) return values()
  if (archivePending) return archivePending
  archivePending = (async () => {
    try {
      const result = await cloudClient.cloud.database.from('match_detail').select('payload')
        .gte('day', worldsArchive.START_DAY).lte('day', worldsArchive.FINAL_DAY)
      if (result.error || !Array.isArray(result.data)) return values()
      const nextMatches = {}
      const nextDetails = {}
      result.data.forEach(row => Object.values(row.payload || {}).forEach(d => {
        if (!worldsArchive.archivedEntry(d)) return
        nextMatches[d.id] = d.match
        nextDetails[d.id] = d
      }))
      archiveMatches = nextMatches
      archiveDetails = nextDetails
      archiveReadAt = Date.now()
    } catch (err) { console.warn('[赛程助手] Worlds 归档读取失败', err) }
    return values()
  })().finally(() => { archivePending = null })
  return archivePending
}

async function findArchivedMatch(id) {
  // 普通赛事分享不拉归档；仅 Worlds id 需要这一条补读路径。
  if (!/^worlds-\d+$/.test(String(id || ''))) return null
  await loadWorldsArchive()
  return findMatch(id)
}

/**
 * 按条件筛选
 * @param {Object} opt
 * @param {string[]} opt.comps   赛事 key 列表，空数组表示全部
 * @param {string}   opt.cat     大类 key（football / basketball / esports），为空表示全部
 * @param {string}   opt.status  upcoming | live | finished，为空表示全部
 * @param {string}   opt.from    起始日期（含）
 * @param {string}   opt.to      结束日期（含）
 * @param {string}   opt.date    单一日期
 * @param {Object}   opt.team    { comp, id } 只看该队
 * @param {Object[]} opt.teams   [{ comp, id }] 命中任意一支即可
 */
function query(opt) {
  const o = opt || {}
  const comps = (o.comps && o.comps.length ? o.comps : null)
  const catComp = o.cat ? (categories().find((c) => c.key === o.cat) || {}).competitions : null
  const teams = (o.teams && o.teams.length ? o.teams : null)
  return matches().filter((m) => {
    if (comps && comps.indexOf(m.comp) === -1) return false
    if (catComp && catComp.indexOf(m.comp) === -1) return false
    if (o.status) {
      const ss = Array.isArray(o.status) ? o.status : [o.status]
      if (ss.indexOf(m.status) === -1) return false
    }
    if (o.date && m.date !== o.date) return false
    if (o.from && m.date < o.from) return false
    if (o.to && m.date > o.to) return false
    if (o.team && !matchHasTeam(m, o.team)) return false
    if (teams && !teams.some((t) => matchHasTeam(m, t))) return false
    return true
  })
}

/**
 * 这场比赛里有没有这支球队。
 *
 * 🔴 判定口径 = **同一大类 + 同一个球队 id**，不是「同一赛事」（2026-10-11 改）。
 *    原因：ESPN 的数字 team id 在**同一个大类内唯一**，而同一支队会跨赛事出场 ——
 *    巴萨在西甲（liga）和欧冠（ucl）都是 id `83`。老口径要求 `m.comp === team.comp`，
 *    于是「关注巴萨」只能看到它在某一个赛事的比赛，**欧冠场次永远拉不到**。
 * ⚠️ 必须带大类那一层：不同大类的数字 id 会撞车（NBA 底特律活塞与解放者杯的
 *    Estudiantes de La Plata 都是 `8`），只比 id 会让 NBA 的比赛窜进足球队的关注列表。
 * 足球 id 是数字串、电竞是英文码，统一按字符串比。
 */
function matchHasTeam(m, team) {
  if (!team) return false
  const id = String(team.id)
  if (catOf(m.comp) === 'tennis' && catOf(team.comp) === 'tennis') {
    if (m.comp !== team.comp) return false
    const nameKey = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).sort().join(' ')
    return [m.home, m.away].some(side => String(side.id) === id
      || [side.name, side.abbr].some(a => nameKey(a) && [team.name, team.abbr, team.display].some(b => nameKey(a) === nameKey(b))))
  }
  if (String(m.home.id) !== id && String(m.away.id) !== id) return false
  if (m.comp === team.comp) return true
  return catOf(m.comp) === catOf(team.comp)
}

/**
 * 一支球队在快照里出现在哪些赛事（按全局赛事顺序）。
 * 用于「关注球队」的卡片：关注是球队维度的，写死一个赛事名会跟下面的赛程对不上。
 */
function compsOfTeam(compKey, teamId) {
  const team = { comp: compKey, id: String(teamId) }
  const out = []
  matches().forEach((m) => {
    if (!matchHasTeam(m, team)) return
    if (out.indexOf(m.comp) === -1) out.push(m.comp)
  })
  const order = {}
  competitions().forEach((c, i) => { order[c.key] = i })
  return out.sort((a, b) => (order[a] == null ? 999 : order[a]) - (order[b] == null ? 999 : order[b]))
}

/** 中文排序，localeCompare 不可用时回落到普通比较 */
function zhCompare(a, b) {
  try {
    return String(a).localeCompare(String(b), 'zh-Hans-CN')
  } catch (err) {
    return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0
  }
}

/**
 * 某个赛事里出现过的全部球队（去重，按中文名排序）。
 * 球队不单独维护名单 —— 直接从赛程里抽，赛事扩面后自动跟着涨，
 * 也不用担心名单和赛程对不上。
 * @param {string} compKey
 */
function teamsOf(compKey) {
  const seen = {}
  const out = []
  matches().forEach((m) => {
    if (m.comp !== compKey) return
    ;[m.home, m.away].forEach((t) => {
      if (!t || !t.id) return
      const id = String(t.id)
      // 未确定的对阵（"待定"）不是一支真球队，不该出现在可关注列表里
      if (id === 'TBD' || t.name === '待定') return
      if (seen[id]) return
      seen[id] = true
      out.push({
        comp: compKey,
        id,
        name: t.name || '',
        zh: t.zh || '',
        abbr: t.abbr || '',
        color: t.color || '#9CA3AF',
        display: t.zh || t.name || t.abbr || id,
      })
    })
  })
  return out.sort((a, b) => zhCompare(a.display, b.display))
}

function tennisRankingBoard(tour, chinaOnly) {
  return require('./tennis-rankings').board(tennisRankings.weekly, tour, chinaOnly)
}

function tennisTournamentLevel(tour, name, date) {
  const board = tennisRankings && tennisRankings.weekly && tennisRankings.weekly[tour]
  return require('./tennis-rankings').eventLevel(board && board.tournaments, tour, name, date)
}

function tennisPlayers(tour) {
  const list = tennisRankings && tennisRankings.tours && tennisRankings.tours[tour]
  if (!Array.isArray(list)) return []
  return list.map(p => ({
    comp: tour, id: String(p.id), name: p.name, zh: tennisNames.nameZh(p.name) || p.zh || '', abbr: p.name,
    color: tour === 'atp' ? '#1C6B45' : '#7B3F8C', display: tennisNames.nameZh(p.name) || p.zh || p.name,
    rank: p.rank, country: p.country === 'China' ? '中国' : p.country, headshot: p.headshot,
    rankText: `世界第 ${p.rank} 位${p.country ? ` · ${p.country === 'China' ? '中国' : p.country}` : ''}`,
  }))
}

/** 未来赛程：从今天起，按时间升序 */
function upcoming(opt) {
  const today = require('./format').todayStr()
  // 默认供首页/球队页合并展示待战和进行中；赛程页独立 tab 显式传 status。
  const status = (opt && opt.status) ? [opt.status] : ['upcoming', 'live']
  return query(Object.assign({}, opt, { from: today, status }))
}

/** 已结束的比赛，按时间倒序 */
function finished(opt) {
  return query(Object.assign({}, opt, { status: 'finished' })).slice().reverse()
}

/**
 * 最近 hours 小时内已结束的比赛，按开赛时间倒序（最新在前）。
 *
 * 用于「关注球队的赛果」：只列未来赛程的话，用户刚看完的那场比赛反而找不到，
 * 而那恰恰是他最想回来看一眼的。
 *
 * ⚠️ 用开赛时刻近似结束时刻 —— 数据里只有开赛时间，没有终场时间。
 * 24 小时窗口按开赛算：够把「昨晚那场」捞出来，也不会翻出三天前的旧账。
 *
 * @param {Object} opt 同 query（一般传 teams 筛选）
 * @param {number} [hours=24]
 */
function recentFinished(opt, hours) {
  const h = Number(hours) || 24
  const since = Date.now() - h * 3600000
  return query(Object.assign({}, opt, { status: 'finished' }))
    .filter((m) => {
      const t = Date.parse(m.start)
      return Number.isFinite(t) && t >= since
    })
    .slice()
    .reverse()
}

/** 赛事的所有比赛日期（升序去重） */
function datesOf(list) {
  const set = []
  list.forEach((m) => { if (set.indexOf(m.date) === -1) set.push(m.date) })
  return set.sort()
}

/** 每个赛事未来最近一场，用于首页赛事入口 */
function nextMatchByComp() {
  const today = require('./format').todayStr()
  const out = {}
  matches().forEach((m) => {
    if (m.status === 'finished') return
    if (today && m.date < today) return
    if (!out[m.comp] || m.date < out[m.comp].date || (m.date === out[m.comp].date && m.time < out[m.comp].time)) out[m.comp] = m
  })
  return out
}

/** 每个赛事最近结束的一场，赛季间歇时用于兜底展示 */
function lastMatchByComp() {
  const out = {}
  matches().forEach((m) => {
    if (m.status !== 'finished') return
    if (!out[m.comp] || m.date > out[m.comp].date || (m.date === out[m.comp].date && m.time > out[m.comp].time)) out[m.comp] = m
  })
  return out
}

/* ------------------------------------------------------------------ 积分榜 */

/** 全部积分榜：{ [compKey]: table } */
function standingsTables() {
  const tables = (standingsData && standingsData.tables) || {}
  return tables.nba ? { ...tables, nba: nbaNames.payload(tables.nba) } : tables
}

/** 某个赛事的积分榜；没有则返回 null（杯赛、国字号本来就没有排名） */
function standingsOf(compKey) {
  return standingsTables()[compKey] || null
}

/** 哪些赛事有积分榜（按 SPORT_CATS 的展示顺序输出，用于页面切换） */
function standingsKeys() {
  const has = standingsTables()
  const order = []
  categories().forEach((cat) => {
    cat.competitions.forEach((key) => { if (has[key]) order.push(key) })
  })
  return order
}

/**
 * 当前生效的积分榜生成时间（云端优先，回落本地包）。
 * 与赛程的生成时间是两个独立的值，不要混用。
 */
function standingsGeneratedAt() {
  return (standingsData && standingsData.generatedAt) || ''
}

/** 某支球队在积分榜里的那一行 */
function teamStanding(compKey, teamId) {
  const table = standingsOf(compKey)
  if (!table) return null
  const id = String(teamId)
  for (const g of table.groups || []) {
    const hit = (g.rows || []).find((r) => String(r.id) === id)
    if (hit) return Object.assign({ group: g.name || '' }, hit)
  }
  return null
}

/* -------------------------------------------------------- 射手榜 / 助攻榜 */

/** 全部射手榜：{ [compKey]: { season, players[] } } */
function scorersTables() {
  const tables = (scorersData && scorersData.tables) || {}
  const out = {...tables}
  if (tables.nba) out.nba = nbaPlayers.payload(nbaNames.payload(tables.nba))
  footballPlayers.COMPS.forEach(comp => { if (tables[comp]) out[comp] = footballPlayers.payload(tables[comp],comp) })
  return out
}

/** 某个赛事的射手榜/助攻榜数据；没有则返回 null（上游不提供这两个榜） */
function scorersOf(compKey) {
  return scorersTables()[compKey] || null
}

/** 哪些赛事有射手榜（按 SPORT_CATS 的展示顺序输出，用于页面切换） */
function scorersKeys() {
  const has = scorersTables()
  const order = []
  categories().forEach((cat) => {
    cat.competitions.forEach((key) => { if (has[key]) order.push(key) })
  })
  return order
}

/** 当前生效的射手榜生成时间（云端优先，回落本地包） */
function scorersGeneratedAt(compKey) {
  return scorersOf(compKey)?.fetchedAt || (scorersData && scorersData.generatedAt) || ''
}

/**
 * 某个赛事的射手榜 / 助攻榜前 N 名。
 *
 * ⚠️ 数据里**只存一份球员列表**（进球榜 ∪ 助攻榜去重后的并集），
 *    排序是页面按需现算的 —— 所以这里必须自己排，不要指望数据已经是排好的。
 *    并列时用进球数兜底，保证顺序稳定、不会每次渲染都跳。
 *
 * @param {string} compKey
 * @param {'goals'|'assists'} kind
 * @param {number} [n=20]
 */
function scorersTop(compKey, kind, n) {
  const table = scorersOf(compKey)
  if (!table || !Array.isArray(table.players)) return []
  const key = kind === 'assists' ? 'a' : 'g'
  const other = kind === 'assists' ? 'g' : 'a'
  const take = Number(n) || 20
  return table.players
    // 那一项没有数据的人不进这个榜（例如只上了助攻榜、进球数缺失的球员）
    .filter((p) => p && p[key] != null && p[key] > 0)
    .slice()
    .sort((x, y) => (y[key] - x[key]) || ((y[other] || 0) - (x[other] || 0)) || String(x.i).localeCompare(String(y.i)))
    .slice(0, take)
    .map((p, i) => ({
      pos: i + 1,
      id: p.i,
      // 中文名优先，未收录回落英文短名 —— 中英混排是预期内的正常状态
      name: p.z || p.s || '',
      en: p.s || '',
      hasZh: !!p.z,
      team: p.tz || '',
      teamId: p.t || '',
      value: p[key],
      other: p[other] || 0,
      played: p.p == null ? '' : String(p.p),
      jersey: p.j || 0,
    }))
}

/* ------------------------------------------------ 篮球赛季数据榜 */

/**
 * 篮球（NBA / CBA…）的官方赛季数据榜：得分 / 篮板 / 助攻 / 抢断 / 盖帽。
 *
 * ⚠️ 它和足球的射手榜**共用 scorers 这一张表**，靠 `kind === 'leaders'` 区分：
 *    足球那边是 `{ season, players[] }`（一份并集，页面现排），
 *    篮球这边是 `{ kind, season, boards[] }`（上游已经排好序，页面照抄、绝不自己重排）。
 * 老版只读 boards，新增榜放在 extraBoards，避免旧版把三双次数显示成场均。
 */
function leaderBoards(compKey) {
  const table = scorersOf(compKey)
  if (!table || table.kind !== 'leaders' || !Array.isArray(table.boards)) return []
  const extra = compKey === 'nba' && Array.isArray(table.extraBoards) ? table.extraBoards : []
  return table.boards.concat(extra).filter((b) => b && Array.isArray(b.rows) && b.rows.length > 0)
}

/** 篮球数据榜所属的赛季（「2025-26」），用于页面副标题 */
function leaderSeason(compKey) {
  const table = scorersOf(compKey)
  return (table && table.season) || ''
}

/**
 * 某支球队的近期战绩（W/D/L），按时间倒序。
 *
 * ⚠️ 只在本地快照（含云端刷新后的那一份）里算 —— 快照是 ±窗口内的比赛，
 * 所以它表示的是「近期状态」而不是赛季总战绩，页面文案也按这个口径写。
 * 赛季总战绩请以积分榜为准（那份来自官方 / 整赛季自算）。
 */
function teamForm(compKey, teamId, n) {
  const take = Number(n) || 5
  const list = query({ comps: [compKey], status: 'finished', team: { comp: compKey, id: teamId } })
    .slice()
    .reverse()
  return list.slice(0, take).map((m) => {
    const isHome = String(m.home.id) === String(teamId)
    const mine = isHome ? m.home.score : m.away.score
    const theirs = isHome ? m.away.score : m.home.score
    let result = 'U'
    if (typeof mine === 'number' && typeof theirs === 'number') {
      result = mine > theirs ? 'W' : mine < theirs ? 'L' : 'D'
    }
    return {
      result,
      scoreText: typeof mine === 'number' && typeof theirs === 'number' ? `${mine}-${theirs}` : '',
      opponent: isHome ? (m.away.zh || m.away.name) : (m.home.zh || m.home.name),
      isHome,
      date: m.date,
      match: m,
    }
  })
}

/** 某支球队的即将 / 进行中比赛（球队详情页用） */
function teamUpcoming(compKey, teamId, n) {
  const today = require('./format').todayStr()
  const take = Number(n) || 10
  return query({ comps: [compKey], status: ['upcoming', 'live'], team: { comp: compKey, id: teamId } })
    .filter((m) => !today || m.date >= today)
    .slice(0, take)
}

/* ------------------------------------------------------------------ 云端刷新 */

/** 当前数据来源 */
function source() {
  return dataSource
}

/** 当前生效的数据生成时间（云端优先，回落本地包） */
function generatedAt() {
  return dataSource === 'cloud' && meta.generatedAt ? meta.generatedAt : meta.generatedAt || ''
}

/* 为什么是 3 小时：
   GitHub 的定时任务是「尽力而为」，实测实际频率约每 2.5~3 小时一次（并非设定的 15 分钟），
   你关机时更是只能靠它。若阈值仍按 90 分钟算，这条警示就会长期挂在页面上，
   既不准确，也会让用户看麻木、真出问题时反而不当回事。
   所以阈值对齐真实刷新粒度：超过 3 小时没更新，才说明定时任务真的挂了 —— 这时必须明说，
   别让用户误以为看到的是最新结果。 */
const STALE_MS = 180 * 60 * 1000

/**
 * 是否已完成第一次云端探测。
 * 页面用它决定要不要先把位置留出来 —— 见 staleInfo() 的 `pending`。
 */
function settled() {
  return cloudProbed
}

/**
 * 数据是否陈旧
 * @returns {{stale:boolean, minutes:number, pending:boolean}} minutes = 距生成时间过去了多少分钟
 */
function staleInfo() {
  // 🔴 **还没问过云端之前不下结论**。冷启动那一刻手里只有本地包，它的 generatedAt 是
  //    **打包那一刻**，拿它跟现在比必然「陈旧」→ 警告条先闪出来，等云端数据到位再被擦掉。
  //    这个闪烁是纯视觉噪音：数据其实是好的，只是结论下得太早（10-06 用户反馈）。
  //    → pending 期间一律返回 stale:false；refresh() 有结果后才给出真实判断。
  //    ⚠️ 云端真挂了的情况不受影响：那时 refresh() 已经返回（失败也算探测过），
  //       陈旧警告照常显示 —— 这个提示本来的职责就是「定时任务挂了要明说」，不能该报不报。
  if (!cloudProbed) return { stale: false, minutes: 0, pending: true }
  const t = Date.parse(generatedAt() || '')
  if (!t) return { stale: false, minutes: 0, pending: false }
  const diff = Date.now() - t
  if (diff < 0) return { stale: false, minutes: 0, pending: false }
  return { stale: diff > STALE_MS, minutes: Math.round(diff / 60000), pending: false }
}

/**
 * 把云端快照替换进内存（仅在云端比本地包更新时调用）。
 * ⚠️ 传进来的 `snapData` 必须先过 decodeSnapshot —— 云端推的是老格式的扁平数组，
 *    但以后若改推紧凑格式，这里不该再改一次。
 */
function applyCloudSnapshot(snapList, snapMeta) {
  if (snapMeta && snapMeta.tennisEvents) {
    const incomingAt = Date.parse(snapMeta.tennisEvents.generatedAt) || 0
    if (incomingAt >= tennisEventArchiveAt) {
      tennisEventArchive = tennisEvent.mergeRows(tennisEventArchive, tennisEvent.archiveRows(snapMeta.tennisEvents)).map(tennisNames.localizeMatch)
      tennisEventArchiveAt = incomingAt
    }
  }
  // 云端 schedule_cache 当前不含网球转播平台字段，而本地包已按巡回赛/赛事版权标注。
  // 直接用云端记录替换会把所有网球比赛的 broadcast: [] 覆盖进内存，卡片因而隐藏平台名。
  // 保留同一场本地已知的平台信息；云端以后提供非空值时仍以云端为准。
  const bundledBroadcasts = new Map(matches()
    .filter((match) => match && ['atp', 'wta'].includes(match.comp) && Array.isArray(match.broadcast) && match.broadcast.length)
    .map((match) => [match.id, match.broadcast]))
  cache = snapList.map((match) => {
    const localized = Object.assign({}, nbaNames.match(tennisNames.localizeMatch(match)), { _snapshotAt: Date.parse(snapMeta.generatedAt || '') })
    if (localized && ['atp', 'wta'].includes(localized.comp)
      && (!Array.isArray(localized.broadcast) || !localized.broadcast.length)) {
      const bundled = bundledBroadcasts.get(localized.id)
      if (bundled) localized.broadcast = bundled
    }
    return localized
  })
  meta = snapMeta
  if (snapMeta && snapMeta.tennisRankings) {
    const weekly = require('./tennis-rankings').merge(tennisRankings.weekly, snapMeta.tennisRankings.weekly)
    tennisRankings = Object.assign({}, snapMeta.tennisRankings, { weekly })
  }
  dataSource = 'cloud'
  // ⚠️ 云端大表最多落后 15 分钟，而实时小表 60 秒刷一次 ——
  //    换上新快照后必须**立刻**把实时补丁盖回去，否则比分会往回跳。
  applyLive()
  require('./nba-picks').observe(cache)
}

/**
 * 打开即读云端：拉取 schedule_cache(id='latest')，若比本地包更新则替换内存数据。
 * 失败（无网络 / 云服务未就绪 / 云端更旧 / 形状非法）一律回落本地包，绝不抛错。
 * 节流 5 分钟：同一端的多次 onShow 不会反复请求云端。
 * @returns {Promise<{updated:boolean, reason?:string, source:string}>}
 */
async function refresh() {
  // ⚠️ 三个提前返回的出口都要把 cloudProbed 置起来，否则 staleInfo() 会永远停在 pending，
  //    云端真挂了反而不报警告。
  if (!cloudClient.isReady()) {
    cloudProbed = true
    return { updated: false, reason: 'no-cloud', source: dataSource }
  }
  const now = Date.now()
  // 已在刷新中：多个入口（onLaunch / onShow）共享同一次请求
  // （那个请求结束时统一置位，这里不要抢 —— 否则第二个调用者会误判成「已探测完」）
  if (inflight) return inflight
  if (now - lastRefreshAt < THROTTLE_MS) {
    cloudProbed = true
    return { updated: false, reason: 'throttled', source: dataSource }
  }
  lastRefreshAt = now
  inflight = doRefresh().finally(() => {
    inflight = null
    cloudProbed = true
  })
  return inflight
}

/**
 * 积分榜同样打开即读云端。失败 / 云端更旧都沿用本地包，绝不抛错。
 * 与赛程共用一次 refresh 的节流窗口，不额外增加请求压力。
 */
async function refreshStandings() {
  if (!cloudClient.isReady()) return false
  try {
    const { data, error } = await cloudClient.cloud.database
      .from('standings_cache')
      .select('data, generated_at')
      .eq('id', 'latest')
      .maybeSingle()
    if (error || !data || !data.data || !data.data.tables) return false
    const cloudTime = data.data.generatedAt ? Date.parse(data.data.generatedAt) : 0
    const bundleTime = standingsData.generatedAt ? Date.parse(standingsData.generatedAt) : 0
    if (cloudTime <= bundleTime) return false
    standingsData = normalizeStandings(data.data)
    return true
  } catch (err) {
    console.warn('[赛程助手] 云端积分榜读取失败，沿用本地数据', err)
    return false
  }
}

/**
 * 射手榜同样打开即读云端。失败 / 云端更旧都沿用本地包，绝不抛错。
 * 与赛程共用一次 refresh 的节流窗口，不额外增加请求压力。
 */
async function refreshScorers() {
  if (!cloudClient.isReady()) return false
  try {
    const { data, error } = await cloudClient.cloud.database
      .from('scorers_cache')
      .select('data, generated_at')
      .eq('id', 'latest')
      .maybeSingle()
    if (error || !data || !data.data || !data.data.tables) return false
    const cloudTime = data.data.generatedAt ? Date.parse(data.data.generatedAt) : 0
    const bundleTime = scorersData.generatedAt ? Date.parse(scorersData.generatedAt) : 0
    if (cloudTime <= bundleTime) return false
    scorersData = data.data
    return true
  } catch (err) {
    console.warn('[赛程助手] 云端射手榜读取失败，沿用本地数据', err)
    return false
  }
}

/**
 * KPL 选手数据榜（9 张官方榜，tools/kpl-rank.js 推送）。
 *
 * 🔴 这份数据**只在云端**（`kpl_rank` 表），本地包里没有 —— 它刷新频率低（12 小时），
 *    打进包纯属浪费体积。所以云读不到就是没有，页面据此整块隐藏。
 * ⚠️ 与积分榜/射手榜不同，它**没有本地兜底**，别指望离线也能看到。
 */
async function refreshKplRank() {
  if (!cloudClient.isReady()) return false
  try {
    const { data, error } = await cloudClient.cloud.database
      .from('kpl_rank')
      .select('data')
      .eq('id', 'latest')
      .maybeSingle()
    if (error || !data || !data.data || !Array.isArray(data.data.boards)) return false
    kplRankData = data.data
    return true
  } catch (err) {
    console.warn('[赛程助手] 云端 KPL 选手榜读取失败', err)
    return false
  }
}

/** KPL 选手榜生成时间（只在真的有数据时才有值） */
function kplRankGeneratedAt() {
  return (kplRankData && kplRankData.generatedAt) || ''
}

/** 赛季标签（如 KPL2026S3） */
function kplRankSeason() {
  return (kplRankData && kplRankData.season) || ''
}

/**
 * 某一赛事的选手榜（目前只有 KPL 有）。
 * ⚠️ 返回各榜的原始顺序（官方已按 rank 排好），页面不再重排 —— 官方并列第 2 就是并列第 2。
 */
function kplRankBoards(compKey) {
  if (compKey !== 'kpl') return []
  return (kplRankData && kplRankData.boards) || []
}

/**
 * 北京时间（UTC+8）下的 YYYYMMDD —— 与 tools/match-detail.js 归档口径必须一致，
 * 两边算法不同会导致「明明抓到了，页面却读不到」。
 */
function dayStampCN(iso) {
  const d = new Date(new Date(iso).getTime() + 8 * 3600 * 1000)
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`
}

/**
 * 比赛详情（事件时间轴 / 双方近况 / 历史交锋 / 技术统计）。
 *
 * 云端按天分桶存（id = 'd-YYYYMMDD'），这里一次只读 1 行，避免把整表拖下来。
 * ⚠️ 读不到就返回 null，详情页据此把模块整个藏掉 —— 详情是增强内容，
 *    没有它页面照样要能用，绝不能因为拿不到就报错或留白块。
 */
async function matchDetail(match) {
  if (!match || !match.start || !cloudClient.isReady()) return null
  if (worldsArchive.archiveActive() && archiveDetails[match.id] && Date.now() - archiveReadAt < THROTTLE_MS) return archiveDetails[match.id]
  try {
    const { data, error } = await cloudClient.cloud.database
      .from('match_detail')
      .select('payload')
      .eq('id', `d-${dayStampCN(match.start)}`)
      .maybeSingle()
    if (error || !data || !data.payload) return null
    const result = data.payload[match.id] || null
    return match.comp === 'nba' ? nbaPlayers.payload(nbaNames.payload(result)) : footballPlayers.payload(result,match.comp)
  } catch (err) {
    console.warn('[赛程助手] 云端比赛详情读取失败', err)
    return null
  }
}

async function tennisMatchStats(match, options) {
  if (!require('./tennis-scope').allows(match, tennisRankings.weekly)) return null
  if(!match || !['atp','wta'].includes(match.comp) || !match.start)return null
  const teamId='tennis-stats:'+dayStampCN(match.start)
  const hit=rosterCache[`${match.comp}:${teamId}`]
  if (!(options && options.force) && match.status==='finished' && hit
    && Date.now()-hit.t<tennisCadence.FINAL_STATS_MS && hit.v?.matches?.[match.id]?.complete) {
    const stats=require('./tennis-stats').build(hit.v.matches[match.id],match)
    if(stats)return stats
  }
  const payload=await teamRoster(match.comp,teamId,!!(options && options.force))
  return require('./tennis-stats').build(payload && payload.matches && payload.matches[match.id],match)
}

/**
 * 球队名单（含球员档案：位置 / 球衣号 / 年龄 / 国籍 / 身高体重）。
 *
 * 🔴 这份数据**不进代码包**，只在云端（`team_roster` 表，由 `tools/team-roster.js` 推送）。
 *    一支队 27 人 × 几百支球队打进包要 500KB+，包体积红线扛不住。
 *
 * ⚠️ 必须带缓存：球队页的 `onShow` 每次都会 render，没有缓存的话
 *    每次回前台就发一次请求，等于把名单当比分刷。
 *  · 命中缓存直接返回（10 分钟内）
 *  · 同一个 key 的并发请求合并成一个 Promise（onShow 与 render 会同时触发）
 *  · 读不到返回 null，页面据此把整块藏掉 —— 名单是增强内容，没有它页面照样能用
 */
const ROSTER_TTL = 10 * 60 * 1000
const rosterCache = {}
const rosterPending = {}

async function teamRoster(comp, teamId, force) {
  if (!comp || !teamId || !cloudClient.isReady()) return null
  const key = `${comp}:${teamId}`
  const hit = rosterCache[key]
  const statsCache = String(teamId).indexOf('tennis-stats:') === 0
  if (!force && hit && Date.now() - hit.t < (statsCache ? tennisCadence.LIVE_STATS_MS : ROSTER_TTL)) return hit.v
  if (rosterPending[key]) return rosterPending[key]
  rosterPending[key] = (async () => {
    try {
      const { data, error } = await cloudClient.cloud.database
        .from('team_roster')
        .select('payload')
        .eq('id', key)
        .maybeSingle()
      if (error || !data || !data.payload) return statsCache && hit ? hit.v : null
      const payload = comp === 'nba' ? nbaPlayers.payload(nbaNames.payload(data.payload)) : footballPlayers.payload(data.payload,comp)
      rosterCache[key] = { t: Date.now(), v: payload }
      return payload
    } catch (err) {
      console.warn('[赛程助手] 云端球队名单读取失败', err)
      return statsCache && hit ? hit.v : null
    } finally {
      delete rosterPending[key]
    }
  })()
  return rosterPending[key]
}

/**
 * 单个球员档案。球员详情页要它，但**不值得为它再打一张表** ——
 * 名单里已经带了全部档案字段，按 athlete id 从所属队的名单里捞一行即可。
 * ⚠️ 捞不到返回 null（比如这名球员不在当前名册里，或名单还没抓）。
 */
async function playerProfile(comp, teamId, athleteId) {
  const roster = await teamRoster(comp, teamId)
  if (!roster || !roster.players) return null
  const id = String(athleteId)
  const row = roster.players.find((p) => String(p.i) === id)
  if (!row) return null
  return { player: row, team: roster.team, coach: roster.coach, season: roster.season }
}

/**
 * 单个球员在某个赛事射手榜里的那一行（有就给，没有给 null）。
 * 球员详情页用它显示赛季数据 —— **不另抓任何东西**，榜是该赛事唯一的官方数据源。
 * ⚠️ 榜上有名字的才返回：没进榜（0 球 0 助攻）的人本来就不在表里，这是正常的。
 */
function scorerRow(compKey, athleteId) {
  const table = scorersOf(compKey)
  if (!table || !Array.isArray(table.players)) return null
  const id = String(athleteId)
  return table.players.find((p) => p && String(p.i) === id) || null
}

async function doRefresh() {
  try {
    // 并行拉四张表：它们互不依赖，串行只会白白多等两三个 RTT
    const [main] = await Promise.all([refreshSchedule(), refreshStandings(), refreshScorers(), refreshKplRank()])

    // decodeSnapshot 同时吃「扁平数组」和「紧凑对象」，云端换格式时这里不用改
    const list = snapshot.decodeSnapshot(main.data && main.data.data)
    if (main.error || !main.data || !list.length || !main.data.meta) {
      return { updated: false, reason: 'invalid', source: dataSource }
    }
    const cloudTime = main.data.meta.generatedAt ? Date.parse(main.data.meta.generatedAt) : 0
    const bundleTime = meta.generatedAt ? Date.parse(meta.generatedAt) : 0
    // Worlds draw-only writes preserve the full-sync timestamp; accept their own newer revision.
    const drawTime = Date.parse(main.data.meta.worldsRefreshedAt || '') || 0
    const previousDrawTime = Date.parse(meta.worldsRefreshedAt || '') || 0
    if (cloudTime < bundleTime || (cloudTime === bundleTime && drawTime <= previousDrawTime)) {
      return { updated: false, reason: 'not-newer', source: dataSource }
    }
    applyCloudSnapshot(list, main.data.meta)
    return { updated: true, source: 'cloud', generatedAt: main.data.meta.generatedAt }
  } catch (err) {
    console.warn('[赛程助手] 云端赛程读取失败，沿用本地数据', err)
    return { updated: false, reason: 'error', source: dataSource }
  }
}

/** 拉取云端赛程表；任何异常都在内部兜住（返回 error 而不是抛） */
async function refreshSchedule() {
  try {
    return await cloudClient.cloud.database
      .from('schedule_cache')
      .select('data, meta, generated_at')
      .eq('id', 'latest')
      .maybeSingle()
  } catch (err) {
    console.warn('[赛程助手] 云端赛程请求异常', err)
    return { error: err, data: null }
  }
}

module.exports = {
  // 用 getter 暴露 meta：refresh() 换成云端 meta 后，外部读到的也是最新一份
  get meta() { return meta },
  matches,
  categories,
  competitions,
  compMap,
  compOf,
  catOf,
  findMatch,
  tennisEvents,
  tennisEventForMatch,
  tennisEventMatches,
  tennisMatches: tennisEventRows,
  refreshTennisInsights,
  tennisInsightPayload,
  tennisLiveBoard,
  loadWorldsArchive,
  findArchivedMatch,
  query,
  matchHasTeam,
  compsOfTeam,
  teamsOf,
  tennisPlayers,
  tennisRankingBoard,
  tennisTournamentLevel,
  upcoming,
  finished,
  recentFinished,
  datesOf,
  nextMatchByComp,
  lastMatchByComp,
  // 积分榜
  standingsTables,
  standingsOf,
  standingsKeys,
  standingsGeneratedAt,
  teamStanding,
  teamForm,
  teamUpcoming,
  // 射手榜 / 助攻榜
  scorersTables,
  scorersOf,
  scorersKeys,
  scorersGeneratedAt,
  scorersTop,
  scorerRow,
  // 篮球赛季数据榜
  leaderBoards,
  leaderSeason,
  // KPL 选手数据榜
  kplRankBoards,
  kplRankSeason,
  kplRankGeneratedAt,
  matchDetail,
  tennisMatchStats,
  teamRoster,
  playerProfile,
  refresh,
  // 实时比分
  refreshLive,
  hasLive,
  needsLivePoll,
  applyLive,
  source,
  generatedAt,
  settled,
  staleInfo,
}
