const test=require('node:test'),assert=require('node:assert/strict')
const status=require('../utils/match-status'),snapshot=require('../utils/snapshot'),names=require('../utils/tennis-names')

function fixture(overrides={}) {
  return {id:'asiacup-401872280',comp:'asiacup',status:'upcoming',statusText:'',
    start:'2027-01-25T20:00Z',date:'2027-01-26',time:'04:00',stage:'亚洲杯 · 16强赛',
    home:{id:'1',name:'A',score:0},away:{id:'2',name:'B',score:0},...overrides}
}

test('old AFC dates are excluded across both entries without blacklisting rescheduled IDs',()=>{
  const china=fixture({id:'chn-401872244',comp:'chn',slug:'afc.asian.cup',statusText:'已延期'})
  for(const m of [fixture(),china,{...china,slug:undefined,stage:'小组赛'},fixture({start:'2026-12-31T16:00Z'})]){
    assert.equal(status.obsoleteAsianCup(m),true)
    assert.equal(status.obsoleteAsianCup({...m,start:'2027-12-23T12:00Z'}),false)
  }
  for(const slug of ['fifa.friendly','afc.w.asian.cup','fifa.worldq.afc']){
    assert.equal(status.obsoleteAsianCup({...china,slug,stage:'其他赛事'}),false)
  }
  assert.equal(status.obsoleteAsianCup(fixture({start:'2027-01-31T16:00Z'})),false)
  assert.equal(status.obsoleteAsianCup(fixture({start:'2028-01-10T12:00Z'})),false)
})

test('bundle, newer flat cloud data and live patches use the same visibility rules',async()=>{
  const fs=require('node:fs'), vm=require('node:vm'),file=require.resolve('../utils/data')
  const load=require('node:module').createRequire(file)
  const old=[fixture(), fixture({comp:'chn',id:'chn-401872244',slug:'afc.asian.cup',statusText:'已延期'})]
  const good=fixture({comp:'chn',id:'chn-99',slug:'fifa.friendly',stage:'国际友谊赛'})
  const list=[...old,good]
  const at=new Date().toISOString()
  const response={schedule_cache:{data:list,meta:{...require('../data/meta'),generatedAt:at}}}
  const cloud={isReady:()=>true,cloud:{database:{from:key=>({
    select(){return this},eq(){return this},async maybeSingle(){return {data:response[key]||null}}
  })}}}
  const box={module:{exports:{}},console,require:key=>key==='./cloud'?cloud:
    key==='../data/matches.js'?snapshot.encodeSnapshot(list):key==='../data/meta.js'?
      {...require('../data/meta'),generatedAt:'2026-12-01T00:00:00Z'}:load(key)}
  vm.runInNewContext(fs.readFileSync(file,'utf8'),box,{filename:file})
  const data=box.module.exports
  function check(){
    assert.deepEqual(Array.from(data.matches(),m=>m.id),[good.id])
    assert.equal(data.query({comps:['asiacup']}).length,0)
    for(const m of old)assert.equal(data.findMatch(m.id),null)
  }
  check()
  assert.equal((await data.refresh()).updated,true)
  check()
  response.live_scores={data:{rows:[{id:good.id,st:'upcoming',stt:'已延期'}]},generated_at:at}
  await data.refreshLive(true)
  assert.equal(data.matches().length,0)
  assert.equal(data.findMatch(good.id).statusText,'已延期')
  response.live_scores.data.rows=[{id:good.id,st:'live',stt:'上半场'}]
  await data.refreshLive(true)
  check()
  assert.equal(data.findMatch(good.id).status,'live')
})

test('postponements do not count down, enter previews, or send queued kickoff reminders',async()=>{
  const config=require('../utils/match-notification-config'),worker=require('./match-notification-push')
  const preview=require('./brief-preview'),view=require('../utils/view')
  const valid=fixture({comp:'epl',id:'epl-1',stage:'英超'})
  const delayed={...valid,id:'epl-2',statusText:'已延期'}
  const now=Date.parse(valid.start)-45*60000
  assert.equal(view.decorate(delayed)._statusHint,'')
  assert.equal(view.decorate(delayed)._statusLabel,'已延期')
  for(const live of [true,false])assert.deepEqual(preview.pick([fixture(),delayed,valid],now,live).map(m=>m.id),[valid.id])
  const calls=[]
  const cloud={database:{rpc:async(name,p)=>{calls.push([name,p.p_status]);return {data:1}}}}
  for(const m of [fixture(),delayed]){
    assert.deepEqual(config.kindsFor(m),[])
    assert.equal(require('../utils/match-notification-core').isDue(m,now,'pre60'),false)
    assert.equal(await worker.processRow(cloud,'test',{kind:'pre60',match_data:m},{},null,{},now),'expired')
  }
  assert.deepEqual(calls,Array(2).fill(['finish_match_notification','expired']))
  assert.equal(worker.expired(valid,'pre60',now),false)
  assert.equal(status.postponed({...valid,statusText:'开赛延迟'}),false)
})

test('historical preview removes only obsolete entries and updates group counts',()=>{
  const file=require.resolve('../utils/brief')
  const load=require('node:module').createRequire(file)
  const box={module:{exports:{}},require:k=>k==='./cloud'?{}:k==='./data'?{findMatch:id=>id==='cup-delay'?{statusText:'已延期'}:null}:load(k)}
  require('node:vm').runInNewContext(require('node:fs').readFileSync(file,'utf8'),box,{filename:file})
  const normalize=box.module.exports.normalize
  const row=ids=>({payload:{mode:'preview',preview:{groups:[{key:'football',count:ids.length}],
    items:ids.map(matchId=>({matchId,group:'football',time:'2027-01-09 21:30'}))}}})
  const old=['chn-401872244','asiacup-401872280','cup-delay']
  assert.equal(normalize(row(old)),null)
  const {preview}=normalize(row(old.concat('chn-friendly')))
  assert.equal(preview.items.length,1)
  assert.equal(preview.items[0].matchId,'chn-friendly')
  assert.equal(preview.groups[0].count,1)
})

test('bracket uses Beijing date and only shows real scores after kickoff',()=>{
  const board=require('../utils/elimination-board'),bracket=require('../utils/bracket')
  const games=['upcoming','live','finished'].map((state,i)=>fixture({id:'cup-'+i,comp:'cup',status:state,
    start:['2027-01-25T20:00Z','2027-01-28T20:00Z','2027-12-31T16:30Z'][i],
    stage:'杯赛 · '+['16强赛','四分之一决赛','半决赛'][i]}))
  const result=board.normalize(bracket.buildBracket(games,'杯赛'))
  assert.deepEqual(result.nodes.map(n=>n.timeLabel),['01-26 04:00','01-29 04:00','01-01 00:30'])
  assert.deepEqual(result.nodes.map(n=>n.sides[0].score),[null,0,0])
})
test('ESPN post cancellations, postponements and incomplete fixtures are never results',()=>{
  for(const completed of [false,undefined]){
    assert.deepEqual(status.fromEspn({state:'post',name:'STATUS_CANCELED',completed}),{status:'canceled',statusText:'已取消'})
    assert.deepEqual(status.fromEspn({state:'post',shortDetail:'Postponed',completed}),{status:'upcoming',statusText:'已延期'})
  }
  assert.equal(status.fromEspn({state:'post',completed:false,name:'STATUS_SCHEDULED'}).status,'upcoming')
  assert.equal(status.fromEspn({state:'post',completed:true,name:'STATUS_FINAL'}).status,'finished')
  assert.equal(status.fromEspn({state:'post',name:'STATUS_RETIRED'}).status,'finished')
  assert.equal(status.fromEspn({state:'post',name:'STATUS_WALKOVER'}).status,'finished')
  assert.equal(status.fromEspn({state:'in',name:'STATUS_SUSPENDED'}).status,'live')
})
test('old cached postponements are repaired before querying and canceled states survive snapshots',()=>{
  const m={id:'atp-paris',comp:'atp',start:'2026-11-07T05:00Z',status:'finished',statusText:'已延期',winnerId:'1',home:{id:'1',name:'TBD'},away:{id:'2',name:'TBD'}}
  const n=names.localizeMatch(m);assert.equal(n.status,'upcoming');assert.equal(n.winnerId,undefined)
  assert.equal(m.status,'finished')
  const canceled={...m,status:'canceled',statusText:'已取消'}
  assert.equal(snapshot.decodeSnapshot(snapshot.encodeSnapshot([canceled]))[0].status,'canceled')
})
test('live tennis patches preserve cancellation rather than announcing a false completed match',async()=>{
  const fs=require('fs'),path=require('path'),vm=require('vm'),{createRequire}=require('module'),file=path.resolve(__dirname,'live-watch.js')
  const box={module:{exports:{}},require:createRequire(file),__dirname,console,Date,process:{argv:[],env:{}},setTimeout,clearTimeout,AbortController,
    fetch:async url=>({ok:true,json:async()=>({events:[{id:url.includes('/wta/')?'970-2026':'13-2026',groupings:[{grouping:{slug:url.includes('/wta/')?'womens-singles':'mens-singles'},competitions:[{id:'canceled',date:new Date(Date.now()+DAY).toISOString(),status:{type:{state:'post',name:'STATUS_CANCELED',completed:false}},competitors:[{id:'a',homeAway:'home'},{id:'b',homeAway:'away'}]}]}]}]})})}
  const DAY=86400000
  vm.runInNewContext(fs.readFileSync(file,'utf8'),box,{filename:file})
  const rows=await box.module.exports.scanTennis();assert.equal(rows.length,2)
  for(const row of rows){assert.equal(row.st,'canceled');assert.equal(row.stt,'已取消');assert.equal(row.wi,undefined)}
})
