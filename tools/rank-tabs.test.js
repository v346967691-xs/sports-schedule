const test = require('node:test')
const assert = require('node:assert/strict')
const { anchor } = require('../utils/rank-tabs')
const keys = ['a', 'b', 'c', 'd', 'e', 'f']

function makeRankPage(tables, scorers) {
  const fs = require('node:fs'), vm = require('node:vm')
  const file = require.resolve('../utils/data')
  const load = require('node:module').createRequire(file)
  const mod = {exports:{}}
  vm.runInNewContext(fs.readFileSync(file,'utf8'), {
    module:mod, console, require:key => key === '../data/standings.js'
      ? {tables} : key === '../data/scorers.js' ? {tables:scorers || {}} : key === './cloud' ? {} : load(key),
  })
  let page
  vm.runInNewContext(fs.readFileSync(require.resolve('../pages/rank/rank'),'utf8'), {
    Page:value=>{page=value}, console, require:key=>key.endsWith('/data') ? mod.exports
      : key.endsWith('/rank-tabs') ? {anchor} : key.endsWith('/share') ? {message:v=>v} : {},
  })
  page.swissOf = () => []
  page.compKeys = () => ['nba']
  page.setData = (patch, done) => { Object.assign(page.data,patch); if(done)done() }
  page.buildShareImage = () => {}
  return {page, data:mod.exports}
}

test('NBA games behind use each conference leader without changing football totals', () => {
  const columns = [{key:'played'}, {key:'wdl'}, {key:'winPct'}, {key:'goals',label:'得/失'}]
  const old = {id:'2', played:0, wins:22, losses:8, winPct:0.733, scored:3408, conceded:3135}
  const nba = {columns, groups:[
    {rows:[old, {wins:20,losses:10}, {wins:18,losses:11}, {played:0,wins:0,losses:0}]},
    {rows:[{wins:25,losses:5}, {wins:25,losses:5}, {wins:20,losses:10}]}
  ]}
  const football = {columns, groups:[{rows:[{played:12,wins:6,draws:4,losses:2,scored:24,conceded:10}]}]}
  const {page,data} = makeRankPage({nba,football})
  const slide = page.buildSlide('nba',0,0,'standings')
  assert.equal(slide.columns[3].label,'胜场差')
  const rows = slide.groups[0].rows
  assert.deepEqual([...rows[0].cells],['30','22/8','73.3%','—'])
  assert.deepEqual(Array.from(rows,r=>r.cells[3]),['—','2','3.5','—'])
  assert.deepEqual(Array.from(slide.groups[1].rows,r=>r.cells[3]),['—','0','5'])
  assert.equal(data.teamStanding('nba','2').played,30)
  assert.equal(old.played,0)
  const soccer = page.buildSlide('football',0,0,'standings')
  assert.equal(soccer.groups[0].rows[0].cells[3],'24/10')
})

test('NBA combines conferences by unrounded rates, omits unplayed teams and shares the selected metric',()=>{
  const team=(id,played,scored,conceded)=>({id,played,scored,conceded,zone:{label:'季后赛区'}})
  const nba={groups:[{rows:[team('2',30,3408,3135),team('6',0,0,0)]},
    {rows:[team('7',10,1150,1090),team('8',20,2300,2180),team('9',30,3383,3250)]}]}
  const {page}=makeRankPage({nba})
  page.onLoad({comp:'nba',tier:'offense'})
  const rows=()=>page.data.groups[0].rows
  const tap=key=>page.onTierTap({currentTarget:{dataset:{key}}})
  assert.equal(rows().map(r=>r.id).join(','),'7,8,2,9')
  assert.equal(rows().map(r=>r.pos).join(','),'1,1,3,4')
  assert.equal(page.data.legend.length,0)
  tap('defense')
  assert.equal(rows()[0].id,'2')
  assert.equal(page.shareRows()[0].val,'104.5')
  tap('net')
  assert.equal(page.shareRows()[0].val,'+9.1')
  assert.equal(rows().find(r=>r.id==='9').cells.at(-1),'+4.4')
  assert.match(page.onShareAppMessage().path,/tier=net/)
  tap('standings')
  assert.equal(page.data.groups.length,2)
  assert.equal(page.data.legend.length,1)
})

test('NBA exposes 4 + 8 tabs with cumulative doubles and hidden unavailable boards',()=>{
  const board=(key,v)=>({key,name:key,rows:[{i:'12345',v,n:'Player',pos:1}]})
  const nba={groups:[{rows:[{played:10,scored:1000,conceded:1010}]}]}
  const leaders={kind:'leaders',boards:['points','rebounds','assists','steals','blocks'].map(k=>board(k,2)),
    extraBoards:[board('threes',4.82),board('tripleDoubles',3),board('doubleDoubles',15)]}
  const {page}=makeRankPage({nba},{nba:leaders})
  page.onLoad({comp:'nba',tier:'threes'})
  assert.equal(page.data.nbaTeamTabs.length,4)
  assert.equal(page.data.nbaPlayerTabs.length,8)
  assert.equal(page.data.leaderUnit,'场均三分命中')
  assert.equal(page.shareRows()[0].val,'4.8')
  for(const [key,value] of [['tripleDoubles','3 次'],['doubleDoubles','15 次']]){
    page.onTierTap({currentTarget:{dataset:{key}}})
    assert.equal(page.shareRows()[0].val,value)
    assert.match(page.onShareAppMessage().path,new RegExp('tier='+key))
  }
  const legacy=makeRankPage({nba},{nba:{...leaders,extraBoards:[]}}).page
  legacy.onLoad({comp:'nba',tier:'tripleDoubles'})
  assert.equal(legacy.data.tier,'standings')
  assert.equal(legacy.data.nbaPlayerTabs.length,5)
})

test('ranking tabs advance and reverse with the selection in third position', () => {
  let current = ''
  const anchors = keys.map(selected => (current = anchor(keys, selected, current)))
  assert.deepEqual(anchors, ['a', 'a', 'a', 'b', 'c', 'd'])
  assert.equal(anchor(keys, 'e', 'd'), 'c')
  assert.equal(anchor(keys, 'd', 'd'), 'b')
  assert.equal(anchor(keys, 'c', 'd'), 'a')
  assert.equal(anchor(keys, 'a', 'c'), 'a')
})

test('deep links, missing selections and changed ordering keep anchors valid', () => {
  assert.equal(anchor(keys, 'f', ''), 'd')
  assert.equal(anchor(keys, 'd', 'removed'), 'b')
  assert.equal(anchor(['f', 'a', 'b'], 'a', 'f'), 'f')
  assert.equal(anchor(keys, 'removed', 'f'), 'a')
  assert.equal(anchor([], '', ''), '')
})

test('actual ranking page keeps the first three tabs fixed across swiper changes and taps', () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm')
  const root = path.join(__dirname, '..')
  let options
  const source = fs.readFileSync(path.join(root, 'pages/rank/rank.js'), 'utf8')
  const data = { compOf: key => ({ name: key, cat: 'football' }), source: () => 'local', standingsGeneratedAt: () => '' }
  vm.runInNewContext(source, {
    Page: value => { options = value }, console,
    require: name => name.endsWith('/rank-tabs') ? require('../utils/rank-tabs')
      : name.endsWith('/data') ? data : {},
  })
  const page = {
    ...options, data: JSON.parse(JSON.stringify(options.data)),
    setData(patch, callback) { Object.assign(this.data, patch); if (callback) callback() },
    compKeys: () => keys, resolveTier: () => 'standings',
    tierKindOf: () => 'standings', tierLabelOf: () => '', tierState: () => [],
    buildSlide: key => ({ key }), buildShareImage() {}, syncTennisPoll() {}, topAt: () => ({}),
  }
  page.render()
  const result = [page.data.chipAnchor]
  for (const current of [1, 2, 3, 4]) {
    page.onSwiperChange({ detail: { current } })
    result.push(page.data.chipAnchor)
    assert.equal(page.data.activeComp, keys[current])
  }
  assert.deepEqual(result, ['a', 'a', 'a', 'b', 'c'])
  const reversed = []
  for (const current of [3, 2, 1, 0]) {
    page.onSwiperChange({ detail: { current } })
    reversed.push(page.data.chipAnchor)
    assert.equal(page.data.activeComp, keys[current])
  }
  assert.deepEqual(reversed, ['b', 'a', 'a', 'a'])
  page.onCompTap({ currentTarget: { dataset: { key: 'e' } } })
  assert.equal(page.data.chipAnchor, 'c')
  page.onCompTap({ currentTarget: { dataset: { key: 'a' } } })
  assert.equal(page.data.chipAnchor, 'a')
  const template = fs.readFileSync(path.join(root, 'pages/rank/rank.wxml'), 'utf8')
  assert.ok(template.includes('scroll-into-view="chip-{{chipAnchor}}"'))
  assert.ok(!template.includes('scroll-into-view="chip-{{activeComp}}"'))
})
