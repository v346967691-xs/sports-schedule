// One prediction per NBA event on this device. Collections reference IDs only.
const KEY = 'nba-picks-v1'
const names = require('./nba-names')
const normalize = require('./match-status').normalize
const url = '/pages/predictions/predictions'
const byTime = (a,b) => Date.parse(a.start) - Date.parse(b.start) || a.id.localeCompare(b.id)
function eligible(m, now = Date.now()) {
  return !!(m && m.comp === 'nba' && m.status === 'upcoming' && Date.parse(m.start) > now &&
    !/取消|延期|延迟|暂停|postpon|cancel|delay/i.test(m.statusText || '') &&
    m.home && m.away && names.SHORT[m.home.id] && names.SHORT[m.away.id] && String(m.home.id) !== String(m.away.id))
}
function team(t) {
  return {id:String(t.id), name:names.SHORT[t.id], abbr:t.abbr || names.SHORT[t.id],
    color:/^#[0-9a-f]{6}$/i.test(t.color) ? t.color : '#24438a'}
}
function snapshot(m) {
  return {id:m.id, start:m.start, date:m.date, time:m.time, home:team(m.home), away:team(m.away)}
}
function read() {
  const db = wx.getStorageSync(KEY)
  if (!db) return {picks:{}, lists:[]}
  if (!db.picks || !Array.isArray(db.lists)) throw Error('本机预测记录无法读取')
  return db
}
function write(db) {
  try { wx.setStorageSync(KEY, db) }
  catch (_) { throw Error('本机保存失败，请检查存储空间') }
}
function settle(db, matches) {
  let changed = false
  for (const raw of matches) {
    const p = db.picks[raw.id]
    if (!p || raw.comp !== 'nba') continue
    const m = normalize(raw)
    if (!m.home || !m.away) continue
    const sides=[String(m.home.id),String(m.away.id)]
    if (!sides.includes(p.home.id) || !sides.includes(p.away.id)) continue
    const a = m.home.score, b = m.away.score
    const observed=Number(m._liveAt || m._snapshotAt || 0)
    if (p.observed && observed < p.observed) continue
    const next = {...p}
    if (m.status === 'canceled') {
      next.result = 'void'
      next.score = ''
    } else if (m.status === 'finished' && Number.isFinite(a) && Number.isFinite(b) && a !== b) {
      next.score = a + ' : ' + b
      next.result = String(a>b ? m.home.id : m.away.id) === p.winner ? 'hit' : 'miss'
    } else if (p.result || p.locked) continue
    else if (m.status === 'live' || m.status === 'finished') next.locked = true
    if (next.result && (next.result!==p.result || next.score!==p.score)) next.observed=observed
    if (m.start && m.date && m.time && names.SHORT[m.home.id] && names.SHORT[m.away.id]) Object.assign(next,snapshot(m))
    if (JSON.stringify(next) !== JSON.stringify(p)) {
      db.picks[p.id] = next
      changed = true
    }
  }
  return changed
}
function sync(matches) {
  const db = read()
  if (Object.keys(db.picks).length && settle(db, matches)) write(db)
  return db
}
// Background updates must never interfere with normal score refresh.
function observe(matches) {
  if (typeof wx === 'undefined' || !wx.getStorageSync) return
  try { sync(matches) } catch (e) { console.warn('[NBA预测]',e.message) }
}
function editable(m,p,now) {
  return eligible(m,now) && !(p && (p.result || p.locked))
}
function save(matches, choices, teamId = '', now = Date.now()) {
  const db = sync(matches)
  const map = new Map(matches.map(m=>[m.id,m]))
  const ids = Object.keys(choices)
  if (!ids.length) throw Error('请先选择胜方')
  for (const id of ids) {
    const m = map.get(id)
    const p = db.picks[id]
    if (!editable(m,p,now)) throw Error('有比赛已锁定或变更，请重新选择')
    const winner = String(choices[id])
    const sides = [String(m.home.id),String(m.away.id)]
    if (!sides.includes(winner) || (teamId && !sides.includes(teamId))) throw Error('球队已变更，请重新选择')
    if (!p || p.winner !== winner) db.picks[id] = {...snapshot(m),winner,at:now}
  }
  ids.sort()
  const key = teamId + ':' + ids.join(',')
  // Repeated saves of the same set do not duplicate a record.
  const same = l => l.teamId === teamId && l.ids.slice().sort().join(',') === ids.join(',')
  db.lists = db.lists.filter(l=>!same(l))
  db.lists.unshift({key,teamId,ids,at:now})
  write(db)
  return db
}
function change(matches,id,winner,now=Date.now()) {
  const m = matches.find(x=>x.id===id)
  const db = sync(matches)
  const p = db.picks[id]
  if (!editable(m,p,now)) throw Error('比赛已锁定或变更')
  if (!p) return save(matches,{[id]:winner},'',now)
  if (winner) {
    if (![p.home.id,p.away.id].includes(winner)) throw Error('球队已变更')
    p.winner = winner
    p.at = now
  } else {
    delete db.picks[id]
    db.lists.forEach(l=>{l.ids=l.ids.filter(x=>x!==id)})
    const seen = new Set()
    db.lists = db.lists.filter(l=>{
      l.key=l.teamId+':'+l.ids.join(',')
      if (!l.ids.length || seen.has(l.key)) return false
      seen.add(l.key)
      return true
    })
  }
  write(db)
  return db
}
function stats(rows) {
  let hits=0, total=0, pending=0, streak=0, best=0
  for(const p of rows.slice().sort(byTime)) {
    if (!p.result) { pending++; continue }
    if (p.result==='void') continue
    total++
    if (p.result==='hit') { hits++; streak++; best=Math.max(best,streak) }
    else streak=0
  }
  return {hits,total,pending,streak,best,rate:total ? Number((100*hits/total).toFixed(1))+'%' : '—'}
}
function label(p) { return p.winner===p.home.id ? p.home.name : p.away.name }
function choose(m,p,done) {
  if (!editable(m,p)) return wx.showToast({title:'比赛已锁定',icon:'none'})
  const sides = [team(m.home),team(m.away)]
  const items = sides.map(t=>t.name+'胜'+(p && t.id===p.winner?'（已选）':''))
  if (p) items.push('取消本场预测')
  wx.showActionSheet({itemList:items,success:res=>{
    try {
      const side = sides[res.tapIndex]
      const db = change(require('./data').matches(),m.id,side && side.id)
      done(db)
      wx.showToast({title:side?'预测已保存':'预测已取消',icon:'none'})
    } catch(e) { wx.showToast({title:e.message,icon:'none'}) }
  }})
}
module.exports = {url,byTime,eligible,editable,snapshot,read,sync,observe,save,change,stats,label,choose}
