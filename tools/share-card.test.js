const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const vm = require('vm')
const poster = require('../utils/poster')
function context() {
  return {
    font: '', textAlign: 'left', texts: [], gradients: [],
    createLinearGradient(...coords) {
      const gradient = { coords, stops: [], addColorStop(at, color) { this.stops.push([at, color]) } }
      this.gradients.push(gradient)
      return gradient
    },
    measureText(text) {
      const size = Number((this.font.match(/([\d.]+)px/) || [0, 20])[1])
      return { width: [...String(text)].reduce((n, ch) => n + (ch.charCodeAt(0) > 255 ? size : size * .6), 0) }
    },
    fillText(text, x, y, maxWidth = Infinity) {
      const width = Math.min(this.measureText(text).width, maxWidth)
      this.texts.push({text, x, y, width, align: this.textAlign, font: this.font, color: this.fillStyle})
    },
    fillRect() {}, drawImage() {}, scale() {}, clearRect() {},
    beginPath() {}, moveTo() {}, arcTo() {}, closePath() {}, fill() {}, stroke() {},
  }
}
test('match cards fit long names in two columns above their scores', () => {
  for (const [cat, home, away] of [
    ['football', '巴黎圣日耳曼', '皇家马德里'],
    ['basketball', '俄克拉荷马城雷霆', '明尼苏达森林狼'],
    ['tennis', '米拉·安德烈耶娃', '维罗妮卡·库德梅托娃'],
    ['esports', '杭州LGD.NBW', '苏州KSG'],
  ]) for (const scored of [false, true]) {
    const ctx = context()
    poster.drawMatch(ctx, {cat, home, away, homeScore: scored ? 128 : null, awayScore: scored ? 109 : null})
    const names = ctx.texts.filter(t => t.x !== 250 && t.y < 212)
    const h = names.filter(t => t.x < 250)
    const a = names.filter(t => t.x > 250)
    assert.equal(h.map(t => t.text).join(''), home)
    assert.equal(a.map(t => t.text).join(''), away)
    assert.ok(h.length <= 2 && a.length <= 2)
    assert.equal(h[0].font, a[0].font)
    for (const lines of [h, a]) {
      assert.equal(lines.reduce((n,t) => n + t.y, 0) / lines.length, 139)
      assert.ok(lines.every(t => t.align === 'center' && t.color === '#ffffff'))
    }
    for (const t of h) assert.ok(t.x + t.width / 2 <= 236 && t.x - t.width / 2 >= 28)
    for (const t of a) assert.ok(t.x - t.width / 2 >= 264 && t.x + t.width / 2 <= 472)
    const scores = ctx.texts.filter(t => t.y >= 200)
    assert.deepEqual(scores.map(t => t.text), scored ? ['128', '–', '109'] : ['VS'])
    if (scored) {
      assert.deepEqual([scores[0].x, scores[2].x], [h[0].x, a[0].x])
      assert.ok(scores.every(t => t.color === '#ffe0a3'))
      assert.ok(scores[0].x + scores[0].width / 2 < scores[1].x - scores[1].width / 2)
      assert.ok(scores[2].x - scores[2].width / 2 > scores[1].x + scores[1].width / 2)
    }
    if (cat === 'esports') assert.ok(h.some(t => t.text.includes('LGD.NBW')))
  }
})
test('upcoming zeroes remain VS; live zeroes and completed triple-digit scores are retained', () => {
  for (const [status, statusText, homeScore, awayScore, expected] of [
    ['upcoming', '未开始', 0, 0, ['VS']],
    ['live', '第2节进行中', 0, 0, ['0', '–', '0']],
    ['finished', '已结束', 128, 109, ['128', '–', '109']],
    ['live', '比赛暂时中断', NaN, 1, ['VS']],
  ]) {
    const ctx = context()
    poster.drawMatch(ctx, {status, statusText, homeScore, awayScore})
    assert.deepEqual(ctx.texts.filter(t => t.y >= 200).map(t => t.text), expected)
    assert.ok(!ctx.texts.some(t => t.text === statusText))
  }
})

test('typical six-character Chinese club names remain on one line', () => {
  const ctx = context()
  poster.drawMatch(ctx, {cat:'football', status:'finished',home:'巴塞罗那',away:'比利亚雷亚尔',homeScore:3,awayScore:2})
  for (const club of ['巴塞罗那','比利亚雷亚尔']) {
    const text = ctx.texts.find(t => t.text === club)
    assert.equal(text.y, 139)
    assert.match(text.font, /700 34px/)
  }
})

test('tennis players with long names fit on one line at a smaller size', () => {
  const ctx = context()
  const home = '本·谢尔顿'
  const away = '卡洛斯·阿尔卡拉斯'
  poster.drawMatch(ctx, {cat: 'tennis', home, away, status: 'finished', homeScore: 0, awayScore: 2})

  const names = ctx.texts.filter(t => t.x !== 250 && t.y < 212)
  assert.deepEqual(names.map(t => t.text), [home, away])
  assert.ok(names.every(t => t.y === 139 && t.width <= 208))
  assert.equal(names[0].font, names[1].font)
  assert.deepEqual(ctx.texts.filter(t => t.y === 235).map(t => t.text), ['0', '–', '2'])
})

test('oversized tennis names wrap without losing characters', () => {
  const ctx = context()
  const away = '维罗妮卡·库德梅托娃·安德烈耶娃'
  poster.drawMatch(ctx, {cat: 'tennis', home: '本·谢尔顿', away})

  const lines = ctx.texts.filter(t => t.x > 250 && t.y < 212)
  assert.ok(lines.length > 1 && lines.length <= 3)
  assert.equal(lines.map(t => t.text).join(''), away)
  assert.ok(lines.every(t => t.width <= 208))
})

test('short team names and scores use the enlarged layout', () => {
  const ctx = context()
  poster.drawMatch(ctx, {status:'finished',home:'开拓者',away:'马刺',homeScore:116,awayScore:111})
  assert.match(ctx.texts.find(t => t.text === '开拓者').font, /700 42px/)
  const score = ctx.texts.find(t => t.text === '116')
  assert.match(score.font, /800 82px/)
  assert.equal(score.color, '#ffe0a3')
  assert.equal(score.y, 235)
})
test('the white event and date share the row above the panel, with no duplicate competition name', () => {
  assert.equal(poster.matchDate('2026-10-18'), '10月18日')
  assert.equal(poster.matchDate('明天'), '')
  const ctx = context()
  poster.drawMatch(ctx, {comp: 'NBA', stage: 'NBA · 常规赛', date: '2026-10-18', timeText: '18:30'})
  const labels = ctx.texts.filter(t => t.y === 32)
  assert.deepEqual(labels.map(t => [t.text, t.x, t.align, t.color]), [
    ['NBA · 常规赛', 28, 'left', '#ffffff'],
    ['10月18日 18:30', 472, 'right', '#ffffff'],
  ])
  assert.deepEqual(ctx.gradients.map(g => g.coords), [[0,0,0,92],[0,400,0,308],[0,65,0,326]])
})

test('each sport selects its packaged background and a failed image still produces a card', async () => {
  const loaded=[];const ctx=context()
  let fail=false
  const canvas={getContext:()=>ctx,createImage:()=>({set src(s){loaded.push(s); Promise.resolve().then(()=>fail?this.onerror():this.onload())}})}
  const box={require, module:{exports:{}},wx:{createSelectorQuery:()=>({in(){return this},select(){return this},fields(){return this},exec(cb){cb([{node:canvas}])}}),canvasToTempFilePath(o){o.success({tempFilePath:'card.jpg'})}}}
  // Resolve the module's only runtime dependency from its own directory.
  box.require=require('module').createRequire(require.resolve('../utils/poster'))
  vm.runInNewContext(fs.readFileSync(require.resolve('../utils/poster'),'utf8'),box)
  for(const cat of Object.keys(poster.BG.matches)) {
    assert.equal(await box.module.exports.build({},'canvas','match',{cat}),'card.jpg')
    assert.equal(loaded.at(-1),poster.BG.matches[cat])
    assert.ok(fs.existsSync(require('path').join(__dirname,'..',loaded.at(-1))))
  }
  fail=true
  assert.equal(await box.module.exports.build({},'canvas','match',{cat:'tennis'}),'card.jpg')
})

test('very long names and event titles fit their columns without losing characters', () => {
  const id = 'International.Championship_Contender-Alpha'.repeat(3)
  const team = '洛杉矶海外职业俱乐部国际邀请赛代表队'.repeat(3)
  const tournament = '世界杯洲际资格赛女子青年组地区决赛国际邀请赛'.repeat(5)
  const ctx = context()
  poster.drawMatch(ctx, {home: id, away: team, comp: tournament, stage: '八分之一决赛', date: '2026-10-18'})
  const labels = ctx.texts.filter(t => t.y === 32)
  assert.deepEqual(labels.map(t => t.text), [tournament + ' · 八分之一决赛', '10月18日'])
  assert.ok(labels[0].x + labels[0].width <= labels[1].x - labels[1].width)
  const names = ctx.texts.filter(t => t.x !== 250 && t.y > 32)
  assert.equal(names.filter(t => t.x < 250).map(t => t.text).join(''), id)
  assert.equal(names.filter(t => t.x > 250).map(t => t.text).join(''), team)
  assert.ok(names.every(t => t.x - t.width / 2 >= 24 - 0.1 && t.x + t.width / 2 <= 476 + 0.1))
})

test('brief card raises its title, places a small bold date to the right and centers the enlarged summary', () => {
  const ctx = context()
  poster.drawBrief(ctx, {bg:{},dateText:'10月18日',kindZh:'早报',sub:'千钧利落：KC 3-0 带走 MVK'})
  const title = ctx.texts.find(t => t.text === '闪现早报')
  const date = ctx.texts.find(t => t.text === '10月18日')
  assert.equal(title.y, 136)
  assert.equal(date.y, 142)
  assert.match(date.font, /700 18px/)
  assert.ok(date.x >= title.x + title.width + 15)
  const summary = ctx.texts.filter(t => t.y >= 210 && t.y <= 244)
  assert.ok(summary.length > 0 && summary.length <= 2)
  assert.ok(summary.every(t => t.x === 250 && t.align === 'center' && /700 24px/.test(t.font)))
})

test('wrapped brief summary is left aligned within a centered text block', () => {
  const ctx = context()
  poster.drawBrief(ctx, {bg:{},kindZh:'晚报',sub:'FUR 3-1 拿下 GG，晋级比赛入决胜局'})
  const lines = ctx.texts.filter(t => t.y === 210 || t.y === 244)
  assert.equal(lines.length, 2)
  assert.ok(lines.every(t => t.align === 'left' && t.x === lines[0].x))
  const width = Math.max(...lines.map(t => t.width))
  assert.equal(lines[0].x, (500 - width) / 2)
})
