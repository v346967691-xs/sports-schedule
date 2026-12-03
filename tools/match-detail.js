#!/usr/bin/env node
/**
 * 比赛详情抓取：一次 ESPN summary 请求，抽出五个模块
 *
 *   ① 事件时间轴  keyEvents    —— 进球 / 点球 / 红黄牌 / 换人，带分钟与文字描述
 *   ② 双方近况    lastFiveGames —— 两队各自最近 5 场（主客、比分、胜负）
 *   ③ 历史交锋    seasonseries  —— 近 5 次交手与总战绩
 *   ④ 技术统计    boxscore     —— 控球率 / 射门 / 射正 / 角球 / 犯规 / 传球成功率
 *   ⑤ 首发阵容    rosters      —— 两队首发 11 人 + 替补席（号码 / 位置），仅足球
 *
 * 用法：node tools/match-detail.js [--force] [--status-json=<path>]
 *   --force  连已结束的比赛也重抓一次。平常常规运行**不需要**它（已结束的抓一次就够）；
 *   --status-json=<path>
 *            用一份 `{id: {status, hs, as}}` 覆盖 `data/matches.js` 里的旧状态。
 *            供 cloud-sync 的「详情快通道」使用 —— 那时本地快照最多是 97 分钟前的，
 *            刚完赛的比赛在里头还是 live/upcoming，needsFetch 会走错分支。
 *            改过 SCHEMA 或想一次性把「阵容球员池」补齐时才用。
 * * ⚠️ 三个硬约束（改这个文件前先读）：
 *   1. **小程序不能直连 ESPN**，必须由本脚本预抓、抽取字段后落云表；
 *      绝不能把原文存下来 —— 单场 390KB，上千场会直接把云表和流量打爆。
 *   2. **必须增量抓**。已结束的比赛抓一次就够（事件不会变），只有进行中的
 *      场次需要每班重抓（比分在变）。全量抓的话一天 1~2GB 流量，会被限流。
 *      已抓过的名单从云端 match_detail 现读，不落本地文件（Actions 每次是
 *      干净 checkout，本地文件留不住）。
 *   3. 与积分榜同级别：失败只告警，绝不让赛程主链路跟着失败。
 *
 * ⚠️ ⑤ 是最贵的一块：`data/match-details.js` 体积最大（2026-12-03 实测 671KB+），
 *    所以阵容只在「开赛后 48 小时内」保留，细节见 pickLineups 与 LINEUP_KEEP_DAYS。
 *    🔴 更正（2026-12-03）：这个文件**已经不在包里**了 —— `project.config.json` 的
 *    `packOptions.ignore` 里有它，详情走云端 `match_detail` 表按日桶读取
 *    （`utils/data.js:matchDetail`）。所以它只影响仓库体积和本地冒烟夹具，
 *    不再吃 2MB 主包额度；但「别存原文、只留抽取字段」的约束仍然成立，云表也是稀缺资源。
 */
const fs = require('fs')
const path = require('path')
const https = require('https')

const zhNames = require('./zh-names')
const publicConfig = require('../utils/cloud-config')
const { decodeSnapshot } = require('../utils/snapshot')
const { isLol, fetchLolDetail } = require('./lol-detail')
const worldsArchive = require('../utils/worlds-archive')
// 位置分组规则的唯一来源（`basketPos` 就在里面，工具侧与页面侧共用一份）
const rosterView = require('../utils/roster.js')

const ESPN = 'https://site.api.espn.com/apis/site/v2/sports'

/** 见文件顶部的 --force 说明 */
const FORCE = process.argv.slice(2).includes('--force')

/**
 * 详情快通道用的「最新状态覆盖表」（一个 JSON 文件路径）。
 *
 * 🔴 为什么需要它（2026-10-07）：本脚本从 `data/matches.js` 读比赛状态，
 *    而那份快照只在主闸放行时才被 `sync.js` 重写 —— 也就是**最多 97 分钟前**的状态。
 *    快通道（主闸跳过的班次）跑进来时，刚完赛的比赛在旧快照里还是 `live` / `upcoming`：
 *      · 判成 upcoming → needsFetch 走「12 小时刷一次」分支 → 根本不抓；
 *      · 判成 live     → 虽然会抓，但 `fin=false` 存成壳，下次还得等 2 小时补抓门槛。
 *    → 由 cloud-sync 把云端 `live_scores`（60 秒粒度的最新状态）喂进来覆盖掉。
 */
const STATUS_JSON = (function () {
  const hit = process.argv.slice(2).find((a) => a.indexOf('--status-json=') === 0)
  return hit ? hit.slice('--status-json='.length) : ''
})()

/**
 * 快通道模式：把补抓间隔从 `RETRY_GAP_MS`(2h) 压到 `FAST_GAP_MS`(15 分钟)。
 *
 * 🔴 为什么必须压（2026-10-07 实测）：快通道的触发条件本身就是
 *    「刚完赛、且详情还是空壳」，就是要**立刻**补。可常规间隔是 2 小时，
 *    而这些场往往在几十分钟前（比赛进行中或刚结束）才被抓过 → `gapOk` 恒为 false
 *    → 快通道报了 13 场空壳、`needsFetch` 却判 0 场要抓，等于什么都没干。
 *    15 分钟 = 一个班次，够密；抓成功了就不再是壳，下一班自然不会重复触发。
 *    ⚠️ 上游真没结算完（KPL 常见）时会每班重试一次，48h 窗口 + `hasContent` 写入侧
 *       判据保证它不会无限写空壳。
 */
const FAST = process.argv.slice(2).includes('--fast')
const FAST_GAP_MS = 15 * 60 * 1000
/** 只有 ESPN 源的赛事有 summary 端点；LoL / CBA / KPL 没有 */
const SLUG = {
  ucl: 'uefa.champions',
  epl: 'eng.1',
  liga: 'esp.1',
  seriea: 'ita.1',
  bundesliga: 'ger.1',
  ligue1: 'fra.1',
  nations: 'uefa.nations',
  uel: 'uefa.europa',
  uecl: 'uefa.europa.conf',
  csl: 'chn.1',
  acl: 'afc.champions',
  // 亚冠二级有中超球队（2026 赛季上海申花），详情照抓
  acl2: 'afc.cup',
  wucl: 'uefa.wchampions',
  mls: 'usa.1',
  lib: 'conmebol.libertadores',
  // 2026-10-07 重新加回来，走 SLIM_DETAIL 精简模式（只存事件 + 统计），理由见下方注释
  cnl: 'concacaf.nations.league',
  asiacup: 'afc.asian.cup',
  friendly: 'fifa.friendly',
  u17: 'fifa.world.u17',
  u17w: 'fifa.wworld.u17',
  nba: 'nba',
}
const BASKETBALL = { nba: true }

/**
 * 精简模式：只存「进球 / 红黄牌 / 技术统计」，**不存**首发、双方近况、历史交锋。
 *
 * 🔴 历史：cnl 与国际友谊赛当初是**故意不抓详情**的 —— 实测 10 天窗口
 *    37 场 = 63KB、友谊赛 7 天 40 场 = 38KB，而它们的「历史交锋 / 双方近况」
 *    被判定为最没参考价值的一类，赛程 + 比分就够。
 *
 * 🔴 2026-10-07 用户提出「其他足球赛（友谊赛 / 中北美）没有详情」，重开：
 *    真正想要的是**进球、红黄牌、技术统计**，而不是当初被否决的那两块。
 *    → 分开处理：只存事件 + 统计，跳过首发 / 近况 / 交锋。
 *    ✅ 实测（`node tools/packsize.js`，2026-10-07 晚）：
 *       friendly 20 场 31KB（均 1.6KB）/ cnl 12 场 20KB（均 1.7KB）= **合计 51KB**
 *       （同样场数全量存 ≈110KB，参照 nations 均 3.4KB）。
 *       包体积 1.619MB / 80.9% → **1.675MB / 83.7%，余量 333KB**。
 *
 * ⚠️ 连带好处：精简后「赛前抓的那一次」等于纯空壳（没有 events/stats，
 *    也不存 form/h2h），写入侧 `hasContent()` 判据会直接丢掉它 → 赛前不占体积。
 *    配合 targets 里「精简赛事不抓 upcoming」，连那一次请求都省了。
 */
const SLIM_DETAIL = { friendly: true, cnl: true }

/**
 * 抽取结果的 schema 版本。
 * ⚠️ 改了任何 pick* 的抽取逻辑都要 +1：云端存的是「抽完的成品」，
 *    已结束的比赛只抓一次、之后永不刷新，光改代码老数据不会变。
 *    needsFetch 见到版本号不同会强制重抓一次，老数据自动淘汰。
 */
const SCHEMA = 6 // 新 MVP 使用独立 mvp.v=1，避免为增量功能重抓全部历史详情。

const FINISHED_MS = 48 * 3600 * 1000 // 已结束：只补最近 48 小时
const UPCOMING_MS = 7 * 24 * 3600 * 1000 // 赛前预览：未来 7 天内开赛的也抓
const UPCOMING_REFRESH_MS = 12 * 3600 * 1000 // 未开赛的近况变化慢，12 小时刷一次就够
const KEEP_DAYS = 7 // 云端保留天数（与 RLS 的 DELETE 策略一致）
/**
 * 首发阵容的保留窗口：**保留「今天 / 昨天」两个日桶，约等于最近 48 小时**。
 * ⚠️ 这是一条**包体积红线**，别随手调大：详情桶是打进 `data/match-details.js` 的。
 *    单场阵容实测 ~1.5KB（46 人：首发 22 + 替补席 24）；旺季单日最多 43 场足球，
 *    两个日桶 ≈ 86 场 ≈ 130KB。放到 7 天就是 200+ 场、300KB+，等于白送一个半分享底图。
 *    超出窗口的桶在写文件前会把 lineups 摘掉（见主流程的 lineups 裁剪）。
 */
const LINEUP_KEEP_DAYS = 1

/**
 * NBA 单场球员数据的列名（顺序 = `stats` 数组顺序，实测 14 列）。
 * ⚠️ 存进 payload 的 `l` 字段，页面渲染前**必须**先比对这份列表 —— 上游一旦调整
 *    列顺序，值和表头就会错位（比缺数据严重得多），比对不上就整块隐藏。
 */
const BASKET_STAT_LABELS = [
  'MIN', 'PTS', 'FG', '3PT', 'FT', 'REB', 'AST', 'TO', 'STL', 'BLK', 'OREB', 'DREB', 'PF', '+/-',
]

/**
 * KPL 单局详情的**补抓**窗口。
 *
 * 🔴 事故一（2026-10-06 用户反馈）：10-05 14:00 的北京WB vs 长沙TES.A 在详情页看不到对局数据。
 *    原因：BO5 打到 16:30 才结束，而 14:22 那班去抓时上游 `round_details` 还是空的
 *    —— 于是存了一条 `kpl: null`，再叠加「已结束的比赛只抓一次」，这条**从此再也不会被重抓**，
 *    数据永久缺失（16:40 之后上游其实早就结算好了，实测现在能抓到 5 局）。
 *
 * 🔴 事故二（同日稍晚）：广州TTG 3:0 济南RW侠 只显示第 1 局。
 *    比赛还 live 的时候抓过一次（那时只打了 1 局，存了 1 局），打完后因为
 *    「prev.kpl 不是 null」而永远不重抓 → 局数缺一半。**有数据 ≠ 数据完整。**
 *
 * 🔴 事故三（2026-10-07，用户报「今天结束的足球赛事都没有进球/红黄牌/技术统计」）：
 *    **同一类问题，但不只是 KPL —— 所有赛事都一样。**
 *    比赛**还没开打时**就被抓过一次（增量规则里 upcoming 也要抓，为了拿交锋/近况），
 *    那一刻 `events` / `stats` 是空的、`box` 是 null，payload 里 `fin: false`。
 *    等它打完，`needsFetch` 的「已结束 → 不重抓」直接把它锁死 → **永远补不回来**。
 *    实测：10-07 那批欧国联的 payload 抓于 10-06 22:31（开赛前 4 小时），
 *    events=[] / stats=[] / box=null，用户在详情页什么都看不到。
 *
 * → 三类壳数据都要补抓（空值 / 局数不足 / 未结束时抓的空壳），统一控制代价：
 *   · 只在开赛后 `RETRY_WINDOW_MS` 内重试（超出就认了，再往后桶也要过期了）
 *   · 非壳的已结束比赛**不重抓**（事件不会变）；壳按 `FAST_GAP_MS`(15 分钟) 重试，
 *     且**两条路径（主闸放行 / 快通道）一视同仁** —— 别让「哪班先轮到」决定用户等多久。
 *     详见 `needsFetch` 里连到 2026-10-11 TTG vs EDG 事故的注释。
 *   · 「局数不足」的判据：已存局数 < 双方最终比分之和（3:0 → 该有 3 局）。
 *     比分本身也可能滞后（那轮快照里还是 1:0）→ 比分补齐后的下一轮自然触发。
 *   · 「未结束时抓的空壳」判据：`prev.fin === false`（抓那一刻比赛还没结束）。
 *     ⚠️ 必须是 `=== false` 而不是 `!== true`：老 payload 里没有 fin 字段（undefined），
 *        用 `!== true` 会把所有历史数据都判成要重抓，请求量直接翻几倍。
 *     补抓一次后 fin 就变 true，不会反复打上游 —— 加的请求量约等于「完赛场次数」。
 *
 * 🔴 事故四（2026-10-07 全盘体检发现，**与前三类都不同，且是防御性的**）：
 *    上面三类的 `fin` 语义是「抓那一刻比赛是否已结束」，但**它并不代表抓到了内容**。
 *    于是存在第四种壳：请求本身"成功"了（没抛错、JSON 合法），但上游返回的是一份
 *    **残缺响应** —— header 有、boxscore / plays / head2head 全没有（ESPN 偶发，
 *    尤其 `--force` 一次性重抓上百场被限流时）。它的 `fin` 照样是 true →
 *    前面三类判据全部不成立 → **永久锁死，永远不会重抓**。
 *
 *    ⚠️⚠️ 排查结论要如实记下来（别让下一个人再查一遍）：
 *    最初怀疑的实证案例 —— 10-05 的 `nba-401914127`（掘金 97-109 爵士）与
 *    `nba-401918010`（快船 104-101 勇士）在包里确实是全空壳 —— **后来查明不是残缺响应**，
 *    而是下面「box / lineups 裁剪」的正常结果：这两场在 `d-20261005` 桶，
 *    超过 `LINEUP_KEEP_DAYS`，`box` 在推送前被主动摘掉了，球员数据当天存在过。
 *    所以事故四目前**没有实证案例**，属于防御性补丁 —— 但代价极低，留着。
 *
 * → 两道补丁：
 *   · **写入侧**：已完赛的比赛若 `hasContent()` 为假，视为抓取失败（返回 null），
 *     不覆盖云端已有的旧值，也不制造新的永久空壳。
 *   · **读取侧**：`needsFetch` 增加第 ④ 类 —— 已完赛且 `prev` 是空壳 → 补抓。
 *     ⚠️ 窗口是 **24h**（不是前面三类的 48h），且必须小于 `lineups` 裁剪窗口，
 *       否则会把「被裁掉 box 的老桶」误判成残缺响应而反复重抓，详见 needsFetch 内注释。
 *
 * ⚠️ 顺带记一条**容易误判为 bug 的设计**：`lineups` / `box` 只保留 `LINEUP_KEEP_DAYS` 天，
 *    超期的桶在推送前会被摘掉这两块（包体积红线，见下方 `staleLineups`）。
 *    表现是「NBA 比赛完赛一天后，详情页的球员数据整块消失」—— 这是刻意的，不是数据丢了。
 */
const RETRY_WINDOW_MS = 48 * 3600 * 1000
const RETRY_GAP_MS = 2 * 3600 * 1000
// 第 ④ 类（全空壳）的窗口比上面三类短：见 needsFetch 里与 box/lineups 裁剪的冲突说明
const EMPTY_RETRY_WINDOW_MS = 24 * 3600 * 1000

/* ------------------------- 阵容球员池（给球员字典播种） -------------------------
 *
 * 这里抓 summary 时，手里那份 `rosters` 已经含**每位球员的 id + 全名 + 短名**，
 * 而球员汉化字典（tools/zh-names.js）的自动播种器需要「ESPN athlete id + 完整英文名」才能干活
 * ——完整英文名是关键：Wikidata 的 `wbsearchentities` 对 `W. Zhen` 这种缩写几乎搜不到，
 * 对 `Wang Zhen` 才有效（结论见 tools/player-names.js 顶部）。
 *
 * 所以顺手把「还没中文名的球员」攒进一份侧产物，**零额外上游请求**。
 * 为什么不在播种器里自己抓：那要重新下载 80+ 份 390KB 的 summary，纯属浪费；
 * 而同步任务本来就每 15 分钟跑一次，池子自然越跑越全。
 *
 * ⚠️ 这是**构建期侧产物**：`tools/` 与它一起不进小程序包，也不入 git（见 .gitignore）。
 *    它只是播种器的输入，随时可以重建。
 * ⚠️ **`--force` 才会重抓已结束的比赛**（见 needsFetch）—— 平时池子只靠新增场次长；
 *    想一次性把池子补齐，用 `node tools/match-detail.js --force`。
 */
const PLAYER_POOL_FILE = path.join(__dirname, '.lineup-players.json')

/** 本轮见到的「还没中文名」的球员：id → { id, full, short } */
const playerPool = new Map()

/**
 * 把 summary 里两队名单的球员记进池子。
 * @param {Object} j  ESPN summary 原文
 * @param {Map} [into] 目标容器（默认模块内的池子）。**留出这个参数是为了 smoke 能测** ——
 *                     否则测它就得污染真实池子。
 * @param {string} [comp] 这场属于哪个赛事。**要记下来**，播种器才能按赛事排优先级：
 *                     五大联赛/欧冠的球员值得先补，欧国联/U17 的替补席排在后面。
 * @returns {number} 容器当前大小
 */
function noteRosterPlayers(j, into, comp) {
  const sink = into || playerPool
  const rs = Array.isArray(j && j.rosters) ? j.rosters : []
  rs.forEach((r) => {
    ((r && r.roster) || []).forEach((p) => {
      const a = (p && p.athlete) || {}
      const id = String(a.id || '')
      if (!id) return
      const hit = sink.get(id)
      if (hit) {
        // 同一个球员会横跨多个赛事（俱乐部 + 国家队），把赛事并起来
        if (comp && hit.c.indexOf(comp) === -1) hit.c.push(comp)
        return
      }
      const full = String(a.displayName || '').trim()
      const short = String(a.shortName || '').trim()
      if (!full && !short) return
      // 已经有中文名的不用进池 —— 播种器不需要，池子也能小一半
      if (zhNames.playerZh(id)) return
      sink.set(id, { id, full: full || short, short: short || full, c: comp ? [comp] : [] })
    })
  })
  return sink.size
}

/**
 * 把本轮池子并进磁盘上的旧池（**并集**，不覆盖）：历史场次的球员不该因为这场没上而丢掉。
 * ⚠️ 赛事列表也要取并集 —— 否则这轮没碰到的那支队会把赛事标签弄丢，优先级就排错了。
 * @param {string} [file] 目标路径（默认 PLAYER_POOL_FILE；参数是给 smoke 测并集用的）
 */
function savePlayerPool(file) {
  const target = file || PLAYER_POOL_FILE
  if (!playerPool.size) {
    console.log('[match-detail] 本轮没有新增待汉化球员')
    return 0
  }
  const merged = new Map()
  try {
    const prev = JSON.parse(fs.readFileSync(target, 'utf8'))
    ;(Array.isArray(prev) ? prev : []).forEach((p) => {
      const id = String((p && p.id) || '')
      if (id) merged.set(id, p)
    })
  } catch (e) { /* 首次运行：没有旧池 */ }
  playerPool.forEach((v, k) => {
    const old = merged.get(k)
    if (!old) { merged.set(k, v); return }
    const c = Array.isArray(old.c) ? old.c.slice() : []
    ;(v.c || []).forEach((x) => { if (c.indexOf(x) === -1) c.push(x) })
    merged.set(k, Object.assign({}, old, v, { c }))
  })
  try {
    fs.writeFileSync(target, JSON.stringify([...merged.values()]), 'utf8')
    console.log(`[match-detail] 阵容球员池：本轮新增 ${playerPool.size} 人 → 池内共 ${merged.size} 人（${path.basename(target)}）`)
  } catch (e) {
    console.warn('[match-detail] 球员池写盘失败（不影响详情）', e && e.message)
  }
  return merged.size
}

/* ---------------------------- 事件：过滤与汉化 ---------------------------- */

/**
 * ESPN 的 keyEvents 里有大量噪音：一场比赛约 1/4 是 "Start Delay" / "End Delay"，
 * 还有 Kickoff / Halftime / Start 2nd Half / End Regular Time 这类结构性节点。
 * 只留真正的关键事件：进球（含点球、乌龙）、红黄牌、换人、点球罚失。
 */
function keepEvent(k) {
  const t = String((k && k.type && k.type.text) || '')
  if (!t) return false
  if (/delay/i.test(t)) return false
  if (/kickoff|halftime|half time|start 2nd half|end regular|full.?time|end of|period/i.test(t)) return false
  if (k.scoringPlay) return true
  return /goal|card|substitution|penalty/i.test(t)
}

const EVENT_ZH = [
  [/missed penalty|penalty (missed|saved)|saved penalty/i, '点球罚失'],
  [/own goal/i, '乌龙球'],
  [/penalty/i, '点球'],
  [/header/i, '头球'],
  [/volley/i, '凌空'],
  [/free kick/i, '任意球'],
  [/^goal/i, '进球'],
  [/second yellow/i, '两黄变红'],
  [/red card/i, '红牌'],
  [/yellow card/i, '黄牌'],
  // 「VAR 介入后把黄牌升级成红牌」—— 比赛回顾里算一张红牌，但上游给的是独立句式；
  // 落在 `/yellow card/i` 之后、这里之前的顺序别动：它同时含 "Card" 与 "Red"。
  [/var.*card upgrade|card upgrade/i, 'VAR 改判红牌'],
  [/substitution/i, '换人'],
]

function zhEvent(t) {
  const s = String(t || '')
  for (const [re, zh] of EVENT_ZH) if (re.test(s)) return zh
  return null
}

/**
 * ESPN 的事件描述是英文整句（"Kenny Kindle (Liechtenstein) is shown the yellow card"），
 * 塞进中文界面很难看，而且一条几十字节、上千条会撑大 payload。
 * 这里只抽最关键的那一小段：换人抽「谁换下谁」，其余抽「球员名」。
 */
function briefOf(text, type) {
  const raw = String(text || '').trim()
  if (!raw) return ''
  const sub = raw.match(/^Substitution,[^.]*\.\s*(.+?)\s+replaces\s+(.+?)\.?$/i)
  // 换人常带 "because of an injury" 尾巴，截掉
  if (sub) {
    const inn = sub[1].trim()
    const out = sub[2].trim().replace(/\s+because of an injury$/i, '')
    return `${inn} 换下 ${out}`
  }
  const who = raw.match(/([A-Z][\p{L}\p{M}'’\-\. ]{1,28}?)\s*\([^)]{2,40}\)/u)
  if (who) return who[1].trim()
  return raw.length > 40 ? `${raw.slice(0, 38)}…` : raw
}

/* ------------------------------ 技术统计 ------------------------------ */

/** 只挑球迷真正会看的几项，并且顺序固定（主队在前） */
const STAT_ROWS = [
  ['possessionPct', '控球率', (v) => `${Number(v).toFixed(1)}%`],
  ['totalShots', '射门'],
  ['shotsOnTarget', '射正'],
  ['wonCorners', '角球'],
  ['foulsCommitted', '犯规'],
  ['yellowCards', '黄牌'],
  ['redCards', '红牌'],
  ['offsides', '越位'],
  ['passPct', '传球成功率', (v) => `${Math.round(Number(v) * 100)}%`],
]

/* ------------------------------- 抓取 ------------------------------- */

function getJSON(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          reject(new Error(`HTTP ${res.statusCode}`))
          return
        }
        let d = ''
        res.on('data', (c) => { d += c })
        res.on('end', () => {
          try { resolve(JSON.parse(d)) } catch (e) { reject(e) }
        })
      })
      .on('error', reject)
  })
}

/**
 * KPL 官方接口是 POST + JSON body。
 * 🔴 必须带这三个头，否则 404（结论见 REFERENCE §十五，2026-10-05 实测）：
 *    `User-Agent`(Chrome) + `Referer: https://kpl.qq.com/` + `Origin: https://kpl.qq.com`
 */
const KPL = 'https://kplshop-op.timi-esports.qq.com/kplow'
const KPL_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  Referer: 'https://kpl.qq.com/',
  Origin: 'https://kpl.qq.com',
  'Content-Type': 'application/json',
}

function postJSON(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const payload = JSON.stringify(body || {})
    const req = https.request(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: 'POST',
        headers: Object.assign({ 'Content-Length': Buffer.byteLength(payload) }, KPL_HEADERS),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          reject(new Error(`HTTP ${res.statusCode}`))
          return
        }
        let d = ''
        res.on('data', (c) => { d += c })
        res.on('end', () => {
          try { resolve(JSON.parse(d)) } catch (e) { reject(e) }
        })
      }
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}


async function mapLimit(items, limit, worker) {
  const out = []
  let i = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i
        i += 1
        out[idx] = await worker(items[idx], idx)
      }
    })
  )
  return out
}

/* --------------------------- 抽取：单场比赛 --------------------------- */

/**
 * 赛事大类 —— 只用来**选取队名字典**（足球表 / 篮球表是分开的两张，见 zh-names.js）。
 * ⚠️ 默认回 'football'：字典里查不到就回落英文名，**不会**产生错的中文，
 *    所以在拿不准的赛事上宁可当足球（KPL 这类非 ESPN 源也不会走到这里）。
 */
function catOfComp(compKey) {
  return BASKETBALL[compKey] ? 'basketball' : 'football'
}

/**
 * 队名索引：lastFiveGames 只给了对手的 id，没有名字，直接查会出空字符串。
 * 从本地快照里把所有出现过的队建一张表兜底。
 *
 * 🔴 键是 **`大类|id`**，不是裸 id（2026-10-11 修）：ESPN 的数字 team id 只在同一个
 *    运动大类内唯一，跨大类会撞车（NBA 占 1~30，解放者杯的 Estudiantes de La Plata
 *    正好是 8）—— 用裸 id 当键会让两队互相覆盖，等于把「错的中文」从赛程页传染到详情页。
 * ⚠️ 同一大类内跨赛事复用 id 是**正常**的（巴萨在西甲和欧冠都是 83），所以不能用 comp 当键。
 */
let TEAM_IDX = {}
function buildTeamIndex(list) {
  const idx = {}
  ;(list || []).forEach((m) => {
    const cat = catOfComp(m.comp)
    ;['home', 'away'].forEach((side) => {
      const t = m[side]
      if (!t || !t.id) return
      const key = `${cat}|${String(t.id)}`
      if (idx[key]) return
      // 快照里的 zh 已按各自赛事的大类解析好 → 优先信它
      idx[key] = t.zh || t.name || ''
    })
  })
  TEAM_IDX = idx
}

/**
 * @param {string|number} id       ESPN team id
 * @param {string} fallback        上游给的英文名
 * @param {string} compKey         赛事 key —— 用来定位「足球表还是篮球表」
 */
function teamZh(id, fallback, compKey) {
  const cat = catOfComp(compKey || '')
  return (
    TEAM_IDX[`${cat}|${String(id)}`] ||
    zhNames.espnZh(String(id), cat) ||
    zhNames.nameZh(fallback) ||
    fallback ||
    ''
  )
}

function pickEvents(j, homeId) {
  const list = Array.isArray(j.keyEvents) ? j.keyEvents : []
  return list
    .filter(keepEvent)
    .map((k) => {
      const raw = String((k.type && k.type.text) || '')
      return {
        m: String((k.clock && k.clock.displayValue) || ''),
        t: zhEvent(raw) || raw,
        s: briefOf(k.text, zhEvent(raw)),
        side: k.team ? (String(k.team.id) === String(homeId) ? 'home' : 'away') : '',
        goal: !!k.scoringPlay,
      }
    })
    .filter((e) => e.t)
}

function pickForm(j, compKey) {
  const out = {}
  ;(Array.isArray(j.lastFiveGames) ? j.lastFiveGames : []).forEach((g) => {
    const tid = String(g.team && g.team.id)
    const list = (g.events || []).slice(0, 5).map((e) => {
      const isHome = String(e.homeTeamId) === tid
      // ⚠️ 对手名不在 homeTeamId/awayTeamId 里，而在 opponent 对象里（有 id + displayName）
      const opp = e.opponent || {}
      const sc = String(e.score || '')
      return {
        at: isHome ? '主' : '客',
        opp: teamZh(opp.id, opp.displayName, compKey),
        sc,
        r: String(e.gameResult || ''),
      }
    })
    out[tid] = list
  })
  return out
}

/** 交锋记录只认已结束的：ESPN 会把「已排定未开赛」的比赛也算进 seasonseries（比分 0-0） */
function isPlayed(e) {
  return !!(e && e.statusType && e.statusType.state === 'post')
}

function pickH2H(j, compKey) {
  const ss = (Array.isArray(j.seasonseries) ? j.seasonseries : [])[0]
  if (!ss) return null
  return {
    // ESPN 的 summary 是英文整句（"AZE leads series 2-0-1"），直接用会中英混排。
    // 战绩改成自己从交手列表里数，标题也改成「近 N 次交手」——所见即所列，不会前后矛盾。
    // ⚠️ seasonseries 里混着「本赛程已排定但还没打」的未来比赛（比分 0-0），
    //    赛季初尤其多，直接显示会被当成数据错误 —— 只保留 state==='post' 的。
    list: (ss.events || []).filter(isPlayed).slice(0, 5).map((e) => {
      const cs = e.competitors || []
      const h = cs.find((c) => c.homeAway === 'home') || cs[0] || {}
      const a = cs.find((c) => c.homeAway === 'away') || cs[1] || {}
      return {
        d: String(e.date || '').slice(0, 10),
        ho: teamZh(h.team && h.team.id, h.team && h.team.displayName, compKey),
        ao: teamZh(a.team && a.team.id, a.team && a.team.displayName, compKey),
        hs: String(h.score == null ? '' : h.score),
        as: String(a.score == null ? '' : a.score),
      }
    }),
  }
}

function pickStats(j, homeId) {
  const teams = (j.boxscore && j.boxscore.teams) || []
  const stat = (t, key) => {
    const s = ((t && t.statistics) || []).find((x) => x.name === key)
    return s ? s.displayValue : null
  }
  const home = teams.find((t) => t.team && String(t.team.id) === String(homeId)) || teams[0]
  const away = teams.find((t) => t.team && String(t.team.id) !== String(homeId)) || teams[1]
  if (!home || !away) return []
  const rows = []
  STAT_ROWS.forEach(([key, label, fmt]) => {
    const hv = stat(home, key)
    const av = stat(away, key)
    if (hv == null || av == null || hv === '' || av === '') return
    rows.push({ k: label, h: fmt ? fmt(hv) : String(hv), a: fmt ? fmt(av) : String(av) })
  })
  return rows
}

/**
 * 位置归组：ESPN 给的是**很细的位置**（Goalkeeper / Center Left Defender /
 * Left Back / Center Left Midfielder / Center Left Forward / Substitute），
 * 缩写是 `G` / `CD-L` / `LB` / `CM-L` / `CF-R` / `SUB`（同一支队能出 11 种不同值）。
 * 中文界面用不到这么细，而且一一映射要维护一张表 —— 统一归成 4 组，
 * 首发按「门将 → 后卫 → 中场 → 前锋」排就是这个顺序。
 * ⚠️ 判定顺序不能乱：`/back/` 要在 `/midfielder/` 之前（"Left Back" 里没有 midfielder，
 *    但 "Defensive Midfielder" 里也没有 defender —— 两者其实不冲突，仍然按最具体的先判）。
 */
function posGroup(raw) {
  const s = String(raw || '')
  if (!s) return ''
  if (/goalkeeper/i.test(s)) return 'G'
  if (/defender|\bback\b/i.test(s)) return 'D'
  if (/midfielder/i.test(s)) return 'M'
  if (/forward|striker|winger/i.test(s)) return 'F'
  return ''
}

/* ------------------------------ 首发阵容 ------------------------------ */

/**
 * 首发阵容：summary 的 `rosters` 里两队各 22~25 人，`starter` 标出首发 11 人。
 *
 * ⚠️ 三个刻意的取舍（改这里前先想清楚，每条都有实测依据）：
 *  1. **没有首发标记就整个返回 null**。实测未开赛的比赛**也会**返回 rosters，
 *     但 `starter` 全是 0 —— 那只是一份 23 人大名单，没有"首发"这层信息。
 *     而快照里 45 天前向窗口有 600+ 场待开赛，全存会把包撑爆。
 *     所以「无首发 → 不存」，这个功能天然只覆盖已开踢的比赛。
 *  2. **姓名内联，不存 athlete id 引用查表**。7 天窗口里同一支队最多打 2 场，
 *     去重省不下多少；内联反而让页面零查表、payload 自解释。
 *  3. **位置只存归组后的 1 个字母**（G/D/M/F，见 posGroup）。
 *  姓名优先取中文名（`tools/zh-names.js` 按 ESPN athlete id 查，
 *  与射手榜共用同一套字典与自动播种），查不到回落英文短名 ——
 *  **中英混排是预期内的正常状态，不要改成留空**。
 *  NBA 的 summary 没有 rosters，这里自然返回 null，页面会整块隐藏。
 */
function pickLineups(j, homeId) {
  const rs = Array.isArray(j.rosters) ? j.rosters : []
  if (rs.length < 2) return null
  const one = (r) =>
    ((r && r.roster) || [])
      .map((p) => {
        const a = p.athlete || {}
        const name = zhNames.playerZh(a.id) || String(a.shortName || a.displayName || '')
        if (!name) return null
        const row = { n: name }
        if (a.id) row.i = String(a.id)
        if (p.jersey) row.j = String(p.jersey)
        const pos = posGroup(p.position && (p.position.name || p.position.displayName))
        if (pos) row.p = pos
        if (p.starter) row.st = 1
        return row
      })
      .filter(Boolean)
  // 优先按队伍 id 认主客；认不出来就退回 ESPN 给的顺序（home 在前）
  const home = rs.find((r) => String((r.team && r.team.id) || '') === String(homeId)) || rs[0]
  const away = rs.find((r) => r !== home) || rs[1]
  const H = one(home)
  const A = one(away)
  if (!H.some((x) => x.st) || !A.some((x) => x.st)) return null
  return { home: H, away: A }
}

/**
 * NBA 单场球员数据：`summary.boxscore.players`。
 *
 * 🔴 为什么非得单独抽一份：足球那套 `pickStats` 用的是**足球字段**
 *    （控球率/射门/角球…），而 NBA 的 `boxscore.teams[].statistics` 只有
 *    `streak` / `avgPointsAgainst` 两项 → 一项都匹配不上 → **NBA 详情页技术统计恒为空**。
 *    球员维度的数据在 `boxscore.players` 里，是另一棵树。
 *
 * ⚠️ 三个刻意的取舍（都是包体积/正确性实测出来的）：
 *  1. **未开赛的比赛没有 `boxscore.players`**（上游只给 `boxscore.teams`）→ 返回 null，
 *     页面整块隐藏。所以这个功能天然只覆盖**已结束**的比赛。
 *  2. **没上场的球员不存**（`didNotPlay` 或 MIN=0）。一场 NBA 报名 19 人、实际出场 13 人左右，
 *     剔除 DNP 能省掉三分之一体积，而「谁没上场」对读者没有价值。
 *  3. **14 列合成一个 `|` 分隔的字符串**。JSON 里 14 个数组元素要带 14 组引号和逗号，
 *     压成一行能省一半字节 —— 页面 split('|') 就能还原。
 *  4. 位置走 `utils/roster.js` 的 `basketPos()`（G/F/C → BG/BF/BC），
 *     **不复用足球的 posGroup** —— 足球的 `G` 是门将、篮球的 `G` 是后卫。
 */
function pickBasketballPlayers(j, homeId) {
  const ps = (j && j.boxscore && j.boxscore.players) || []
  if (ps.length < 2) return null
  const one = (p) => {
    const seg = ((p && p.statistics) || [])[0] || {}
    const labels = seg.labels || []
    if (labels.join(',') !== BASKET_STAT_LABELS.join(',')) return null
    return (seg.athletes || [])
      .map((a) => {
        if (!a || a.didNotPlay) return null
        const st = (a.stats || []).map((v) => String(v == null ? '' : v))
        if (st.length !== BASKET_STAT_LABELS.length) return null
        if (!positiveMinutes(st[0])) return null // 包括 0:00，不能把 DNP 算作参赛
        const ath = a.athlete || {}
        const name = zhNames.playerZh(ath.id) || String(ath.shortName || ath.displayName || '')
        if (!name) return null
        const row = { n: name, s: st.join('|') }
        if (ath.id) row.i = String(ath.id)
        if (ath.jersey) row.j = String(ath.jersey)
        const pos = rosterView.basketPos(ath.position)
        if (pos) row.p = pos
        if (a.starter) row.t = 1
        return row
      })
      .filter(Boolean)
  }
  const home = ps.find((p) => String((p.team && p.team.id) || '') === String(homeId)) || ps[0]
  const away = ps.find((p) => p !== home) || ps[1]
  const H = one(home)
  const A = one(away)
  if (!H || !A || (!H.length && !A.length)) return null
  return { l: BASKET_STAT_LABELS, home: H, away: A }
}

/* ---------------------- 实际参赛球员的 MVP 候选 ---------------------- */

function positiveMinutes(value) {
  const text = String(value == null ? '' : value).trim()
  if (/^\d+:\d{2}$/.test(text)) {
    const [minutes, seconds] = text.split(':').map(Number)
    return seconds < 60 && minutes * 60 + seconds > 0
  }
  return /^\d+(\.\d+)?$/.test(text) && Number(text) > 0
}

function espnFinal(j, m) {
  const header = j && j.header
  const status = header && header.competitions && header.competitions[0]
    && header.competitions[0].status && header.competitions[0].status.type
  return !!(m && m.status === 'finished' && header
    && String(header.id) === String(m.id).split('-').pop()
    && status && status.completed === true && status.state === 'post'
    && !/cancel|postpon|abandon|suspend/i.test(String(status.name || '')))
}

function numericId(value) {
  const id = String(value == null ? '' : value).trim()
  return /^[1-9]\d*$/.test(id) ? id : ''
}

// 候选名单不可用球队数组下标猜主客；无真实队伍 ID 时不开放投票。
function mvpSide(teamId, m) {
  const id = String(teamId == null ? '' : teamId)
  const h = String(m && m.home && m.home.id || '')
  const a = String(m && m.away && m.away.id || '')
  if (!id || !h || !a || h === a) return ''
  return id === h ? 'home' : id === a ? 'away' : ''
}

function mvpResult(kind, candidates, note) {
  if (!candidates.length || !candidates.some(c => c.side === 'home')
    || !candidates.some(c => c.side === 'away')) return null
  const ids = new Set()
  for (const candidate of candidates) {
    if (ids.has(candidate.id)) return null
    ids.add(candidate.id)
  }
  return { v: 1, kind, complete: true, candidates, note }
}

function pickBasketballMvp(j, m) {
  if (!espnFinal(j, m)) return null
  const candidates = []
  const labels = { PTS: '得分', REB: '篮板', AST: '助攻',
    STL: '抢断', BLK: '盖帽', FG: '投篮', '3PT': '三分', FT: '罚球', MIN: '分钟' }
  const roles = { BG: '后卫', BF: '前锋', BC: '中锋' }
  const teams = j.boxscore && j.boxscore.players || []
  for (const team of teams) {
    const side = mvpSide(team.team && team.team.id, m)
    if (!side) return null
    const segment = (team.statistics || [])[0] || {}
    const columns = segment.labels || []
    if (!Object.keys(labels).every(label => columns.indexOf(label) !== -1)) return null
    for (const player of segment.athletes || []) {
      if (!player || player.didNotPlay) continue
      const values = player.stats || []
      if (!positiveMinutes(values[columns.indexOf('MIN')])) continue
      const athlete = player.athlete || {}
      const id = numericId(athlete.id)
      const name = zhNames.playerZh(id) || String(athlete.shortName || athlete.displayName || '').trim()
      if (!id || !name) return null
      const roleKey = rosterView.basketPos(athlete.position) || 'unknown'
      const stats = Object.entries(labels).map(([column, label]) => {
        const value = values[columns.indexOf(column)]
        return value == null || String(value).trim() === '' ? null : { label, value: String(value) }
      }).filter(Boolean)
      candidates.push({ id: `espn:${id}`, name, side, role: roles[roleKey] || '球员', roleKey, stats })
    }
  }
  return mvpResult('basketball', candidates, '仅列本场实际出场球员，数据来自 ESPN。')
}

function pickFootballMvp(j, m) {
  if (!espnFinal(j, m)) return null
  const candidates = []
  const roles = { G: '门将', D: '后卫', M: '中场', F: '前锋', SUB: '替补' }
  const statLabels = { totalGoals: '进球', goalAssists: '助攻', totalShots: '射门',
    shotsOnTarget: '射正', saves: '扑救', yellowCards: '黄牌', redCards: '红牌' }
  const teams = Array.isArray(j.rosters) ? j.rosters : []
  for (const team of teams) {
    const side = mvpSide(team.team && team.team.id, m)
    if (!side) return null
    const roster = team.roster || []
    if (!roster.some(p => p.starter === true || p.starter === 1)) return null
    for (const player of roster) {
      if (!player || player.didNotPlay) continue
      const starter = player.starter === true || player.starter === 1
      const subbedIn = player.subbedIn === true || player.subbedIn === 1
      // appearances/subIns 可能是累计字段；只接受明确的本场首发/换上标记。
      if (!starter && !subbedIn) continue
      const athlete = player.athlete || {}
      const id = numericId(athlete.id)
      const name = zhNames.playerZh(id) || String(athlete.shortName || athlete.displayName || '').trim()
      if (!id || !name) return null
      const roleKey = posGroup(player.position && (player.position.name || player.position.displayName))
        || (starter ? 'unknown' : 'SUB')
      const stats = []
      for (const stat of player.stats || []) {
        const label = statLabels[stat.name]
        if (!label || (stat.name === 'saves' && roleKey !== 'G')) continue
        const value = stat.displayValue == null ? stat.value : stat.displayValue
        if (value == null || String(value).trim() === '' || !Number.isFinite(Number(value))) continue
        stats.push({ label, value: String(value) })
      }
      candidates.push({ id: `espn:${id}`, name, side, role: roles[roleKey] || '球员', roleKey, stats })
    }
  }
  return mvpResult('football', candidates, '仅列本场首发及已确认换上球员；仅显示上游提供的统计。')
}

function kplFinal(schedule, m) {
  return !!(schedule && m && m.status === 'finished' && Number(schedule.schedule_status) === 4
    && String(schedule.scheduleid) === String(m.id).replace(/^kpl-/, '')
    && String(schedule.seasonid) === String(m.seasonid)
    && mvpSide(schedule.team_a_id, m) === 'home' && mvpSide(schedule.team_b_id, m) === 'away')
}

function pickKplMvp(j, m, schedule) {
  if (!kplFinal(schedule, m)) return null
  if (j && j.result != null && Number(j.result) !== 0) return null
  const data = j && j.data || {}
  const homeScore = Number(schedule.team_a_score)
  const awayScore = Number(schedule.team_b_score)
  if (!Number.isInteger(homeScore) || !Number.isInteger(awayScore) || homeScore < 0 || awayScore < 0
    || homeScore === awayScore || homeScore + awayScore < 1) return null
  const rounds = new Map()
  for (const round of data.round_details || []) {
    const number = Number(round.round)
    if (!Number.isInteger(number) || number < 1) return null
    // 重复响应不能把出场/胜局加两遍；内容冲突则整份不用于投票。
    const old = rounds.get(number)
    if (old && JSON.stringify(old) !== JSON.stringify(round)) return null
    rounds.set(number, round)
  }
  if (rounds.size !== homeScore + awayScore) return null
  const people = new Map()
  for (const player of data.players || []) {
    const id = numericId(player.playerid)
    if (id && people.has(id) && JSON.stringify(people.get(id)) !== JSON.stringify(player)) return null
    if (id) people.set(id, player)
  }
  const candidates = new Map()
  let homeWins = 0
  let awayWins = 0
  for (let number = 1; number <= rounds.size; number++) {
    const round = rounds.get(number)
    if (!round) return null
    const winSide = mvpSide(round.win_team, m)
    if (!winSide) return null
    if (winSide === 'home') homeWins++
    else awayWins++
    const picked = new Set()
    const count = { home: 0, away: 0 }
    for (const pick of round.players || []) {
      const id = numericId(pick.playerid)
      const player = people.get(id)
      const side = player && mvpSide(player.team_id, m)
      const name = String(player && (player.player_name_short || player.player_name) || '').trim()
      const heroId = numericId(pick.hero_id)
      if (!id || !side || !name || !heroId || picked.has(id)) return null
      picked.add(id)
      count[side]++
      const position = Number(pick.position)
      const roleKey = rosterView.KPL_POS[position] ? String(position) : 'unknown'
      let candidate = candidates.get(id)
      if (!candidate) {
        candidate = { id: `kpl:${id}`, name, side, roleKey,
          role: rosterView.KPL_POS[position] || '选手', stats: [], champions: [], games: 0, wins: 0 }
        candidates.set(id, candidate)
      }
      if (candidate.roleKey !== roleKey) { candidate.roleKey = 'mixed'; candidate.role = '多位置' }
      candidate.games++
      if (side === winSide) candidate.wins++
      if (pick.hero_name && !candidate.champions.some(hero => hero.id === heroId)) {
        candidate.champions.push({ id: heroId, name: String(pick.hero_name) })
      }
    }
    if (count.home !== 5 || count.away !== 5) return null
  }
  if (homeWins !== homeScore || awayWins !== awayScore) return null
  const rows = Array.from(candidates.values()).map(candidate => {
    candidate.stats = [{ label: '出场', value: String(candidate.games) }, { label: '胜局', value: String(candidate.wins) }]
    delete candidate.wins
    return candidate
  })
  return mvpResult('kpl', rows, '按实际逐局选人汇总出场、胜局及英雄；官方未提供 KDA 和经济数据。')
}

/**
 * 定位 ESPN 端点用的联赛 slug。
 * 单一来源赛事（五大联赛/欧冠/中超/NBA）直接查 SLUG 表；
 * 多来源赛事（中国国字号）没有固定 slug，由 sync.js 在抓取时写进比赛对象。
 */
function resolveSlug(m) {
  return m.slug || SLUG[m.comp] || null
}

/**
 * 这个赛事会不会抓详情（= 有没有可用的 summary 端点）。
 * `chn` 是唯一的多来源赛事，它每场比赛自带 slug，所以特殊放行。
 *
 * ⚠️ 用途是**清理「以前抓过、现在不要了」的赛事**（比如国际友谊赛）：
 *    详情桶是按天存的，历史行在接下来的推送里会一直被带上去，
 *    光把 `SLUG` 里的键删掉，云端老数据不会消失（详情桶是打进包的，占体积）。
 */
function detailCapable(comp) {
  return !!SLUG[comp] || comp === 'chn' || comp === 'kpl' || isLol(comp)
}

/**
 * 这份详情里**有实质内容吗**（事故四的判据，详见文件头）。
 *
 * 判的是"有没有任何一块非空"，不是"全不全"：
 *   足球已完赛 → events / stats / lineups 至少有一块非空；
 *   篮球已完赛 → box（boxscore.players）非空（⚠️ NBA 的 `stats` 恒为空，见 pickBasketballPlayers 注释，
 *                所以**不能**拿 stats 当篮球的唯一判据）；
 *   KPL 已完赛  → kpl.list 非空；
 *   未开赛      → 至少还有 form / h2h（ESPN 赛前也给 lastFiveGames / seasonseries）。
 *
 * ⚠️ 只对**已完赛**的比赛用。未开赛的比赛本来就没有 events/stats/box，
 *    有些新赛季首轮连 form/h2h 都没有，判成空壳会让它被无休止地重抓。
 */
function hasContent(d) {
  if (!d) return false
  if (d.mvp && d.mvp.v === 1 && d.mvp.complete === true && Array.isArray(d.mvp.candidates) && d.mvp.candidates.length > 1) return true
  if (Array.isArray(d.events) && d.events.length) return true
  if (Array.isArray(d.stats) && d.stats.length) return true
  if (d.box) return true
  if (d.lineups) return true
  if (d.kpl && Array.isArray(d.kpl.list) && d.kpl.list.length) return true
  if (d.lol && Array.isArray(d.lol.rounds) && d.lol.rounds.length) return true
  if (d.h2h && Array.isArray(d.h2h.list) && d.h2h.list.length) return true
  const f = d.form || {}
  if ((Array.isArray(f.home) && f.home.length) || (Array.isArray(f.away) && f.away.length)) return true
  return false
}

/* --------------------------- KPL 单局详情 ---------------------------
 *
 * KPL 没有 ESPN summary，走官方 `getScheduleDetail`：
 *   `round_details[]` 每局给 round / win_team / win_team_name / vid / players[10]。
 *   `data.players[]`（12 人 = 10 首发 + 替补）才有**选手中文名 / 真名 / 头像**，
 *   round_details 里只有 playerid —— 所以两份要合起来用。
 *
 * 🔴 参数陷阱：`scheduleid` 与 `seasonid` **必须同时传**，只传一个 → `10020003`。
 *    scheduleid 从比赛 id 前缀还原（`kpl-KPL2026S3M1W1D1`），seasonid 在 sync.js 写进比赛对象。
 *
 * 体积刻意压到 ~2.5KB/场（BO5 实测 4.0KB）：英雄名与选手名按 id 去重成字典，
 * picks 只存 `(playerid, hero_id)`；头像/图标是 URL，**页面端拼接，不落库**。
 */
function pickKplDetail(j, m) {
  const data = (j && j.data) || {}
  const rounds = data.round_details || []
  if (!rounds.length) return null
  const homeId = (m.home && m.home.id) || ''
  const awayId = (m.away && m.away.id) || ''
  const sideOf = (teamId) => (String(teamId) === String(homeId) ? 'h' : String(teamId) === String(awayId) ? 'a' : '')

  const heroes = {}
  const people = {}
  const picks = []
  const list = rounds.map((r) => {
    picks.push(
      ((r && r.players) || []).map((p) => {
        const hid = Number(p && p.hero_id) || 0
        if (hid && p.hero_name && !heroes[hid]) heroes[hid] = p.hero_name
        const pid = String((p && p.playerid) || '')
        if (pid && !people[pid]) people[pid] = { q: Number(p && p.position) || 0 }
        return { i: pid, h: hid }
      })
    )
    return {
      n: Number(r.round) || 0,
      w: r.win_team_name || '',
      s: sideOf(r.win_team),
      v: r.vid || '',
    }
  })
  ;(data.players || []).forEach((p) => {
    const pid = String((p && p.playerid) || '')
    if (!pid) return
    const o = people[pid] || (people[pid] = { q: Number(p.position) || 0 })
    if (p.player_name_short) o.n = p.player_name_short
    if (p.player_name_real) o.r = p.player_name_real
    if (p.player_icon) o.av = p.player_icon
    if (p.team_id) o.t = sideOf(p.team_id)
  })
  return { list, picks, people, heroes }
}

/**
 * KPL 官方赛程列表 → `{id: {status, hs, as}}`（只含**已结束**的场次）。
 *
 * 🔴 为什么需要它（2026-10-07）：快通道靠云表 `live_scores` 拿最新状态，但那张表
 *    只有 ESPN 赛事 —— KPL 走的是官方接口，压根不在里面 → 不加这一段的话，
 *    KPL 的赛后详情仍然只能等主闸那一班（实测 97 分钟），快通道对它等于不存在。
 *    这里直接问一次官方 `getScheduleList`（**1 个请求**，整赛季一次返回），
 *    把已结束的场次补进状态表。
 *
 * ⚠️ 状态语义与 `sync.js: fetchKpl()` **共用同一份 KPL_STATE**，别各写一套
 *    （从 sync.js 导出来的，不是复制的）。
 * ⚠️ 失败返回空对象：KPL 官方接口无 SLA，快通道不能因为它挂掉。
 */
const kplScheduleRequests = new Map()
function loadKplSchedule(seasonid) {
  const key = String(seasonid || '')
  if (!kplScheduleRequests.has(key)) {
    kplScheduleRequests.set(key, postJSON(`${KPL}/getScheduleList`, { seasonid: key })
      .then(j => j && j.data && Array.isArray(j.data.list) ? j.data.list : []))
  }
  return kplScheduleRequests.get(key)
}

async function fetchKplStatus() {
  try {
    const { KPL_STATE: STATE, KPL_CANCELED: CANCELED } = require('./sync.js')
    const list = await loadKplSchedule('')
    const out = {}
    list.forEach((ev) => {
      if (!ev || !ev.scheduleid || ev.schedule_status === CANCELED) return
      const hs = Number(ev.team_a_score || 0)
      const as = Number(ev.team_b_score || 0)
      let status = STATE[ev.schedule_status] || 'upcoming'
      // 与 sync.js 一致的兜底：上游滞后（打完了还报 1）时按比分补成已结束
      if (status === 'upcoming' && hs + as > 0) status = 'finished'
      if (status !== 'finished') return
      out[`kpl-${ev.scheduleid}`] = { status: 'finished', hs, as }
    })
    return out
  } catch (err) {
    return {}
  }
}

async function fetchKplDetail(m) {
  const scheduleid = String(m.id).replace(/^kpl-/, '')
  const seasonid = m.seasonid || ''
  // 只传一个会被上游当成「查不到」，而且**不传参时返回「默认最新一场」看起来像成功**
  // —— 宁可跳过也不存错数据（用户红线：宁可不要，也不要错的）
  if (!scheduleid || !seasonid) return null
  const j = await postJSON(`${KPL}/getScheduleDetail`, { scheduleid, seasonid })
  // detail 没有状态字段。列表严格 4=完赛，不能从已有局分/本地状态猜已结束。
  let schedule = null
  try { schedule = (await loadKplSchedule(seasonid)).find(row => String(row.scheduleid) === scheduleid) }
  catch (err) { console.warn('[match-detail] KPL 完赛状态验证失败：', err && err.message) }
  return {
    id: m.id,
    comp: m.comp,
    fin: kplFinal(schedule, m),
    v: SCHEMA,
    ts: Date.now(),
    kpl: pickKplDetail(j, m),
    mvp: pickKplMvp(j, m, schedule),
  }
}

async function fetchDetail(m) {
  const slug = resolveSlug(m)
  if (!slug) return null
  const sport = BASKETBALL[m.comp] ? 'basketball' : 'soccer'
  const eid = String(m.id).split('-').pop()
  const j = await getJSON(`${ESPN}/${sport}/${slug}/summary?event=${eid}`)
  // 顺手把阵容里「还没中文名」的球员攒进池子（**零额外上游请求**），给 tools/player-names.js 播种用。
  // 副作用写在这里是因为只有这个函数手里有原始 summary；失败（null）时它是空操作。
  // 带上 m.comp：播种器据此按赛事排优先级（联赛/欧冠的球员比欧国联替补席值得先补）。
  noteRosterPlayers(j, null, m.comp)
  const homeId = m.home && m.home.id
  const awayId = m.away && m.away.id
  const form = pickForm(j, m.comp)
  const h2h = pickH2H(j, m.comp)
  if (h2h) {
    const hz = teamZh(homeId, m.home && m.home.name, m.comp)
    const az = teamZh(awayId, m.away && m.away.name, m.comp)
    let hw = 0
    let aw = 0
    let d = 0
    h2h.list.forEach((e) => {
      const hs = Number(e.hs)
      const as = Number(e.as)
      if (!Number.isFinite(hs) || !Number.isFinite(as)) return
      if (hs === as) { d += 1; return }
      const homeWon = hs > as
      const ourSide = e.ho === hz ? 'h' : (e.ho === az ? 'a' : '')
      if (ourSide === 'h') { if (homeWon) hw += 1; else aw += 1 }
      else if (ourSide === 'a') { if (homeWon) aw += 1; else hw += 1 }
    })
    const parts = []
    if (hw) parts.push(`${hz} ${hw} 胜`)
    if (aw) parts.push(`${az} ${aw} 胜`)
    if (d) parts.push(`${d} 平`)
    h2h.total = h2h.list.length
    h2h.summary = parts.length ? `近 ${h2h.list.length} 次交手 ${parts.join(' · ')}` : ''
  }
  // 精简模式：只留事件 + 统计（详见 SLIM_DETAIL 注释）
  const slim = !!SLIM_DETAIL[m.comp]
  const out = {
    id: m.id,
    comp: m.comp,
    fin: espnFinal(j, m),
    v: SCHEMA, // 抽取逻辑版本，变了就重抓一次
    ts: Date.now(), // 抓取时刻：未开赛的场次据此判断要不要刷新
    events: pickEvents(j, homeId),
    form: slim ? { home: [], away: [] } : { home: form[String(homeId)] || [], away: form[String(awayId)] || [] },
    h2h: slim ? null : h2h,
    stats: pickStats(j, homeId),
    lineups: slim ? null : pickLineups(j, homeId),
    // 🔴 只有篮球有（足球的球员维度数据在 `rosters` 里，已由 lineups 覆盖）
    box: BASKETBALL[m.comp] ? pickBasketballPlayers(j, homeId) : null,
    mvp: BASKETBALL[m.comp] ? pickBasketballMvp(j, m) : pickFootballMvp(j, m),
  }
  // 🔴 事故四（写入侧）：已完赛却一块内容都没有 = 上游给了残缺响应，
  //    当成失败返回 null —— 这样既不会覆盖云端已有的好数据，也不会造出新的永久空壳。
  if (out.fin && !hasContent(out)) return null
  return out
}

/* --------------------------- 云端已抓名单 --------------------------- */

/**
 * 从云端读回已经抓过的比赛，避免重复下载。
 * 只读，失败就当作「全部没抓过」——最坏情况是多抓一轮，不会出错。
 */
async function loadCaptured() {
  const captured = {}
  const buckets = {}
  let archiveReadOk = false
  try {
    const { createWorkBuddyCloud } = require('@tencent-ai/workbuddy-cloud-sdk')
    const cloud = createWorkBuddyCloud({
      endpoint: publicConfig.endpoint,
      publishableKey: publicConfig.publishableKey,
    })
    const { data, error } = await cloud.database.from('match_detail').select('id, day, payload')
    if (error || !Array.isArray(data)) throw new Error((error && error.message) || '详情日桶响应无效')
    archiveReadOk = true
    ;(data || []).forEach((row) => {
      buckets[row.id] = { day: row.day, payload: row.payload || {}, original: JSON.stringify(row.payload || {}) }
      Object.keys(row.payload || {}).forEach((k) => {
        if (row.payload[k]) captured[k] = row.payload[k]
      })
    })
  } catch (err) {
    console.warn('[match-detail] ⚠ 读云端已抓名单失败，本次按全量抓：', (err && err.message) || err)
  }
  return { captured, buckets, archiveReadOk }
}

/* ------------------------------- 主流程 ------------------------------- */

function dayKey(iso) {
  // 统一按北京时间归档，与小程序展示口径一致
  const d = new Date(new Date(iso).getTime() + 8 * 3600 * 1000)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}${m}${day}`
}

/**
 * 判断这场要不要重新抓 —— 全量重抓的话一天 1~2GB 流量会被 ESPN 限流
 *   进行中：每班重抓（比分在变）
 *   已结束：抓一次就够（事件不会变）
 *   未开赛：12 小时一次（近况/交锋变化慢，而且赛前 ESPN 也没更多东西可给）
 */
function needsFetch(m, captured, now = Date.now()) {
  // --force：连已结束的比赛也重抓（改过 SCHEMA 或要补齐阵容球员池时用）
  if (FORCE) return true
  if (m.status === 'live' || m.status === 'inprogress') return true
  const prev = captured[m.id]
  if (!prev) return true
  // 老版本抽出来的数据（比如早期没过滤未开赛交锋）强制重抓一次
  if (prev.v !== SCHEMA) return true
  if (m.status === 'finished') {
    // 🔴 补抓四类「壳数据」（详见文件头注释）：
    //   ① 所有赛事：抓的时候比赛还没结束（prev.fin === false）→ 打完必须补一次
    //   ② KPL：空值（上游结算延迟，抓早了 round_details 是空的）
    //   ③ KPL：局数不足（live 时抓过一次只存了已打完的局）
    //   ④ 所有赛事：已完赛但整份 payload 一块内容都没有（上游残缺响应，事故四）
    //   ⚠️ 不能每班都试（15 分钟一次太浪费）→ 开赛 48 小时内、每 2 小时补一次，过期认了。
    const t = Date.parse(m.start)
    const inWindow = Number.isFinite(t) && (now - t < RETRY_WINDOW_MS
      || (worldsArchive.isWorlds2026(m) && worldsArchive.archiveActive(now)))
    // 「已完赛但 payload 还是壳吗」—— 判据集中算一次，供两处用：
    //   · 决定这次要不要重抓（下面 return true）
    //   · 决定重抓的**间隔**（壳按 15 分钟，非壳按 2 小时）
    // ⚠️ 放在 gap 判定之前，因为壳的间隔要单独放宽（见下面的 🔴）。
    // ⚠️⚠️ 「已完赛但内容空」必须卡在 EMPTY_RETRY_WINDOW_MS 内，否则会和「box / lineups 裁剪」打架：
    //    超过 LINEUP_KEEP_DAYS 的桶在推送前会被**主动摘掉** lineups 和 box（包体积红线），
    //    摘完的 payload 看起来跟「残缺响应」一模一样（实测 10-05 两场 NBA 就是这种）。
    //    若不限制，这类桶会在 48h 内被反复重抓，抓回来又被裁掉 —— 纯浪费请求量。
    //    而真正的残缺响应在开赛当天就会被发现，24h 足够补上。
    const emptyShell = now - t < EMPTY_RETRY_WINDOW_MS && !hasContent(prev)
    let shell = prev.fin === false || emptyShell
    // 名单/比赛统计可能晚于比分结算；投票数据在 48h 内独立补抓。
    if (!isLol(m.comp) && (!prev.mvp || prev.mvp.v !== 1 || prev.mvp.complete !== true)) shell = true
    if (isLol(m.comp) && (!prev.lol || !prev.lol.complete || prev.lol.playerVersion !== 1)) shell = true
    if (isLol(m.comp) && m.comp !== 'agames' && (!prev.lol || !prev.lol.winnerComplete)) shell = true
    if (m.comp === 'kpl') {
      // 局数完整性：已存局数 < 主队得分 + 客队得分（3:0 → 该有 3 局）。
      // **有数据 ≠ 数据完整**（见文件头事故二）。
      // ⚠️ `prev.kpl` 可能是 null（上游结算延迟时抓的空值壳）→ 取 list 前必须先判。
      const need = Number((m.home && m.home.score) || 0) + Number((m.away && m.away.score) || 0)
      const have = (prev.kpl && Array.isArray(prev.kpl.list)) ? prev.kpl.list.length : 0
      if (prev.kpl == null || (need > 0 && have < need)) shell = true
    }
    // 🔴🔴 壳的补抓间隔必须按快通道（15 分钟）算，**不能被常规的 2 小时闸挡住**。
    //    2026-10-11 TTG vs EDG 实测：18:31 那班抓到 2 局（比赛进行中，live 分支每班都重抓），
    //    比赛 ~19:52 打完，而 **20:01 那一班恰好吃的是常规闸**（距 18:31 只有 90 分钟 < 120）
    //    → 明明是壳（`fin:false`、2/5 局）却被挡下 → 用户点进详情只看到前两局，一直干等。
    //    走快通道的那班（`--fast`，15 分钟闸）本可以补上，但「主闸放行 / 跳过」哪一班先轮到
    //    是随机的 —— 壳的判据必须在**两条路径上都生效**才算真的修好。
    //    ⚠️ 不会因此增加请求量：常规路径只在主闸放行那一班跑（约 90 分钟一班），
    //       所以 15 分钟闸对它等于「每次都放行」，与原来最多 2 小时一次的频率同量级；
    //       而壳本身就是短暂状态（补抓一次 `fin` 就变 true / 局数就齐了）。
    const gapOk = now - (prev.ts || 0) > ((FAST || shell) ? FAST_GAP_MS : RETRY_GAP_MS)
    if (!inWindow || !gapOk) return false
    if (shell) return true
    return false
  }
  return now - (prev.ts || 0) > UPCOMING_REFRESH_MS
}

async function main() {
  const matches = decodeSnapshot(require('../data/matches.js'))
  const list = Array.isArray(matches) ? matches : matches.matches || []
  const now = Date.now()

  // 快通道：用最新状态覆盖旧快照（详见 STATUS_JSON 的注释）
  if (STATUS_JSON) {
    let ov = null
    try {
      ov = JSON.parse(fs.readFileSync(STATUS_JSON, 'utf8'))
    } catch (err) {
      console.warn('[match-detail] ⚠ 状态覆盖表读取失败，退回本地快照：', (err && err.message) || err)
    }
    if (ov && Object.keys(ov).length) {
      let hit = 0
      list.forEach((m) => {
        const o = ov[m.id]
        if (!o) return
        if (o.status) m.status = o.status
        if (m.home && o.hs != null) m.home.score = o.hs
        if (m.away && o.as != null) m.away.score = o.as
        hit += 1
      })
      console.log(`[match-detail] 快通道：${Object.keys(ov).length} 条最新状态，命中 ${hit} 场`)
    }
  }

  const { captured, buckets, archiveReadOk } = await loadCaptured()
  if (!archiveReadOk && worldsArchive.archiveActive(now)) {
    // 读失败时重建整个日桶会覆盖尚未读回的 Worlds 数据；保留云端原行等待下一班。
    console.warn('[match-detail] ⚠ 无法完整读取日桶，跳过本轮详情生成以保护 Worlds2026 归档')
    return process.exit(3)
  }
  // 先保存赛程元数据（包括未开赛）；赛程滑动窗口移出之后仍能恢复分享与专题列表。
  list.forEach(m => {
    if (!worldsArchive.isWorlds2026(m) || !worldsArchive.archiveActive(now)) return
    const key = `d-${dayKey(m.start)}`
    if (!buckets[key]) buckets[key] = { day: dayKey(m.start), payload: {} }
    const old = buckets[key].payload[m.id] || { id: m.id, comp: m.comp, v: SCHEMA, ts: 0, fin: false }
    old.match = worldsArchive.matchMetadata(m)
    buckets[key].payload[m.id] = old
    captured[m.id] = old
  })
  const seen = new Set(list.map(m => m.id))
  Object.values(captured).forEach(d => {
    if (worldsArchive.archivedEntry(d, now) && !seen.has(d.id)) { list.push(d.match); seen.add(d.id) }
  })
  const targets = list.filter((m) => {
    // ⚠️ 必须走 resolveSlug（含比赛自带的 slug），只查 SLUG 表会把中国国字号漏掉
    //    KPL 走另一条链路（官方 getScheduleDetail），不在 SLUG 表里
    if (!resolveSlug(m) && m.comp !== 'kpl' && !isLol(m.comp)) return false
    const t = new Date(m.start).getTime()
    if (Number.isNaN(t)) return false
    if (isLol(m.comp)) return m.status === 'finished' && (now - t < KEEP_DAYS * 24 * 3600 * 1000
      || (worldsArchive.isWorlds2026(m) && worldsArchive.archiveActive(now)))
    if (m.comp === 'kpl') {
      // 单局信息只在开打之后才存在，未开赛抓不到任何东西
      return m.status === 'finished' || m.status === 'live' || m.status === 'inprogress'
    }
    // 🔴 精简赛事（friendly / cnl）**赛前不抓**：它们只存事件 + 统计，
    //    而未开赛时这两块都是空的 → 抓出来是纯空壳，写入侧 hasContent() 会直接丢掉，
    //    等于白打一次上游。省掉这一整类无意义的请求。
    if (SLIM_DETAIL[m.comp] && m.status === 'upcoming') return false
    if (m.status === 'finished') return now - t < FINISHED_MS + 6 * 3600 * 1000
    if (m.status === 'live' || m.status === 'inprogress') return true
    // 赛前预览：ESPN 对未开赛的比赛照样给 lastFiveGames / seasonseries，
    // 只是没有事件和统计 —— 页面已有 hasTimeline / hasStats 判断会自动隐藏那两块
    return m.status === 'upcoming' && t - now < UPCOMING_MS
  })

  buildTeamIndex(list)
  const todo = targets.filter((m) => needsFetch(m, captured))
  console.log(`[match-detail] 目标 ${targets.length} 场，其中待抓 ${todo.length} 场（进行中每班重抓）`)

  let ok = 0
  const failed = []
  await mapLimit(todo, 4, async (m) => {
    try {
      const d = isLol(m.comp) ? await fetchLolDetail(m,undefined,Date.now(),undefined,captured[m.id])
        : m.comp === 'kpl' ? await fetchKplDetail(m) : await fetchDetail(m)
      if (!d) return
      if (worldsArchive.isWorlds2026(m) && worldsArchive.archiveActive(now)) d.match = worldsArchive.matchMetadata(m)
      const key = `d-${dayKey(m.start)}`
      if (!buckets[key]) buckets[key] = { day: dayKey(m.start), payload: {} }
      buckets[key].payload[m.id] = d
      ok += 1
    } catch (err) {
      failed.push(`${m.id}: ${(err && err.message) || err}`)
    }
  })

  // 清理过期桶：本地不删云端行，交给 cloud-sync 在推送后处理
  const cutoffOf = (days) => {
    const d = new Date(now - days * 24 * 3600 * 1000 + 8 * 3600 * 1000)
    return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`
  }
  const cutoff = cutoffOf(KEEP_DAYS)
  // ⚠️ 阵容 / 单场球员数据的窗口比整桶的保留期短得多（包体积红线，见 LINEUP_KEEP_DAYS）。
  //    超过窗口的桶把 lineups / box 摘掉再推 —— 已结束的比赛不会被重抓，
  //    不主动裁的话它会一直躺在桶里占着包体积。
  const lineupCutoff = cutoffOf(LINEUP_KEEP_DAYS)

  const touched = []
  let lineups = 0
  let boxes = 0
  Object.keys(buckets).forEach((id) => {
    const day = String(id).slice(2)
    const payload = worldsArchive.prunePayload(buckets[id].payload, day, now)
    const staleLineups = day < lineupCutoff
    // 清掉已经不再抓详情的赛事（比如后来决定不抓的国际友谊赛），
    // 否则这些行会一直被推到云端、也一直占着包体积
    Object.keys(payload).forEach((k) => {
      const d = payload[k]
      if (!detailCapable(d && d.comp)) { delete payload[k]; return }
      if (staleLineups && d && d.lineups) d.lineups = null
      if (staleLineups && d && d.box) d.box = null
      if (d && d.lineups) lineups += 1
      if (d && d.box) boxes += 1
    })
    if (!Object.keys(payload).length) return
    touched.push({ id, day, payload, changed: day >= cutoff || buckets[id].original !== JSON.stringify(payload) })
  })

  const out = {
    generatedAt: new Date().toISOString(),
    archiveReadOk,
    buckets: touched,
    stats: {
      targets: targets.length,
      fetched: ok,
      failed: failed.length,
      buckets: touched.length,
      lineups,
      boxes,
    },
  }
  const file = path.join(__dirname, '..', 'data', 'match-details.js')
  // LOL 统计只在云端；既有详情仍保留包内兜底，避免扩充稀缺的小程序包。
  const bundled = { ...out, buckets: touched.filter(b => b.day >= cutoff).map(b => ({ id: b.id, day: b.day,
    payload: Object.fromEntries(Object.entries(b.payload).filter(([, d]) => !isLol(d.comp)).map(([key, d]) => {
      // MVP 从云端读取；不将重复球员统计打进稀缺的小程序包。
      const { mvp, ...fallback } = d
      return [key, fallback]
    })),
  })) }
  fs.writeFileSync(
    file,
    `// 自动生成，请勿手改：由 tools/match-detail.js 写入\nmodule.exports = ${JSON.stringify(bundled)}\n`,
    'utf8'
  )
  const size = Math.round(fs.statSync(file).size / 1024)
  console.log(`[match-detail] 抓取成功 ${ok} 场，失败 ${failed.length} 场，${touched.length} 个日桶 / 阵容 ${lineups} 场 / ${size}KB`)
  savePlayerPool()
  const cloudFile = path.join(__dirname, '..', '.workbuddy', 'match-details-cloud.json')
  fs.mkdirSync(path.dirname(cloudFile), { recursive: true })
  fs.writeFileSync(cloudFile, JSON.stringify(out))
  if (failed.length) console.warn('[match-detail] 失败场次：', failed.slice(0, 6).join(' | '))
  if (!ok) {
    console.warn('[match-detail] ⚠ 本轮没有抓到任何详情，不覆盖已有数据')
    process.exit(3)
  }
}

// ⚠️ 只在直接执行时跑 main —— smoke.js 会 require 本文件来测纯函数，
//    不守卫的话一 require 就整轮抓取（与 sync.js 同样的坑）
if (require.main === module) {
  main().catch((err) => {
    console.error('[match-detail] 未预期错误：', err && err.stack ? err.stack : err)
    process.exit(1)
  })
}

module.exports = { SCHEMA, SLUG, LINEUP_KEEP_DAYS, BASKET_STAT_LABELS, PLAYER_POOL_FILE, keepEvent, zhEvent, briefOf, dayKey, pickEvents, pickForm, pickH2H, pickStats, pickLineups, pickBasketballPlayers, pickKplDetail, fetchKplDetail, fetchKplStatus, fetchDetail, posGroup, resolveSlug, detailCapable, hasContent, needsFetch, isPlayed, teamZh, noteRosterPlayers, savePlayerPool, positiveMinutes, espnFinal, kplFinal, pickBasketballMvp, pickFootballMvp, pickKplMvp }
