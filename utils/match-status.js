// 2027 男足亚洲杯已改至 12 月 23 日。仅屏蔽北京时间 1 月旧档期，
// 包括无延期标签的淘汰赛。不要按 ID 永久屏蔽，改期后可能复用同一 ID。
const oldStart = Date.parse('2027-01-01T00:00:00+08:00')
const oldEnd = Date.parse('2027-02-01T00:00:00+08:00')
function obsoleteAsianCup(m) {
  if (!m) return false
  const national = m.comp === 'chn' && (m.slug === 'afc.asian.cup' ||
    (m.format && m.format.event === 'afc.asian.cup:2027') ||
    (!m.slug && (/^亚洲杯(?:\s*·|$)/.test(m.stage || '') || /^chn-401872(244|255|267)$/.test(m.id || ''))))
  if (m.comp !== 'asiacup' && !national) return false
  const t = Date.parse(m.start || '')
  return Number.isFinite(t) ? t >= oldStart && t < oldEnd : /^2027-01-/.test(m.date || '')
}

// 延期等待重排；短时开赛延迟和比赛暂停仍按原规则处理。
function postponed(m) {
  return !!m && (m.status === 'postponed' || /延期|推迟|postpon/i.test(m.statusText || ''))
}
function schedulable(m) {
  return !!m && !obsoleteAsianCup(m) && !postponed(m)
}

/** ESPN post 也包含取消/延期，不能直接等同于完赛。 */
function fromEspn(type) {
  type=type||{}
  const text=[type.name,type.description,type.shortDetail,type.detail].join(' ')
  if(/cancel|abandon/i.test(text))return {status:'canceled',statusText:'已取消'}
  if(/postpon/i.test(text))return {status:'upcoming',statusText:'已延期'}
  if(/suspend|delay/i.test(text))return {status:type.state==='in'?'live':'upcoming',statusText:/suspend/i.test(text)?'比赛暂停':'开赛延迟'}
  if(/retir|withdraw/i.test(text))return {status:'finished',statusText:'退赛'}
  if(/walk.?over/i.test(text))return {status:'finished',statusText:'不战而胜'}
  return {status:type.state==='in'?'live':type.state==='post'&&type.completed!==false?'finished':'upcoming',statusText:type.state==='post'&&type.completed===false?'待开赛':''}
}
function normalize(match) {
  if(!match)return match
  const text=String(match.statusText||'')
  const status=/取消|cancel|abandon/i.test(text)?'canceled':postponed(match)?'upcoming':/延迟|delay/i.test(text)&&match.status!=='live'?'upcoming':match.status
  if (match.status === 'postponed') return {...match, status, statusText: '已延期', winnerId: undefined}
  if(status===match.status)return match
  const next={...match,status}
  if(status!=='finished')delete next.winnerId
  return next
}
module.exports={fromEspn,normalize,obsoleteAsianCup,postponed,schedulable}
