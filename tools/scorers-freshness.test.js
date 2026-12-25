const test=require('node:test'),assert=require('node:assert/strict')
const collector=require('./scorers')
const {scorersDueKeys}=require('./cloud-sync')
const at=Date.parse('2026-10-18T09:00:00Z')
test('real EPL and LaLiga leaders preserve exact source totals for goals and assists',()=>{
  const epl=collector.buildTable(require('./fixtures/health-20261018/epl.json'))
  const liga=collector.buildTable(require('./fixtures/health-20261018/liga.json'))
  assert.equal(epl.players.find(p=>p.i==='253989').g,8)
  assert.equal(liga.players.find(p=>p.i==='362150').g,8)
  assert.equal(liga.players.find(p=>p.i==='362150').a,6)
})
test('a failed league retains its last successful timestamp and rows while another league updates',async()=>{
  const previous={generatedAt:'2026-10-17T00:00Z',tables:{epl:{season:'2026-27',players:[{i:'253989',g:6}],fetchedAt:'2026-10-17T00:00Z'},nba:{boards:[{rows:[1]}]}}}
  const before=structuredClone(previous)
  const result=await collector.collectFootball(previous,{now:at,only:['epl','liga'],read:async url=>url.includes('eng.1')?null:require('./fixtures/health-20261018/liga.json')})
  assert.deepEqual(previous,before)
  assert.equal(result.tables.epl.players[0].g,6)
  assert.equal(result.tables.epl.fetchedAt,previous.generatedAt)
  assert.equal(result.tables.epl.stale,true)
  assert.equal(result.tables.liga.fetchedAt,new Date(at).toISOString())
  assert.deepEqual(result.tables.nba,previous.tables.nba)
})
test('the authoritative assist leaderboard value overrides an older cross-stat in the goals list',()=>{
  const raw=structuredClone(require('./fixtures/health-20261018/liga.json'))
  raw.stats[0].leaders.find(l=>l.athlete.id==='362150').athlete.statistics.find(s=>s.name==='goalAssists').value=5
  assert.equal(collector.buildTable(raw).players.find(p=>p.i==='362150').a,6)
})

test('an explicit leaderboard total survives a missing athlete statistics array',()=>{
  const raw=structuredClone(require('./fixtures/health-20261018/epl.json'))
  delete raw.stats[0].leaders[0].athlete.statistics
  const player=collector.buildTable(raw).players.find(p=>p.i===raw.stats[0].leaders[0].athlete.id)
  assert.equal(player.g,Number(raw.stats[0].leaders[0].value))
  assert.equal(player.p,null)
})
test('post-match scorer refresh targets only leagues whose own source timestamp predates the final',()=>{
  const starts=new Map([['epl-1','2026-10-17T18:00Z'],['liga-2','2026-10-17T18:00Z'],['nba-3','2026-10-17T18:00Z']])
  assert.deepEqual(scorersDueKeys([{id:'epl-1',st:'finished'},{id:'liga-2',st:'finished'},{id:'nba-3',st:'finished'}],starts,
    {epl:{fetchedAt:'2026-10-17T19:00Z'},liga:{fetchedAt:'2026-10-17T21:00Z'}},'2026-10-18T00:00Z'),['epl'])
})

test('legacy NBA timestamps and six-hour expiry cannot be renewed by a football refresh',async()=>{
  const nba={boards:[{rows:[{i:'1',v:30}]}],fetchedAt:new Date(at-6*3600000).toISOString()}
  const fresh=await collector.collectFootball({generatedAt:new Date(at-3600000).toISOString(),tables:{nba}},
    {now:at,only:['epl'],read:async()=>require('./fixtures/health-20261018/epl.json')})
  assert.equal(collector.reusableBasket(fresh.tables.nba,at),false)
  assert.equal(collector.reusableBasket({boards:nba.boards},at),false)
  assert.equal(collector.reusableBasket({...nba,fetchedAt:new Date(at-3600000).toISOString()},at),true)
  assert.equal(collector.reusableBasket({...nba,fetchedAt:new Date(at+3600000).toISOString()},at),false)
})

// byathlete 的字段名只在响应顶层，故意把目标指标放在非首列。
function nbaResponse(sort, values, year = 2027) {
  const [name,stat] = sort.split('.')
  return {
    requestedSeason: { year, displayName: `${year - 1}-${String(year).slice(-2)}` },
    categories: [{name,names:['other',stat]}],
    athletes: values.map((v,i)=>({
      athlete:{id:String(900000+i),displayName:'Player '+i},
      categories:[{name,values:[99,v]}],
    })),
  }
}

test('NBA adds three season-matched boards without exposing totals to legacy clients',async()=>{
  const values = {
    'offensive.avgThreePointFieldGoalsMade':[4.82,4.15],
    'general.tripleDouble':[3,1,1,0],
    'general.doubleDouble':[15,14,12],
  }
  const calls=[]
  const result=await collector.fetchBasketLeaders('nba',2027,20,async (url,options)=>{
    const q=new URL(url).searchParams,sort=q.get('sort')
    calls.push({sort,options,season:q.get('season'),type:q.get('seasontype'),limit:q.get('limit')})
    return nbaResponse(sort,values[sort]||[5,3])
  })
  assert.equal(calls.length,8)
  assert.ok(calls.every(c=>c.season==='2027' && c.type==='2' && c.limit==='20'))
  assert.ok(calls.slice(5).every(c=>c.options.attempts===1 && c.options.timeout<=8000))
  assert.deepEqual(result.boards.map(b=>b.key),['points','rebounds','assists','steals','blocks'])
  assert.deepEqual(result.extraBoards.map(b=>[b.key,b.name,b.rows.map(r=>r.v)]),[
    ['threes','三分榜',[4.82,4.15]],['tripleDoubles','三双榜',[3,1,1]],['doubleDoubles','两双榜',[15,14,12]],
  ])
  assert.deepEqual(result.extraBoards[1].rows.map(r=>r.pos),[1,2,3])
  assert.ok(result.extraBoards.every(b=>b.season==='2026-27'))
})

test('NBA optional feed failure, empty or invalid values cannot displace other boards',async()=>{
  for (const invalid of [[0,0],[2,0,1],[2,3],[1.5],[null]]) {
    const result=await collector.fetchBasketLeaders('nba',2027,20,async url=>{
      const sort=new URL(url).searchParams.get('sort')
      if(sort==='offensive.avgThreePointFieldGoalsMade')return null
      return nbaResponse(sort,sort==='general.tripleDouble'?invalid:[4,3])
    })
    assert.equal(result.boards.length,5)
    assert.deepEqual(result.extraBoards.map(b=>b.key),['doubleDoubles'])
  }
})

test('NBA calendar rollover and season fallback do not mix statistics from different years',async()=>{
  for(const month of ['2026-10','2026-12','2027-01','2027-09']){
    assert.equal(collector.nbaSeasonYear(new Date(month+'-01T00:00Z')),2027)
  }
  let noSeason=0
  const result=await collector.fetchBasketLeaders('nba',2028,20,async url=>{
    const q=new URL(url).searchParams,sort=q.get('sort')
    if(q.get('season')==='2028'){noSeason++;return {athletes:[]}}
    return nbaResponse(sort,[5,3],sort==='general.doubleDouble'?2026:2027)
  })
  assert.equal(noSeason,5)
  assert.equal(result.season,'2026-27')
  assert.deepEqual(result.extraBoards.map(b=>b.key),['threes','tripleDoubles'])
})
