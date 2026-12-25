const data = require('../../utils/data')
const picks = require('../../utils/nba-picks')
const fmt = require('../../utils/format')
const names = require('../../utils/nba-names')
const poster = require('./poster')
const toast = title => wx.showToast({title,icon:'none'})
const shortDate = d => d.slice(5).replace('-','/')
const results = {hit:'命中',miss:'未中',void:'作废'}
const teamNames = names.ROWS.map(r=>r[1])

Page({
  data:{
    history:false, mode:'day', range:5, teamNames, filters:['全部','待赛果','已结束'],
    filter:0, count:0, rows:[], dates:[], lists:[], openKey:'', busy:false
  },
  onLoad(q) {
    this.drafts = {team:{},day:{}}
    this.teamId = names.SHORT[q.team] ? String(q.team) : '13'
    this.date = q.date || ''
    this.anchor = this.date
    this.setData({history:q.history==='1',mode:q.team?'team':'day'})
    if (this.data.history) wx.setNavigationBarTitle({title:'我的 NBA 预测'})
  },
  onShow() {
    this.redraw()
    clearInterval(this.timer)
    // Read only the shared in-memory schedule, including updates made by the app.
    this.timer = setInterval(()=>this.redraw(),30000)
  },
  onHide() { clearInterval(this.timer) },
  onUnload() { clearInterval(this.timer) },
  redraw() {
    try {
      const all = data.matches()
      const db = picks.sync(all)
      if (this.data.history) return this.history(db,all)
      const now = Date.now()
      const available = all.filter(m=>picks.editable(m,db.picks[m.id],now)).sort(picks.byTime)
      const isTeam = this.data.mode==='team'
      const id = this.teamId
      const dates = [...new Set(available.map(m=>m.date))]
      const first = Math.max(0,dates.indexOf(this.anchor))
      const offset = first < 7 ? 0 : Math.min(first,Math.max(0,dates.length-7))
      const shown = dates.slice(offset,offset+7)
      if (!shown.includes(this.date)) this.date = shown[0] || ''
      const range = this.data.range
      const pool = isTeam ? available.filter(m=>[String(m.home.id),String(m.away.id)].includes(id)).slice(0,range||undefined)
        : available.filter(m=>shown.includes(m.date))
      const draft = this.drafts[this.data.mode]
      // Returning from history must not revive a cancelled pick or undo an edit.
      if(this.saved) {
        for(const choices of Object.values(this.drafts)) {
          for(const key of Object.keys(choices)) {
            if (!this.saved[key] || choices[key]!==this.saved[key].winner) continue
            if (db.picks[key]) choices[key]=db.picks[key].winner
            else delete choices[key]
          }
        }
      }
      this.saved=db.picks
      const ids = new Set(pool.map(m=>m.id))
      for (const key of Object.keys(draft)) if (!ids.has(key)) delete draft[key]
      const rows = pool.filter(m=>isTeam || m.date===this.date).map(m=>{
        const r = picks.snapshot(m)
        const home = r.home.id===id
        return {...r,day:shortDate(m.date),loc:home?'主场':'客场',opp:home?r.away:r.home,
          choice:draft[r.id] || '',saved:db.picks[r.id]?picks.label(db.picks[r.id]):''}
      })
      const selected = Object.values(draft)
      const team = rows.length ? (rows[0].home.id===id?rows[0].home:rows[0].away) : null
      const standing = isTeam && data.teamStanding('nba',id)
      const form = isTeam ? data.teamForm('nba',id,10) : []
      const wins = selected.filter(x=>x===id).length
      const summary = form.length ? '近 '+form.length+' 场 '+form.filter(x=>x.result==='W').length+' 胜 '+form.filter(x=>x.result==='L').length+' 负' : 'NBA'
      this.setData({rows,day:this.date,dates:shown.map(d=>({date:d,label:shortDate(d),week:fmt.weekdayLabel(d)})),
        dateLabel:fmt.dayLabel(this.date),team,teamId:id,teamIndex:teamNames.indexOf(names.SHORT[id]),
        teamName:names.aliases(id)[1],summary:(standing && standing.pos?'排名第 '+standing.pos+' · ':'')+summary,
        count:selected.length,dayCount:new Set(pool.filter(m=>draft[m.id]).map(m=>m.date)).size,
        todayCount:rows.filter(r=>r.choice).length,wins,losses:selected.length-wins})
    } catch(e) { toast(e.message) }
  },
  switchMode(e) { this.setData({mode:e.currentTarget.dataset.mode}); this.redraw() },
  switchDay(e) { this.date=e.currentTarget.dataset.day; this.redraw() },
  switchTeam(e) {
    const next=String(names.ROWS[Number(e.detail.value)][0])
    if (next===this.teamId) return
    const apply=()=>{this.teamId=next;this.drafts.team={};this.redraw()}
    if (!Object.keys(this.drafts.team).length) return apply()
    wx.showModal({title:'切换球队？',content:'将清空本页选择，已保存的预测不受影响。',success:r=>{if(r.confirm) apply();else this.redraw()}})
  },
  range(e) {
    const next = Number(e.currentTarget.dataset.n)
    const apply=()=>{this.setData({range:next}); this.redraw()}
    if (next && this.data.rows.slice(next).some(r=>r.choice)) {
      return wx.showModal({title:'缩小预测范围？',content:'超出范围的场次将从本次选择移除。',success:r=>{if(r.confirm) apply()}})
    }
    apply()
  },
  pick(e) {
    const {id,winner}=e.currentTarget.dataset
    const draft=this.drafts[this.data.mode]
    if (draft[id]===winner) delete draft[id]
    else draft[id]=winner
    this.redraw()
  },
  winAll() {
    for(const r of this.data.rows) this.drafts.team[r.id]=this.teamId
    this.redraw()
  },
  save(e) {
    const share=e.currentTarget.dataset.action==='share'
    const mode=this.data.mode
    const choices={...this.drafts[mode]}
    const teamId=mode==='team'?this.teamId:''
    const commit=()=>{
      try {
        const db=picks.save(data.matches(),choices,teamId)
        this.redraw()
        if(share) this.draw(db.lists[0],db,false)
        else toast('已保存至我的预测')
      } catch(err) { toast(err.message);this.redraw() }
    }
    try {
      const old=picks.read().picks
      if(Object.keys(choices).some(id=>old[id] && old[id].winner!==choices[id])) {
        wx.showModal({title:'更新已保存的预测？',content:'同一场比赛只记一次，其他记录中的选择会同步更新。',success:r=>{if(r.confirm) commit()}})
      } else commit()
    } catch(err) { toast(err.message) }
  },
  records() { wx.navigateTo({url:picks.url+'?history=1'}) },
  create() {
    if(getCurrentPages().slice(-2,-1).some(p=>p.route==='pages/predictions/predictions')) wx.navigateBack()
    else wx.navigateTo({url:picks.url})
  },
  history(db,all) {
    const map=new Map(all.map(m=>[m.id,m]))
    const filter=this.data.filter
    const lists=db.lists.map(l=>{
      const rows=l.ids.map(id=>db.picks[id]).filter(Boolean).sort(picks.byTime)
      const s=picks.stats(rows)
      const title=l.teamId?names.SHORT[l.teamId]+' · '+rows.length+' 场预测':
        rows.length===1?rows[0].home.name+' vs '+rows[0].away.name:
          shortDate(rows[0].date)+(rows[0].date===rows[rows.length-1].date?'':' — '+shortDate(rows[rows.length-1].date))+' · '+rows.length+' 场预测'
      return {key:l.key,title,...s,at:poster.stamp(l.at),open:l.key===this.data.openKey,
        items:l.key===this.data.openKey?rows.map(p=>({...p,choice:picks.label(p),can:picks.editable(map.get(p.id),p),state:results[p.result]||'待赛果'})):[]}
    }).filter(l=>!filter || (filter===1?l.pending:!l.pending))
    this.setData({stats:picks.stats(Object.values(db.picks)),lists})
  },
  filter(e) { this.setData({filter:e.currentTarget.dataset.index});this.redraw() },
  expand(e) {
    const key=e.currentTarget.dataset.key
    this.setData({openKey:this.data.openKey===key?'':key});this.redraw()
  },
  edit(e) {
    const id=e.currentTarget.dataset.id
    try { picks.choose(data.findMatch(id),picks.read().picks[id],()=>this.redraw()) }
    catch(err) { toast(err.message) }
  },
  shareRecord(e) {
    try {
      const db=picks.sync(data.matches())
      const list=db.lists.find(l=>l.key===this.data.openKey)
      if(list) this.draw(list,db,e.currentTarget.dataset.action==='recap')
    } catch(err) { toast(err.message) }
  },
  async draw(list,db,recap) {
    if(this.drawing) return
    this.drawing=true
    this.setData({busy:true})
    try {
      const rows=list.ids.map(id=>db.picks[id]).sort(picks.byTime)
      const urls=await poster.build(this,rows,list.teamId,recap)
      wx.previewImage({current:urls[0],urls,fail:()=>toast('图片预览失败')})
    } catch(err) { toast(err.message || '长图生成失败，请重试') }
    finally { this.drawing=false;this.setData({busy:false}) }
  }
})
