const {test,beforeEach}=require('node:test')
const assert=require('node:assert/strict')
const picks=require('../utils/nba-picks')
const poster=require('../pages/predictions/poster')
const data=require('../utils/data')
const now=Date.parse('2026-12-23T01:00Z')
function game(i=1) {
  const date=new Date(now+i*86400000).toISOString().slice(0,10)
  return {id:'nba-'+i,comp:'nba',start:date+'T01:00Z',date,time:'09:00',status:'upcoming',
    home:{id:'13',abbr:'LAL'},away:{id:'9',abbr:'GSW'}}
}
let store
beforeEach(()=>{
  store={}
  global.wx={getStorageSync:k=>structuredClone(store[k]),setStorageSync:(k,v)=>{store[k]=structuredClone(v)},showToast(){}}
})
test('only future, known NBA matchups can be saved, even on a stale page',()=>{
  const m=game()
  for(const bad of [{comp:'cba'},{status:'live'},{statusText:'已延期'},{status:'finished'},{start:'invalid'},{away:{id:'x'}}]) {
    assert.throws(()=>picks.save([{...m,...bad}],{[m.id]:'13'},'',now))
  }
  assert.throws(()=>picks.save([m],{[m.id]:'13'},'',Date.parse(m.start)))
  assert.throws(()=>picks.save([m],{[m.id]:'99'},'',now))
  assert.throws(()=>picks.save([m],{[m.id]:'13','nba-2':'9'},'',now))
  assert.deepEqual(picks.read().picks,{})
})
test('team, date and individual edits share one prediction, cancellation repairs lists',()=>{
  const a=game(),b=game(2),all=[a,b]
  const both={[a.id]:'9',[b.id]:'13'}
  picks.save(all,both,'13',now)
  picks.save(all,both,'13',now)
  picks.save(all,both,'',now)
  picks.save(all,{[a.id]:'9'},'',now)
  const db=picks.change(all,a.id,'13',now)
  assert.equal(db.lists.length,3)
  assert.equal(picks.label(db.picks[a.id]),'湖人')
  assert.equal(picks.stats(Object.values(db.picks)).pending,2)
  const next=picks.change(all,b.id,null,now)
  assert.equal(next.lists.length,2)
  assert.equal(picks.change(all,a.id,null,now).lists.length,0)
})
test('live locks survive stale schedule, postponement preserves pick, no settlement on incomplete scores',()=>{
  const a=game()
  picks.save([a],{[a.id]:'9'},'',now)
  assert.equal(picks.sync([{...a,statusText:'已延期'}]).picks[a.id].winner,'9')
  picks.sync([{...a,status:'live'}])
  assert.throws(()=>picks.change([a],a.id,null,now))
  a.status='finished'
  a.home.score=110
  assert.equal(picks.sync([a]).picks[a.id].result,undefined)
  a.away.score=110
  assert.equal(picks.sync([a]).picks[a.id].result,undefined)
  a.away.score=111
  a._liveAt=300
  assert.equal(picks.sync([a]).picks[a.id].result,'hit')
  a.home.score=112
  a._liveAt=200
  assert.equal(picks.sync([a]).picks[a.id].result,'hit')
  a._liveAt=400
  picks.sync([a])
  assert.equal(picks.sync([]).picks[a.id].result,'miss')
})
test('void and pending excluded from rate, recap only includes completed results',()=>{
  const games=Array.from({length:6},(_,i)=>game(i+1))
  picks.save(games,Object.fromEntries(games.map(x=>[x.id,'13'])),'',now)
  games.forEach((m,i)=>{m.status=['finished','finished','finished','finished','canceled','upcoming'][i];m.home.score=i===1?80:100;m.away.score=90})
  const rows=Object.values(picks.sync(games).picks)
  assert.deepEqual(picks.stats(rows),{hits:3,total:4,rate:'75%',pending:1,streak:2,best:2})
  assert.equal(poster.plan(rows,'',true)[0].rows.length,4)
})
test('long posters paginate within canvas bounds, no questions or streak footer',()=>{
  const games=Array.from({length:26},(_,i)=>game(i+1))
  const rows=Object.values(picks.save(games,Object.fromEntries(games.map(x=>[x.id,'13'])),'13',now).picks)
  rows.forEach(r=>{r.result='hit';r.score='102 : 96'})
  for(const [id,recap] of [['13',false],['',false],['',true]]) {
    const pages=poster.plan(rows,id,recap)
    assert.equal(pages.flatMap(p=>p.rows).length,26)
    for(const page of pages) {
      const footer=[]
      const ctx=new Proxy({
        createLinearGradient:()=>({addColorStop(){}}),measureText:t=>({width:t.length*13}),
        fillText(t,x,y){if(y>page.height-208)footer.push(t)}
      },{get:(c,k)=>c[k]||(()=>{})})
      poster.draw(ctx,page,{})
      assert.equal(footer.length,2)
      assert.match(footer[0],/长按扫码/)
      assert.match(footer[1],/北京时间/)
      assert.ok(page.height<4096)
    }
  }
})
test('page combines selected dates, away-team wins, and history without network calls',t=>{
  const matches=Array.from({length:11},(_,i)=>game(800+i))
  const [a,b]=matches
  ;[a.home,a.away]=[a.away,a.home]
  t.mock.method(data,'matches',()=>matches)
  t.mock.method(Date,'now',()=>now)
  let page
  global.Page=cfg=>{page={...cfg,setData(o){Object.assign(this.data,o)}}}
  require('../pages/predictions/predictions')
  const ev=dataset=>({currentTarget:{dataset}})
  page.onLoad({date:a.date})
  page.redraw()
  assert.equal(page.data.dates.length,7)
  page.pick(ev({id:a.id,winner:'13'}))
  page.switchDay(ev({day:b.date}))
  page.pick(ev({id:b.id,winner:'13'}))
  assert.equal(page.data.dayCount,2)
  page.save(ev({}))
  page.switchMode(ev({mode:'team'}))
  page.winAll()
  assert.equal(page.data.wins,5)
  assert.equal(page.data.rows[0].loc,'客场')
  page.save(ev({}))
  page.setData({history:true})
  page.redraw()
  assert.equal(page.data.stats.pending,5)
  assert.equal(page.data.lists.length,2)
  page.expand(ev({key:page.data.lists[0].key}))
  assert.equal(page.data.lists[0].items.length,5)
})
test('storage failure is visible and cannot falsely confirm a save',()=>{
  wx.setStorageSync=()=>{throw Error('full')}
  assert.throws(()=>picks.save([game()],{'nba-1':'13'},'',now),/保存失败/)
})
