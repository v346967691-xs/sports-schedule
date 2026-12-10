/** 统一赛事覆盖范围；等级元数据仍保留，供旧缓存和冠名赛事识别。 */
let current
function weekly() {
  if (!current) {
    try { current = require('../data/tennis-rankings').weekly || {} } catch (_) { current = {} }
  }
  return current
}
function setCalendar(tour, rows) {
  const calendars = weekly()
  calendars[tour] = { ...(calendars[tour] || {}), tournaments: require('./tennis-levels').mergeCalendar(calendars[tour]?.tournaments, rows) }
}
// 低级别赛事一并排除：ITF 巡回赛、WTA 125、ATP Challenger。
// 🔴 2026-12-10 为什么加（不只是内容问题，是成本问题）：
//    ① 主巡回赛休赛期（ATP Finals 11-23、WTA Finals 11-16 结束）之后，上游能抓到的**只剩这些**，
//       等于零产品价值却全额占着负载；
//    ② ITF / 125 分站散在 7×24 各个时区 ⇒ scanTennis 几乎每一轮都能看到 state=in ⇒
//       live-watch 的 `idle` 计数永远归零 ⇒ 班次不再走「连续 3 轮无 live 就早退」，
//       48 班/天全部跑满计费窗口。日志实证：12-09 只有 8/48 班早退、12-10 目前 2/20。
// ③ 只挡等级不够：上游常给空等级（event.level 缺失、日历里也查不到），所以要同时按名称兜底。
// 🔴 2026-12-10 追加「Next Gen / Laver Cup / Hopman」：
//    `Next Gen ATP Finals`（U21 年终赛，2023 起不计分）在 ESPN 的 atp scoreboard 里**带空等级**，
//    既不是 250 也不含 125/ITF 字样，于是绕过了「只拉 500 以上」这条本来就在执行的规则 ——
//    它就是靠这个空档漏进来的。Laver Cup / Hopman Cup 是表演赛，同理不该进。
// ⚠️ 这里用的是**黑名单**（fail-open）：等级解析不出来时默认放行，宁可漏挡也不静默丢掉正规赛事。
//    代价是每出现一个「非巡回赛 + 空等级」的新赛事都可能漏进来 —— 发现一个就往这里加一个。
//    **不要改成白名单**：ESPN 很多正规赛事（尤其大满贯）也不给等级，改白名单会静默丢赛程。
const LOW_LEVEL = /\bITF\b|\b125K?\b|CHALLENGER|NEXT GEN|LAVER CUP|HOPMAN/i

function excluded(level) {
  const value = String(level == null ? '' : level).replace(/\s+/g, ' ').trim()
  if (!value) return false
  if (LOW_LEVEL.test(value)) return true
  return /^(?:(?:ATP|WTA)\s*)?250$/i.test(value)
}
function allows(match, calendars = weekly()) {
  if (!match || !['atp', 'wta'].includes(match.comp)) return true
  const name = String(match.stage || match.name || '').split('·')[0].trim()
  if (LOW_LEVEL.test(name)) return false
  const level = match.eventLevel || match.level || require('./tennis-rankings').eventLevel(
    calendars[match.comp]?.tournaments, match.comp, name,
    match.date || match.start || match.eventStart)
  return !excluded(level)
}
function eventAllowed(event, tour) {
  return allows({ comp: tour, stage: event.name, start: event.date, level: event.level })
}
module.exports = { allows, excluded, eventAllowed, setCalendar, LOW_LEVEL }
