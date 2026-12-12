/** Offline forecast from two official balance snapshots of the SAME application and cycle. */
function forecast(input) {
  const { limit, start, end, samples } = input
  const begin = Date.parse(start), finish = Date.parse(end)
  if (!Number.isFinite(limit) || !(limit > 0) || !(finish > begin) || !Array.isArray(samples) || samples.length < 2) throw Error('Need cycle boundaries, limit and at least two official balance samples')
  if (samples.some(row => !row || row.used === null || row.used === '' || row.used === undefined)) throw Error('Official used points must be provided')
  const rows = samples.map(row => ({ at: Date.parse(row.at), used: Number(row.used) })).sort((a,b) => a.at-b.at)
  if (rows.some(row => !Number.isFinite(row.at) || row.at < begin || row.at >= finish || !Number.isFinite(row.used) || row.used < 0 || row.used > limit)) throw Error('Samples must belong to this cycle and quota')
  if (rows.some((row,i) => i && (row.at <= rows[i-1].at || row.used < rows[i-1].used))) throw Error('Duplicate time, reset or adjustment detected; split the observation period')
  const first=rows[0], last=rows.at(-1), days=(last.at-first.at)/86400000
  const pointsPerDay=(last.used-first.used)/days, daysLeft=(finish-last.at)/86400000
  const reserve = input.reserve === undefined ? limit * 0.2 : input.reserve
  if (!Number.isFinite(reserve) || reserve < 0 || reserve >= limit) throw Error('Invalid reserve')
  const projected=last.used+pointsPerDay*daysLeft, target=limit-reserve
  // Use a complete 72h+ interval, starting as close as possible to the 72h boundary.
  const day = 86400000
  const base = rows.filter(row => last.at - row.at >= 3 * day).at(-1)
  const safeDaily = Math.max(0, (target - last.used) / daysLeft)
  const rate = base ? (last.used - base.used) * day / (last.at - base.at) : null
  const review = {
    reserve, safeDaily, daysLeft,
    sampleDays: base ? (last.at - base.at) / day : null,
    pointsPerDay: rate,
    status: !base ? 'need-72h' : rate * daysLeft >= limit - last.used ? 'projected-over-quota'
      : rate > safeDaily ? 'reserve-at-risk' : 'within-target',
  }
  if (input.windowIds !== undefined) {
    if (!Array.isArray(input.windowIds) || !input.windowIds.every(id => Number.isSafeInteger(id) && id >= 0)) {
      throw Error('Expected numeric five-minute window IDs')
    }
    // Exclude the unfinished bucket. Missing runs cannot be inferred from the supplied IDs.
    const endId = Math.floor(last.at / 300000)
    review.observedWindows24h = new Set(input.windowIds.filter(id => id >= endId - 288 && id < endId)).size
    review.windowWarning = review.observedWindows24h >= 93
  }
  return { diagnosticOnly: false, basis: 'user-supplied official billing samples', observationDays: days,
    pointsPerDay, remaining: limit-last.used, projectedCyclePoints: projected, target,
    dailyBudgetToTarget: safeDaily, review,
    daysUntilExhaustion: pointsPerDay > 0 ? (limit-last.used)/pointsPerDay : null,
    status: projected > limit ? 'projected-over-quota' : projected > target ? 'reserve-at-risk' : 'within-target',
    representativeWeek: days >= 7 }
}
if (require.main === module) {
  try { console.log(JSON.stringify(forecast(JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'))), null, 2)) }
  catch(error) { console.error('[quota-budget]', error.message); process.exitCode=1 }
}
module.exports={forecast}
