/**
 * 排行页（tabBar 第 3 项，2026-10-06 由「积分榜」改名）
 *
 * 数据来自 data/standings.js + data/scorers.js（本地兜底），
 * 云端 standings_cache / scorers_cache 打开即读覆盖。
 *
 * ⚠️ **档位按赛事大类给不同的集合**（2026-10-06 用户定：置灰体验不好，改成按类别给）：
 *    足球 = 积分榜 / 射手榜 / 助攻榜
 *    NBA = 球队排行（战绩及三项场均）+ 球员排行（按上游可用榜单）
 *    电竞 = 积分榜（LoL 各赛区），KPL 额外给「选手榜」，全球总决赛额外给「瑞士轮战绩」
 *    拿不到数据的档位**直接不渲染**，不再置灰 —— 与「空赛事入口隐藏」同一约定。
 *
 * ⚠️ 每一档各自判断可用性，不能「有积分榜就假设有射手榜」（欧协联就没有球员榜）。
 *
 * ⚠️ 「选手榜」是 **KPL 专用**：这份数据只在云端（`kpl_rank` 表，
 *    见 utils/data.js 的 refreshKplRank），本地包里没有兜底。
 *    KPL 官方不给积分榜，所以它是 KPL 在这个页面的唯一入口 ——
 *    同理，赛事列表也不能只由 standingsKeys() 决定，要把有选手榜的赛事并进来。
 *
 * ⚠️ 「瑞士轮战绩」是 **LoL 全球总决赛专用**，而且数据直接在赛程快照里（球队的
 *    `wins` / `losses` 来自上游 `record`），不是一张独立的榜。它填的是电竞最大的那个缺口：
 *    LoL 的 `getStandings` 给不出排名（`rankings` 恒空），所以此前 LoL 赛事在这一页
 *    什么都看不到。数据来自 utils/bracket.js 的 swissGroups()。
 *
 * ⚠️ 这是页面层：新增 / 改动都要发版。
 */
const share = require('../../utils/share')
const data = require('../../utils/data')
const bracket = require('../../utils/bracket')
const fmt = require('../../utils/format')
const poster = require('../../utils/poster')
const competitionOrder = require('../../utils/competition-order')
const rankTabs = require('../../utils/rank-tabs')
const { appInstance } = require('../../utils/app-instance')

/** 射手榜 / 助攻榜各显示多少名。上游每榜给 50 人，这里截前 N —— 再往后参考价值骤降 */
const SCORER_ROWS = 20

/**
 * 档位模板：按**大类**给不同的集合，再逐档按数据可用性过滤。
 *
 * ⚠️ `kind` 决定 WXML 走哪一套模板：
 *    standings 积分榜表 / scorer 足球球员榜 / leader 篮球数据榜 /
 *    players KPL 选手榜 / swiss 瑞士轮战绩分组。
 * ⚠️ 篮球那几张数据榜**不写死在这里** —— 上游给几张就追加几张（见 tierDefs）。
 */
const TIER_PLAN = {
  tennis: [{ key: 'tennis-weekly', label: '单打世界排名', kind: 'tennis' }],
  football: [
    { key: 'standings', label: '积分榜', kind: 'standings' },
    { key: 'goals', label: '射手榜', kind: 'scorer' },
    { key: 'assists', label: '助攻榜', kind: 'scorer' },
  ],
  basketball: [
    // ⚠️ 篮球叫「球队榜」不叫「积分榜」（2026-10-06 用户定）：
    //    NBA / CBA 的排名看的是**胜率**不是积分，写「积分榜」名不副实。
    { key: 'standings', label: '球队榜', kind: 'standings' },
  ],
  esports: [
    { key: 'standings', label: '积分榜', kind: 'standings' },
    { key: 'swiss', label: '瑞士轮战绩', kind: 'swiss' },
  ],
}

const NBA_TEAM = {
  offense: {label:'进攻榜', note:'按场均得分从高到低排列。'},
  defense: {label:'防守榜', note:'按场均失分从低到高排列，失分越少排名越高。'},
  net: {label:'净胜分榜', note:'场均净胜分 =（总得分 − 总失分）÷ 比赛场次。'},
}
const NBA_UNITS = {
  points:'场均得分', rebounds:'场均篮板', assists:'场均助攻', steals:'场均抢断',
  blocks:'场均盖帽', threes:'场均三分命中', tripleDoubles:'三双次数', doubleDoubles:'两双次数',
}

function nbaValid(r) {
  return r.played > 0 && r.scored > 0 && r.conceded > 0
}

function average(total, games) {
  if (!(games > 0 && Number.isFinite(total))) return '—'
  return (Math.sign(total) * Math.round(Math.abs(total) * 10 / games) / 10).toFixed(1)
}

// 合并东西部，用原始分数比较，不能先把两项场均四舍五入再相减。
function nbaTeamTable(table, tier) {
  const rows = (table.groups || []).flatMap(g => g.rows || []).filter(nbaValid)
  const metric = r => tier === 'offense' ? r.scored : tier === 'defense' ? -r.conceded : r.scored-r.conceded
  const compare = (a,b) => metric(b)*a.played - metric(a)*b.played
  rows.sort(compare)
  const columns = [{key:'played',label:'赛'}]
  const scored = {key:'for',label:'场均得'}, allowed = {key:'against',label:'场均失'}
  if (tier === 'net') columns.push(scored, allowed, {key:'margin',label:'场均净胜',strong:true})
  else if (tier === 'offense') columns.push(allowed, {key:'for',label:'场均得分',strong:true})
  else columns.push(scored, {key:'against',label:'场均失分',strong:true})
  let pos = 0
  const ranked = rows.map((row,i) => {
    if (!i || compare(rows[i-1],row)) pos = i+1
    return {...row, pos, zone:null}
  })
  return {columns, groups:[{rows:ranked}], season:table.season}
}

/**
 * 把一行积分榜数据压成 WXML 能直接渲染的形状。
 *
 * 列是「合并式」的（胜/平/负 一个格子、进/失 一个格子），宽度让给队名 ——
 * 2026-10-02 用户反馈 8 列平铺时队名被折叠成两个字，体验差。
 * 这里的 key 必须与 tools/standings.js 的 COLUMNS 配套。
 */
function renderRow(row, columns, compKey, prevRow, leader) {
  const cells = columns.map((col) => {
    switch (col.key) {
      case 'played':
        return String(row.played == null ? 0 : row.played)
      case 'wdl':
        return row.draws == null
          ? `${row.wins || 0}/${row.losses || 0}`
          : `${row.wins || 0}/${row.draws || 0}/${row.losses || 0}`
      case 'gb':
        if (row === leader || !(row.played > 0 && leader.played > 0) ||
            ![leader.wins, leader.losses, row.wins, row.losses].every(Number.isInteger)) return '—'
        return String(((leader.wins - row.wins) + (row.losses - leader.losses)) / 2)
      case 'goals':
        return `${row.scored || 0}/${row.conceded || 0}`
      case 'for': return average(row.scored,row.played)
      case 'against': return average(row.conceded,row.played)
      case 'margin': {
        const v = average(row.scored-row.conceded,row.played)
        return Number(v)>0 ? '+'+v : v
      }
      case 'pts':
        return row.pts == null ? '—' : String(row.pts)
      case 'winPct':
        return typeof row.winPct === 'number' ? `${(row.winPct * 100).toFixed(1)}%` : '—'
      default:
        return '—'
    }
  })

  const z = row.zone || null
  return {
    id: row.id,
    comp: compKey,
    pos: row.pos,
    name: row.zh || row.name,
    abbr: row.abbr || '',
    cells,
    zoneLabel: z ? z.label : '',
    zoneColor: z ? z.color : '',
    zoneBg: z ? z.bg : '',
    // 区块标签只画在色带的第一行上，避免每一行都挂一个
    zoneFirst: !!z && (!prevRow || !prevRow.zone || prevRow.zone.label !== z.label),
  }
}

/**
 * 构造 KPL 选手数据榜的渲染数据。
 *
 * ⚠️ 数值不要自己换算单位：这里只是加千分位，原始单位由官方给的是什么就是什么
 *    （团战输出是原始伤害 619020，KPL App 也是这么显示的，别擅自改成「62万」）。
 * ⚠️ 名次**照抄官方 rank**：并列第 2 就是两条都写 2，不自己补 3。
 */
function buildBoards(compKey) {
  return data.kplRankBoards(compKey).map((b) => ({
    key: b.key,
    name: b.name,
    rows: (b.rows || []).map((r) => ({
      rank: r.rank,
      num: fmtNum(r.num),
      name: r.name,
      avatar: r.av || '',
      // 头像加载失败时用选手名最后一个字兜底（队名可能不是汉字，取 id 也难看）
      initial: String(r.name || '').replace(/^.*[.]/, '').slice(0, 1) || '?',
    })),
  }))
}

/**
 * 构造篮球球员榜。三双、两双为赛季累计，其他指标为场均。
 *
 * ⚠️ 名次**照抄官方 pos**：排序是上游按该项场均排好的，自己重排就是造假。
 */
function buildLeaderRows(compKey, tier) {
  const board = data.leaderBoards(compKey).find((b) => b.key === tier)
  if (!board) return []
  return (board.rows || []).map((r, i) => ({
    pos: r.pos || i + 1,
    id: r.i,
    name: r.z || r.s || r.n || '',
    en: r.s || '',
    hasZh: !!r.z,
    value: tier === 'tripleDoubles' || tier === 'doubleDoubles' ? r.v+' 次' : fmtAvg(r.v),
  }))
}

/** 场均数值：一位小数。非数字一律回空串，别把 NaN 画到界面上 */
function fmtAvg(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n.toFixed(1) : ''
}

/** 千分位，纯为了好看；NaN / null 一律回空串，别把 undefined 画到界面上 */
function fmtNum(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return ''
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/**
 * 每一档读的是**不同的生成时间**（各张表各自独立同步）：
 * 选手榜根本不在本地包里，用 standings/scorers 的时间会被误报成「几分钟前更新」；
 * 瑞士轮战绩更特殊 —— 它不走任何榜，直接来自**赛程快照**，所以用赛程的生成时间。
 */
function pickUpdatedAt(tier) {
  if (tier === 'standings' || NBA_TEAM[tier]) return data.standingsGeneratedAt()
  if (tier === 'players') return data.kplRankGeneratedAt()
  if (tier === 'swiss') return data.generatedAt()
  return data.scorersGeneratedAt()
}

/** MM-DD HH:mm（本地时区），与赛程页同一口径 */
function timeLabel(iso) {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const d = new Date(t)
  return `${fmt.pad(d.getMonth() + 1)}-${fmt.pad(d.getDate())} ${fmt.pad(d.getHours())}:${fmt.pad(d.getMinutes())}`
}

Page({
  data: {
    comps: [],
    compSortRows: [],
    showCompSort: false,
    compSortDragIndex: -1,
    compSortDragOffset: 0,
    tennisChinaOnly: false,
    tennisMode: 'live',
    tennisDisplayMode: 'weekly',
    activeComp: '',
    chipAnchor: '',
    /** swiper 当前页 —— 与 activeComp 同步，横滑内容区时由 bindchange 反推 */
    swiperIndex: 0,
    /** 每个赛事一屏：{ key, name, columns, groups, ... } */
    slides: [],
    /** 各赛事内容区自己的竖向滚动位置，点标签时把目标重置回顶部 */
    slideTop: {},
    /** 当前档位 key：standings / goals / assists / players / 篮球榜 id */
    tier: 'standings',
    /** 当前档位的渲染方式：standings | scorer | leader | players */
    tierKind: 'standings',
    /** 当前档位的中文名（分享标题 / 列头用） */
    tierLabel: '积分榜',
    /** 该赛事**真正有内容**的档位（随 activeComp 变）；没有的档位不出现 */
    tiers: [],
    nbaTeamTabs: [],
    nbaPlayerTabs: [],
    /** 当前档位的榜单行（射手榜 / 助攻榜），积分榜档为空数组 */
    rankRows: [],
    /** 当前档位的瑞士轮战绩分组（只有全球总决赛这类赛事有），其余为空数组 */
    swiss: [],
    swissTeams: 0,
    // 以下是当前激活赛事的镜像，供分享标题等使用
    columns: [],
    groups: [],
    season: '',
    compName: '',
    updatedAt: '',
    source: '',
    emptyReason: '',
    totalTeams: 0,
    legend: [],
    /** 转发卡图：onShareAppMessage 是同步的，必须提前画好存这里 */
    shareImage: '',
  },

  onLoad(query) {
    // 只保留当前 ±1 屏的内容，其他屏仅传导航占位，避免切遍后累积全部榜单。
    // ⚠️ query.comp 只在「分享卡片冷启动」这条路上有值。
    //    站内跳转**走不到这里** —— 积分榜是 tabBar 页面，只能 wx.switchTab，
    //    而 switchTab 不支持带 query，参数靠 globalData.pendingComp 交接（见 onShow）。
    //    同理 query.tier：分享出去的射手榜，点开要直接落在射手榜档。
    const keys = this.compKeys()
    const wanted = query && query.comp ? decodeURIComponent(query.comp) : ''
    const activeComp = keys.indexOf(wanted) > -1 ? wanted : (keys[0] || '')
    const requested = query && query.tier ? decodeURIComponent(query.tier) : ''
    const tier = this.resolveTier(activeComp, requested)
    // 首次打开分享时，包内的旧快照可能尚无这张榜。云端返回后仅恢复一次。
    if (activeComp === 'nba' && requested !== tier && NBA_UNITS[requested]) this.pendingNbaTier = requested
    this.setData({
      activeComp,
      tier,
      tennisChinaOnly: !!(query && query.scope === 'china'),
      tennisMode: query && query.mode === 'weekly' ? 'weekly' : 'live',
      comps: keys.map((k) => {
        const c = data.compOf(k)
        return { key: k, name: c.name, accent: c.accent, cat:c.cat }
      }),
    })
    this.render()
  },

  onShow() {
    this.visible = true
    // 从别的页面点了某个赛事进来（首页 / 赛程页 / 详情页 / 球队页 → pendingComp）
    //
    // ⚠️ 必须**无条件清空**这个槽位：它和赛程页共用同一个 globalData.pendingComp。
    //    以前只在「确实要切赛事」时才清，于是「点当前赛事」这种情况会把值留在槽里，
    //    等用户切回赛程 tab 时被赛程页的 onShow 误当成新指令，赛程莫名其妙跳到别处。
    const app = appInstance()
    const pending = app.globalData.pendingComp
    if (pending) {
      this.pendingNbaTier = ''
      app.globalData.pendingComp = ''
      // ⚠️ 不能只认有积分榜的赛事：KPL 只有选手榜，但它同样在榜单列表里
      if (this.compKeys().indexOf(pending) > -1 && pending !== this.data.activeComp) {
        this.setData({ activeComp: pending, slideTop: this.topAt(pending) })
      }
    }
    this.render()
    data.refresh().then((r) => {
      const wanted = this.pendingNbaTier
      this.pendingNbaTier = ''
      if (wanted && this.data.activeComp === 'nba' && this.tierAvailable('nba',wanted)) {
        this.setData({tier:wanted}, () => this.render())
      } else if (r.updated) this.render()
    })
  },

  onHide() { this.visible=false; if(this.tennisTimer)clearInterval(this.tennisTimer); this.tennisTimer=null },
  onUnload() { this.onHide() },
  syncTennisPoll() {
    if (!this.visible || data.catOf(this.data.activeComp) !== 'tennis') {
      if(this.tennisTimer)clearInterval(this.tennisTimer);this.tennisTimer=null;return
    }
    if (!this.tennisTimer && typeof data.refreshTennisInsights === 'function') {
      const refresh = () => data.refreshTennisInsights().then(changed => { if (changed && this.visible && data.catOf(this.data.activeComp) === 'tennis') this.render() })
      this.tennisTimer = setInterval(refresh, require('../../utils/tennis-refresh').POINTS_MS)
      refresh()
    }
  },

  /**
   * 下拉刷新。
   * 🔴 `rank.json` 一直开着 `enablePullDownRefresh`，但这个方法**从来没实现过** ——
   *    用户下拉是有手势和反馈的，内容却纹丝不动，看起来像卡住了（2026-10-08 修）。
   * ⚠️ 必须 `wx.stopPullDownRefresh()`：不调用的话下拉的转圈会一直停在那儿不收起。
   */
  onPullDownRefresh() {
    Promise.all([data.refresh(), data.catOf(this.data.activeComp) === 'tennis' && typeof data.refreshTennisInsights === 'function' ? data.refreshTennisInsights(true) : Promise.resolve(false)])
      .then(() => { this.render() })
      .catch(() => {})
      .then(() => wx.stopPullDownRefresh())
  },

  /**
   * 某个赛事**实际有哪几档**。
   *
   * 先按大类取模板，再逐档验数据 —— 拿不到内容的档位**根本不进这个数组**
   * （2026-10-06 用户：置灰体验不好，改成按类别给，没有的就不出现）。
   */
  tierDefs(key) {
    const cat = data.catOf(key)
    const plan = (TIER_PLAN[cat] || TIER_PLAN.football).slice()
    if (cat === 'basketball') {
      const table = data.standingsOf(key)
      const tabs = []
      if (table) {
        tabs.push(key === 'nba' ? {key:'standings',label:'战绩榜',kind:'standings'} : plan[0])
        if (key === 'nba' && (table.groups || []).some(g => (g.rows || []).some(nbaValid))) {
          for (const [id,def] of Object.entries(NBA_TEAM)) {
            tabs.push({key:id,label:def.label,kind:'standings'})
          }
        }
      }
      // leaderBoards 已过滤空榜，不必再为每个标签重复读取整份快照。
      return tabs.concat(data.leaderBoards(key).map(b => ({key:b.key,label:b.name,kind:'leader'})))
    } else if (key === 'kpl') {
      plan.push({ key: 'players', label: '选手榜', kind: 'players' })
    }
    return plan.filter((t) => this.tierAvailable(key, t.key))
  },

  /**
   * 瑞士轮战绩索引：一次遍历把**所有**赛事的瑞士轮分组都算出来。
   *
   * ⚠️ 单独建索引而不是按需算：tierAvailable 在 tierDefs / compKeys /
   *    resolveTier 里会被反复调到，每次都去 query 一遍全量赛程（两千多场）纯属浪费。
   * 🔴 每次 render 都要作废 —— 云端刷新后赛程换了，索引必须跟着换。
   */
  swissIndex() {
    if (!this._swiss) {
      const byComp = {}
      data.matches().forEach((m) => {
        if (!byComp[m.comp]) byComp[m.comp] = []
        byComp[m.comp].push(m)
      })
      const out = {}
      Object.keys(byComp).forEach((k) => {
        const g = bracket.swissGroups(byComp[k], data.compOf(k).name)
        if (g.length) out[k] = g
      })
      this._swiss = out
    }
    return this._swiss
  },

  /** 某个赛事的瑞士轮分组（没有就空数组，页面据此不出这一档） */
  swissOf(key) {
    return this.swissIndex()[key] || []
  },

  /**
   * 某一档有没有内容。判定只看**数据本身**：
   * 上游不给榜的赛事（欧协联没有球员榜、KPL 没有积分榜）自然就没有那一档。
   */
  tierAvailable(key, tier) {
    if (tier === 'tennis-weekly') {
      const board = (typeof data.tennisLiveBoard === 'function' && data.tennisLiveBoard(key, false)) || data.tennisRankingBoard(key, false)
      return !!board && board.rows.length > 0
    }
    if (tier === 'standings') return !!data.standingsOf(key)
    if (key === 'nba' && NBA_TEAM[tier]) return this.tierDefs(key).some(t => t.key === tier)
    if (tier === 'swiss') return this.swissOf(key).length > 0
    const cat = data.catOf(key)
    // ⚠️ goals / assists 只在**足球**语境下是「射手榜 / 助攻榜」；
    //    篮球的「助攻榜」是数据榜里的一张（key 同样是 assists），
    //    不先看大类就会被足球那条分支吃掉，篮球白白少一档。
    if (cat === 'football') {
      if (tier === 'goals') return data.scorersTop(key, 'goals', 1).length > 0
      if (tier === 'assists') return data.scorersTop(key, 'assists', 1).length > 0
    }
    if (tier === 'players') return data.kplRankBoards(key).length > 0
    // 剩下的都是篮球数据榜（key 就是上游给的榜 id）
    return data.leaderBoards(key).some((b) => b.key === tier)
  },

  /** 换赛事时把档位收敛到该赛事真正有的那几档；一档都没有就回到积分榜 */
  resolveTier(key, want) {
    const defs = this.tierDefs(key)
    if (!defs.length) return 'standings'
    if (want && defs.some((d) => d.key === want)) return want
    return defs[0].key
  },

  /** 当前档位的渲染方式（WXML 据此选模板） */
  tierKindOf(key, tier) {
    const hit = this.tierDefs(key).find((d) => d.key === tier)
    return hit ? hit.kind : 'standings'
  },

  /** 当前档位的中文名（分享标题用；档位已不存在时回落「排行榜」） */
  tierLabelOf(key, tier) {
    const hit = this.tierDefs(key).find((d) => d.key === tier)
    return hit ? hit.label : '排行榜'
  },

  /**
   * 这个页面要展示哪些赛事。
   * ⚠️ **不能只算 standingsKeys()** —— KPL 官方没有积分榜/射手榜，
   *    但它有选手榜；只用积分榜的名单会把 KPL 整个挡在门外。
   *    同理，LoL 各赛区官方给不出排名（`getStandings` 的 `rankings` 恒空），
   *    全球总决赛只有「瑞士轮战绩」这一档 —— 它也必须进名单，否则 LoL 在这一页永远缺席。
   */
  compKeys() {
    const has = data.standingsTables()
    const swiss = this.swissIndex()
    const eligible = new Set()
    data.categories().forEach((cat) => {
      ;(cat.competitions || []).forEach((key) => {
        // 四种榜任意一种有内容，这个赛事才值得进来
        if (has[key] || data.kplRankBoards(key).length || data.leaderBoards(key).length || swiss[key]
          || (cat.key === 'tennis' && this.tierAvailable(key, 'tennis-weekly'))) eligible.add(key)
      })
    })
    return competitionOrder.orderKeys(Array.from(eligible), data.categories())
  },

  /** 排行榜与赛程页共用完整的跨类别赛事顺序设置 */
  onCompSortOpen() {
    const categories = data.categories()
    const compMap = data.compMap()
    const categoryNames = Object.fromEntries(categories.map((category) => [category.key, category.name]))
    const rows = competitionOrder.getOrder(categories).map((key) => ({
      ...compMap[key],
      categoryName: categoryNames[(compMap[key] || {}).cat] || '',
    })).filter((comp) => comp.key)
    this.setData({ compSortRows: rows, showCompSort: true, compSortDragIndex: -1, compSortDragOffset: 0 })
  },

  onCompSortClose() {
    this._compSortDrag = null
    this.setData({ showCompSort: false, compSortDragIndex: -1, compSortDragOffset: 0 })
  },

  stopCompSortTap() {},

  onCompSortMove(e) {
    const index = Number(e.currentTarget.dataset.index)
    const direction = Number(e.currentTarget.dataset.direction)
    const nextIndex = index + direction
    const rows = competitionOrder.moveItem(this.data.compSortRows, index, nextIndex)
    if (rows.every((row, i) => row.key === this.data.compSortRows[i].key)) return
    if (!competitionOrder.setOrder(rows.map((comp) => comp.key))) {
      console.warn('[赛程助手] 保存赛事顺序失败')
    }
    this.setData({ compSortRows: rows }, () => this.render())
  },

  onCompSortPin(e) {
    const index = Number(e.currentTarget.dataset.index)
    const rows = competitionOrder.moveToFront(this.data.compSortRows, index)
    if (rows.every((row, i) => row.key === this.data.compSortRows[i].key)) return
    if (!competitionOrder.setOrder(rows.map((comp) => comp.key))) console.warn('[赛程助手] 保存赛事顺序失败')
    this.setData({ compSortRows: rows }, () => this.render())
  },

  onCompSortDragStart(e) {
    const index = Number(e.currentTarget.dataset.index)
    const rows = this.data.compSortRows || []
    const touch = (e.touches || [])[0]
    if (!Number.isInteger(index) || index < 0 || index >= rows.length || !touch) return
    this._compSortDrag = { startIndex: index, startY: touch.clientY, rows: rows.slice() }
    this.setData({ compSortDragIndex: index, compSortDragOffset: 0 })
  },

  onCompSortDragMove(e) {
    const drag = this._compSortDrag
    const touch = (e.touches || [])[0]
    if (!drag || !touch) return
    const width = (wx.getSystemInfoSync().windowWidth || 375)
    const rowHeight = width * 84 / 750
    const delta = touch.clientY - drag.startY
    const offset = Math.round(delta / rowHeight)
    const target = Math.max(0, Math.min(drag.rows.length - 1, drag.startIndex + offset))
    const rows = competitionOrder.moveItem(drag.rows, drag.startIndex, target)
    this._compSortDrag.target = target
    this.setData({ compSortRows: rows, compSortDragIndex: target, compSortDragOffset: delta - (target - drag.startIndex) * rowHeight })
  },

  onCompSortDragEnd() {
    const drag = this._compSortDrag
    if (!drag) return
    this._compSortDrag = null
    const rows = this.data.compSortRows.slice()
    if (rows.some((row, i) => row.key !== drag.rows[i].key)
      && !competitionOrder.setOrder(rows.map((comp) => comp.key))) console.warn('[赛程助手] 保存赛事顺序失败')
    this.setData({ compSortRows: rows, compSortDragIndex: -1, compSortDragOffset: 0 }, () => this.render())
  },

  onCompSortReset() {
    const categories = data.categories()
    if (!competitionOrder.resetOrder(categories)) console.warn('[赛程助手] 恢复赛事默认顺序失败')
    this.onCompSortOpen()
    this.render()
  },

  /**
   * 顶部分段控件。
   * ⚠️ 只放**真的有内容**的档位 —— 没有的档位不再置灰占位（2026-10-06 用户反馈：
   *    三个档位里两个是灰的，看着像坏了）。只剩一档时整条隐藏（见 rank.wxml）。
   */
  tierState(key) {
    return this.tierDefs(key)
  },

  /** 把某个赛事的内容区滚动位置归零（点标签进来时，从第 1 名开始看） */
  topAt(key) {
    const st = Object.assign({}, this.data.slideTop)
    st[key] = 0
    return st
  },

  indexOfKey(key) {
    const comps = this.data.comps || []
    for (let i = 0; i < comps.length; i += 1) {
      if (comps[i].key === key) return i
    }
    return -1
  },

  /** 构造一个赛事的整屏数据。tier 传进来是为了让每一屏自己就知道该渲染哪张榜 */
  buildSlide(key, index, curIdx, tier) {
    const name = data.compOf(key).name
    const near = Math.abs(index - curIdx) <= 1
    const visible = near
    if (!visible) return {key, name, index, visible:false, empty:true,
      columns:[], groups:[], legend:[], totalTeams:0, season:'',
      goals:[], assists:[], rankRows:[], boards:[], swiss:[], swissTeams:0,
      scrollTop:this.data.slideTop[key] || 0}

    if (data.catOf(key) === 'tennis') {
      const live = this.data.tennisMode === 'live' && typeof data.tennisLiveBoard === 'function'
      const liveBoard = live ? data.tennisLiveBoard(key, this.data.tennisChinaOnly) : null
      const board = liveBoard || { ...(data.tennisRankingBoard(key, this.data.tennisChinaOnly) || { rows: [] }), mode:'weekly',label:'正式周榜' }
      const china = liveBoard ? data.tennisLiveBoard(key, true) : data.tennisRankingBoard(key, true)
      return { key, name, index, visible, rankRows: board.rows, tennis: board, tennisChinaCount: china ? china.rows.length : 0,
        columns: [], groups: [], legend: [], totalTeams: 0, season: '',
        goals: [], assists: [], boards: [], swiss: [], swissTeams: 0,
        scrollTop: this.data.slideTop[key] || 0 }
    }
    const goals = data.scorersTop(key, 'goals', SCORER_ROWS)
    const assists = data.scorersTop(key, 'assists', SCORER_ROWS)
    // 每一屏自带当前档位的行数据 —— 这样 WXML 里不必按档位写两套 wx:for，
    // 横滑切屏的那一帧也不会拿错榜（页面级的镜像会晚一拍才同步）
    // ⚠️ 按 **kind** 取行，别按 key：篮球「助攻榜」的 key 也是 assists，
    //    但它属于 leader 而不是 scorer（两个榜结构不同、数据源也不同）。
    const slideKind = (this.tierDefs(key).find((d) => d.key === tier) || {}).kind || 'standings'
    const rankRows = slideKind === 'scorer' ? (tier === 'goals' ? goals : assists)
      : slideKind === 'leader' ? buildLeaderRows(key, tier)
        : []

    // 瑞士轮战绩：只有全球总决赛这类真打过瑞士轮的赛事才有；没有就是空数组
    const swiss = this.swissOf(key)
    const swissTeams = swiss.reduce((n, g) => n + g.teams.length, 0)

    const blank = {
      key, name, index, visible, empty: true,
      columns: [], groups: [], legend: [], rows: 0,
      season: '', totalTeams: 0, scrollTop: this.data.slideTop[key] || 0,
      goals: [], assists: [], rankRows,
      swiss, swissTeams,
      hasGoals: goals.length > 0, hasAssists: assists.length > 0,
      boards: buildBoards(key),
      season: data.kplRankSeason() || '',
    }
    // ⚠️ KPL 这类「只有选手榜」的赛事会走到这里：blank 里已经带好 boards + 赛季，
    //    下面的积分榜代码**不能**再碰（table 是 null，会直接崩）
    const sourceTable = data.standingsOf(key)
    const metric = key === 'nba' && NBA_TEAM[tier]
    const table = metric && sourceTable ? nbaTeamTable(sourceTable,tier) : sourceTable
    if (!table) return blank

    const columns = (table.columns || []).map(col =>
      key === 'nba' && col.key === 'goals' ? { ...col, key: 'gb', label: '胜场差' } : col)
    const groups = (table.groups || []).map((g) => {
      let prev = null
      return {
        name: g.name || '',
        rows: (g.rows || []).map((r) => {
          const view = renderRow(r, columns, key, prev, g.rows[0])
          prev = r
          return view
        }),
      }
    })
    const legend = []
    const seen = {}
    groups.forEach((g) => g.rows.forEach((r) => {
      if (!r.zoneLabel || seen[r.zoneLabel]) return
      seen[r.zoneLabel] = true
      legend.push({ label: r.zoneLabel, color: r.zoneColor })
    }))

    return {
      key, name, index, visible, empty: false,
      metricNote: metric ? metric.note : '',
      columns,
      groups,
      legend,
      // ⚠️ 篮球数据榜有自己的赛季（2025-26），与积分榜那份不是一回事 ——
      //    NBA 积分榜的 season 经常是空的，直接沿用会把「2025-26」吞掉
      season: slideKind === 'leader' ? (data.leaderSeason(key) || table.season || '') : (table.season || ''),
      totalTeams: groups.reduce((n, g) => n + g.rows.length, 0),
      scrollTop: this.data.slideTop[key] || 0,
      // 射手榜 / 助攻榜：两个榜都在这里备好，切档只是换渲染，不重新算数据
      goals,
      assists,
      rankRows,
      swiss,
      swissTeams,
      hasGoals: goals.length > 0,
      hasAssists: assists.length > 0,
      // KPL 选手数据榜（只有该赛事有）
      boards: buildBoards(key),
    }
  },

  render() {
    // 🔴 数据可能刚被云端覆盖过（onShow / 下拉刷新都会走这里）→
    //    瑞士轮索引必须作废重算，否则会拿着旧赛程的组别一直显示。
    this._swiss = null
    const keys = this.compKeys()
    if (!keys.length) {
      this.setData({ comps: [], activeComp: '', slides: [], swiperIndex: 0, groups: [], columns: [], tiers: [], rankRows: [], playerBoards: [], emptyReason: '积分榜数据暂未生成，稍后自动同步' })
      return
    }
    // 排序偏好会在赛程页更新；排行榜常驻在 tab 栈中，切回时 onLoad 不会重跑。
    // 每次渲染都同步顶部标签和内容页，避免标签仍是旧顺序、swiper 已是新顺序。
    const activeComp = keys.indexOf(this.data.activeComp) > -1 ? this.data.activeComp : keys[0]
    const idx = keys.indexOf(activeComp)
    const comps = keys.map((key) => {
      const comp = data.compOf(key)
      return { key, name: comp.name, accent: comp.accent, cat:comp.cat }
    })
    // 数据可能在刷新后变化：档位要按最新数据再收敛一次，避免停在一个已经没内容的档
    const tier = this.resolveTier(activeComp, this.data.tier)
    const tiers = this.tierState(activeComp)
    const nbaTabs = activeComp === 'nba' ? tiers : []
    const slides = keys.map((k, i) => this.buildSlide(k, i, idx, tier))
    const cur = slides[idx] || { name: '', columns: [], groups: [], legend: [], totalTeams: 0, season: '', goals: [], assists: [], rankRows: [], boards: [], swiss: [], swissTeams: 0 }

    this.setData({
      comps,
      activeComp,
      // 仅供 WXML 的 scroll-into-view 定位；双向切换均按选中项重新计算，不依赖旧锚点。
      chipAnchor: rankTabs.anchor(keys, activeComp),
      slides,
      swiperIndex: idx,
      emptyReason: '',
      tier,
      // WXML 按 kind 选模板（standings / scorer / leader / players / swiss）
      tierKind: this.tierKindOf(activeComp, tier),
      tierLabel: this.tierLabelOf(activeComp, tier),
      tiers,
      nbaTeamTabs: nbaTabs.filter(t => t.kind === 'standings'),
      nbaPlayerTabs: nbaTabs.filter(t => t.kind === 'leader'),
      leaderUnit: activeComp === 'nba' ? NBA_UNITS[tier] || '场均' : '场均',
      rankRows: cur.rankRows || [],
      tennisDisplayMode: cur.tennis && cur.tennis.mode || 'weekly',
      boards: cur.boards || [],
      // 激活赛事的镜像，供分享标题 / 冒烟断言使用
      compName: cur.name,
      columns: cur.columns,
      groups: cur.groups,
      legend: cur.legend,
      season: cur.season,
      totalTeams: cur.totalTeams,
      swiss: cur.swiss || [],
      swissTeams: cur.swissTeams || 0,
      updatedAt: timeLabel(cur.tennis ? cur.tennis.fetchedAt : ['scorer','leader'].includes(this.tierKindOf(activeComp,tier))
        ? data.scorersGeneratedAt(activeComp) : pickUpdatedAt(tier)),
      source: data.source() === 'cloud' ? '云端' : '本地',
    }, () => {
      this.buildShareImage()
    })
    this.syncTennisPoll()
  },

  /**
   * 转发卡图：画「赛事 + 榜名 + Top5」。
   * 必须提前画 —— onShareAppMessage 是同步的，等分享时再画来不及。
   */
  async buildShareImage() {
    const ticket = this.shareTicket = (this.shareTicket || 0) + 1
    if (this.data.shareImage) this.setData({shareImage:''})
    const rows = this.shareRows()
    if (!rows.length) return
    const img = await poster.build(this, 'share-canvas', 'rank', {
      comp: this.data.compName || '',
      boardName: (this.data.tierLabel || '排行榜') + (this.data.tierKind === 'tennis' ? (this.data.tennisDisplayMode === 'live' ? ' · 实时估算' : ' · 正式周榜') : '') + (this.data.tierKind === 'tennis' && this.data.tennisChinaOnly ? ' · 中国选手' : ''),
      rows,
      accent: (data.compOf(this.data.activeComp) || {}).accent || '#2E7CF6',
    })
    if (img && this.shareTicket === ticket) this.setData({ shareImage: img })
  },

  /**
   * 按当前档位取 Top5，统一成 { pos, name, val }。
   * ⚠️ 五种档位的行结构不一样：积分榜是 cells 数组（按列取），
   *    射手/助攻榜是 value，KPL 选手榜是 num + rank，瑞士轮战绩是「分组」。
   */
  shareRows() {
    const tk = this.data.tierKind
    if (tk === 'standings') {
      const g = (this.data.groups || [])[0]
      const rows = (g && g.rows) || []
      const cols = this.data.columns || []
      // 主数值列 = strong 那列（积分），取不到就用最后一列
      let ci = -1
      cols.forEach((c, i) => { if (c.strong) ci = i })
      if (ci < 0) ci = Math.max(cols.length - 1, 0)
      return rows.slice(0, 5).map((r) => ({ pos: r.pos, name: r.name, val: (r.cells || [])[ci] || '' }))
    }
    if (tk === 'players') {
      const b = (this.data.boards || [])[0]
      return ((b && b.rows) || []).slice(0, 5).map((r) => ({ pos: r.rank, name: r.name, val: r.num }))
    }
    if (tk === 'swiss') {
      // 🔴 瑞士轮**没有名次**（同战绩内官方不排序），所以 pos 位放的是战绩
      //    —— 真放 1/2/3 就是编造名次，而 drawRank 对空 pos 会自动补行号，
      //    所以这里必须显式塞战绩进去，不能留空。
      const flat = []
      ;(this.data.swiss || []).forEach((g) => {
        g.teams.forEach((t) => flat.push({ pos: g.key, name: t.name, val: '' }))
      })
      return flat.slice(0, 5)
    }
    // scorer（足球射手/助攻）与 leader（篮球数据榜）都是 { pos, name, value }
    return (this.data.rankRows || []).slice(0, 5).map((r) => ({
      pos: r.pos,
      name: r.name,
      val: r.value == null ? '' : r.value,
    }))
  },

  /**
   * 点分段控件 → 切档。
   * ⚠️ 置灰的档位已经不存在了（没数据的档位压根不渲染），
   *    这里只挡「该赛事其实没有这一档」的越界调用。
   */
  onTierTap(e) {
    this.pendingNbaTier = ''
    const key = e.currentTarget.dataset.key
    if (!key || key === this.data.tier) return
    if (!this.tierAvailable(this.data.activeComp, key)) return
    this.setData({ tier: key, slideTop: this.topAt(this.data.activeComp) }, () => this.render())
  },

  /**
   * 点顶部赛事标签 → 切换内容区。
   * ⚠️ 只有「点击」才切换：标签区自己横滑不联动（与主流产品一致）。
   */
  onCompTap(e) {
    this.pendingNbaTier = ''
    const key = e.currentTarget.dataset.key
    if (!key || key === this.data.activeComp) return
    this.setData({
      activeComp: key,
      tier: this.resolveTier(key, this.data.tier),
      swiperIndex: this.indexOfKey(key),
      slideTop: this.topAt(key),
    }, () => this.render())
  },

  /** 内容区横滑 → 换赛事；顶部标签超过第三个位置才推进。 */
  onSwiperChange(e) {
    const idx = e && e.detail && typeof e.detail.current === 'number' ? e.detail.current : -1
    const slides = this.data.slides || []
    const key = (slides[idx] || {}).key || (this.data.comps[idx] || {}).key
    if (!key || key === this.data.activeComp) return
    // 横滑不重置滚动位置：滑回来还在刚才那一行，符合直觉
    this.pendingNbaTier = ''
    this.setData({ activeComp: key, tier: this.resolveTier(key, this.data.tier) }, () => this.render())
  },

  /**
   * 点一行 → 球队详情页。
   * ⚠️ 球队行才有 comp+id；射手榜的行是**球员**，没有球员详情页，
   *    所以这里跟着球队 id 走：射手榜一行点了就去他所在的球队。
   */
  onTennisScopeTap(e) {
    this.setData({ tennisChinaOnly: e.currentTarget.dataset.scope === 'china' }, () => this.render())
  },

  onTennisModeTap(e) {
    const mode = e.currentTarget.dataset.mode
      if(!['live','weekly'].includes(mode))return
    this.setData({tennisMode:mode},()=>this.render())
  },

  onTennisRowTap(e) {
    const row = (this.data.rankRows || []).find(r => r.id === e.currentTarget.dataset.id)
    if (!row) return
    wx.navigateTo({url:require('../../utils/tennis-insights').profileUrl(this.data.activeComp,{...row,name:row.en})})
  },

  onRowTap(e) {
    const id = e.currentTarget.dataset.id
    if (!id || String(id) === 'TBD') return
    wx.navigateTo({
      url: `/pages/team/team?comp=${encodeURIComponent(this.data.activeComp)}&id=${encodeURIComponent(String(id))}`,
      fail() {
        wx.showToast({ title: '暂时打不开球队页', icon: 'none' })
      },
    })
  },

  goSchedule() {
    wx.switchTab({ url: '/pages/schedule/schedule' })
  },

  onShareAppMessage() {
    const name = this.data.compName
    const tierLabel = this.tierLabelOf(this.data.activeComp, this.data.tier) + (this.data.tierKind === 'tennis' && this.data.tennisChinaOnly ? ' · 中国选手' : '')
    return share.message({
      title: name ? `${name}${tierLabel}${this.data.tierKind === 'tennis' ? (this.data.tennisDisplayMode === 'live' ? ' · 实时估算' : ' · 正式周榜') : ' · 闪现赛程助手'}` : `闪现赛程助手 · 各赛事${tierLabel}`,
      path: this.data.activeComp
        ? `/pages/rank/rank?comp=${encodeURIComponent(this.data.activeComp)}&tier=${encodeURIComponent(this.data.tier)}${this.data.tierKind === 'tennis' ? '&mode='+this.data.tennisMode : ''}${this.data.tierKind === 'tennis' && this.data.tennisChinaOnly ? '&scope=china' : ''}`
        : '/pages/rank/rank',
      imageUrl: this.data.shareImage,
    })
  },

  onShareTimeline() {
    const name = this.data.compName
    const tierLabel = this.tierLabelOf(this.data.activeComp, this.data.tier) + (this.data.tierKind === 'tennis' && this.data.tennisChinaOnly ? ' · 中国选手' : '')
    return share.timeline({
      title: name ? `${name}${tierLabel}${this.data.tierKind === 'tennis' ? (this.data.tennisDisplayMode === 'live' ? ' · 实时估算' : ' · 正式周榜') : '实时更新'}` : `各赛事${tierLabel}实时更新`,
      query: this.data.activeComp
        ? `comp=${encodeURIComponent(this.data.activeComp)}&tier=${encodeURIComponent(this.data.tier)}${this.data.tierKind === 'tennis' ? '&mode='+this.data.tennisMode : ''}${this.data.tierKind === 'tennis' && this.data.tennisChinaOnly ? '&scope=china' : ''}`
        : '',
      imageUrl: this.data.shareImage,
    })
  },
})
