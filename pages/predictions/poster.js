const {stats,label} = require('../../utils/nba-picks')
const {pad,weekdayLabel} = require('../../utils/format')
const short = date => date.slice(5).replace('-','/')
function stamp(time) {
  const d = new Date(time + 8*3600000)
  return pad(d.getUTCMonth()+1)+'/'+pad(d.getUTCDate())+' '+pad(d.getUTCHours())+':'+pad(d.getUTCMinutes())
}
function plan(input,id,recap) {
  const all = recap ? input.filter(r=>r.result==='hit'||r.result==='miss') : input
  if (!all.length) throw Error('暂无可分享的比赛')
  const team = id && !recap
  const pages=[]
  const at = recap ? Date.now() : Math.max(...all.map(r=>r.at))
  // Limit each physical canvas, preserving all rows and the full-set summary.
  for(let i=0;i<all.length;i+=12) {
    const rows=all.slice(i,i+12)
    const days=new Set(rows.map(r=>r.date)).size
    const height=470+208+(team?rows.length*136+74:recap?rows.length*154+74:days*72+rows.length*136)
    pages.push({all,rows,id,team,recap,at,height,index:pages.length+1,count:Math.ceil(all.length/12)})
  }
  return pages
}
function draw(c,page,assets) {
  const {all,rows,id,team,recap,at,height,index,count}=page
  const club=team && (all[0].home.id===id?all[0].home:all[0].away)
  const dark=recap?'#071f30':team?'#201833':'#091a40'
  const accent=recap?'#58e8cb':team?'#ffd35c':'#aad7ff'
  const light=recap?'#b4d5db':team?'#e1d7ed':'#c2d5f6'
  const ink=recap?'#124458':team?club.color:'#142f61'
  const white='#ffffff'
  function text(t,x,y,size,color=white,align='left',max=700,bold=false) {
    c.fillStyle=color
    c.textAlign=align
    c.textBaseline='middle'
    do { c.font=(bold?'bold ':'')+size+'px sans-serif'; size-- }
    while(size>=16 && c.measureText(String(t)).width>max)
    c.fillText(String(t),x,y)
  }
  function rect(x,y,w,h,r,fill) {
    c.beginPath()
    c.moveTo(x+r,y)
    c.arcTo(x+w,y,x+w,y+h,r)
    c.arcTo(x+w,y+h,x,y+h,r)
    c.arcTo(x,y+h,x,y,r)
    c.arcTo(x,y,x+w,y,r)
    c.closePath()
    c.fillStyle=fill;c.fill()
  }
  function badge(t,x,y) {
    rect(x-29,y-29,58,58,29,white)
    rect(x-26,y-26,52,52,26,t.color)
    text(t.abbr,x,y,21,white,'center',47,true)
  }
  function tag(t,y,on) {
    rect(596,y-29,98,58,13,on?accent:recap?'#623945':'#494765')
    text(t,645,y,27,on?dark:white,'center',91,true)
  }
  c.fillStyle=dark;c.fillRect(0,0,750,height)
  c.drawImage(assets.bg,0,-70,750,600)
  const shade=c.createLinearGradient(0,0,0,530)
  shade.addColorStop(0,'rgba(0,0,0,0.30)');shade.addColorStop(1,dark)
  c.fillStyle=shade;c.fillRect(0,0,750,530)
  const fade=c.createLinearGradient(0,0,750,0)
  fade.addColorStop(0,dark);fade.addColorStop(1,'rgba(0,0,0,0)')
  c.fillStyle=fade;c.fillRect(0,0,750,530)
  c.drawImage(assets.icon,40,36,36,36)
  text('闪现赛程助手',88,55,26,white,'left',270,true)
  text('NBA   /   '+(team?'TEAM PICKS':recap?'RESULTS':'GAME PICKS'),708,55,24,accent,'right',320,true)
  c.save()
  c.translate(643,295);c.rotate(-0.31);c.strokeStyle=accent;c.globalAlpha=.68;c.lineWidth=4
  c.beginPath()
  if(recap) {
    c.moveTo(-74,-87);c.lineTo(74,-87);c.quadraticCurveTo(68,35,0,50);c.quadraticCurveTo(-68,35,-74,-87)
    c.moveTo(0,50);c.lineTo(0,87);c.moveTo(-45,87);c.lineTo(45,87)
    c.moveTo(-34,-25);c.lineTo(-10,0);c.lineTo(33,-51)
    for(const s of [-1,1]){c.moveTo(73*s,-70);c.quadraticCurveTo(135*s,-75,53*s,4)}
  } else {
    c.arc(0,0,137,0,Math.PI*2)
    c.moveTo(0,-137);c.lineTo(0,137);c.moveTo(-137,0);c.lineTo(137,0)
    for(const s of [-1,1]){c.moveTo(s*88,-105);c.quadraticCurveTo(-s*31,0,s*88,105)}
  }
  c.stroke();c.restore()
  const dates=[...new Set(all.map(r=>r.date))]
  const span=short(dates[0])+(dates.length>1?' — '+short(dates[dates.length-1]):'')
  text(team?club.name+' · '+all.length+' 场预测':recap?'我的预测战绩':'我的胜负预测',40,161,55,white,'left',585,true)
  text(span+'   ·   '+(team?'我的战绩预测':recap?'已结算比赛':'金色为预测胜方'),42,233,26,light)
  if(recap) {
    const s=stats(all)
    text(s.rate,38,348,111,accent,'left',330,true)
    text('命中率',385,320,27,white,'left',160,true)
    text(s.total+' 场命中 '+s.hits+' 场',385,373,23,light,'left',182)
  } else {
    const n=team?all.filter(r=>r.winner===id).length:all.length
    text(n,42,346,122,accent,'left',139,true)
    text(team?'胜':'场',n<10?142:193,364,36,white,'center',60,true)
    text(team?all.length-n:dates.length,249,346,122,accent,'left',131,true)
    text(team?'负':'个比赛日',team && all.length-n>=10?390:341,364,32,white,'left',151,true)
  }
  const daily=!team&&!recap
  if(daily) {
    c.fillStyle='#eff3fa';c.fillRect(0,500,750,height-500)
    rect(28,475,694,height-678,24,'#dfe7f2')
    rect(28,470,694,height-678,24,white)
  } else {
    const panel=c.createLinearGradient(0,470,0,height)
    panel.addColorStop(0,ink);panel.addColorStop(1,dark)
    rect(28,470,694,height-678,28,panel)
    rect(28,470,694,height-678,28,'rgba(3,12,38,0.40)')
  }
  let y=470,prev=''
  if(team||recap) {
    text(team?'开赛时间':'比赛及我的选择',54,y+37,23,light)
    if(team){text('场地',202,y+37,23,light);text('对手',312,y+37,23,light)}
    else text('最终比分',435,y+37,23,light,'center')
    text(team?club.name+'胜负':'结果',645,y+37,23,light,'center',133)
    y+=74
  }
  for(const r of rows) {
    if(daily&&prev!==r.date) {
      rect(54,y+23,7,26,3,'#2453bb')
      text(short(r.date)+'   '+weekdayLabel(r.date),74,y+36,26,ink,'left',360,true)
      text(rows.filter(v=>v.date===r.date).length+' 场',688,y+36,23,'#526783','right')
      prev=r.date;y+=72
    }
    rect(54,y,642,2,0,daily?'#e3ebf5':'rgba(255,255,255,.12)')
    const mid=y+(recap?77:68)
    if(team) {
      const home=r.home.id===id
      const opp=home?r.away:r.home
      text(short(r.date),55,mid-17,28,white,'left',130,true)
      text(r.time,55,mid+20,24,light)
      text(home?'主场':'客场',202,mid,25,light)
      badge(opp,330,mid);text(opp.name,375,mid,32,white,'left',200,true)
      tag(r.winner===id?'胜':'负',mid,r.winner===id)
    } else if(recap) {
      text(r.home.name+' · '+r.away.name,54,mid-22,30,white,'left',270,true)
      text('预测：'+label(r)+'胜',54,mid+25,24,light)
      text(r.score,435,mid,39,white,'center',203,true)
      tag(r.result==='hit'?'命中':'未中',mid,r.result==='hit')
    } else {
      for(const [x,t] of [[49,r.home],[459,r.away]]) {
        const on=t.id===r.winner
        // 比赛日对阵用冷暖区分，并保留文字标记，缩略图中不依赖颜色判断。
        rect(x,mid-43,242,86,16,on?'#ffda67':'#eff3fa')
        badge(t,x+38,mid)
        text(t.name,x+75,mid,29,on?dark:'#526783','left',112,true)
        if(on) rect(x+193,mid-21,42,42,12,dark)
        text(on?'胜':'负',x+214,mid,26,on?'#ffda67':'#687c97','center',36,true)
      }
      text(r.time,375,mid-18,24,'#526783','center')
      text('VS',375,mid+20,25,ink,'center',80,true)
    }
    y+=recap?154:136
  }
  if(count>1) text(index+' / '+count,703,110,24,white,'right')
  text('长按扫码，查看 NBA 赛程',42,y+84,28,daily?ink:white,'left',475,true)
  text((recap?'复盘于 ':'预测于 ')+stamp(at)+' · 北京时间',42,y+132,23,daily?'#526783':light)
  rect(563,y+32,144,144,72,white)
  c.save();c.clip();c.drawImage(assets.code,566,y+35,138,138);c.restore()
}
async function build(page,rows,id,recap) {
  const canvas=await new Promise(resolve=>wx.createSelectorQuery().in(page).select('#prediction-canvas')
    .fields({node:true,size:true}).exec(res=>resolve(res && res[0] && res[0].node)))
  if(!canvas) throw Error('画布加载失败')
  const load=path=>new Promise((resolve,reject)=>{
    const img=canvas.createImage()
    img.onload=()=>resolve(img)
    img.onerror=()=>reject(Error('图片素材加载失败'))
    img.src='/images/'+path
  })
  const [bg,icon,code]=await Promise.all(['share-match-basketball.jpg','sport-basketball-white.png','worlds-miniprogram.jpg'].map(load))
  const urls=[]
  for(const p of plan(rows,id,recap)) {
    canvas.width=750;canvas.height=p.height
    draw(canvas.getContext('2d'),p,{bg,icon,code})
    urls.push(await new Promise((resolve,reject)=>wx.canvasToTempFilePath({
      canvas,destWidth:750,destHeight:p.height,fileType:'jpg',quality:.96,
      success:r=>resolve(r.tempFilePath),fail:()=>reject(Error('长图生成失败，请重试'))
    })))
  }
  return urls
}
module.exports={stamp,plan,draw,build}
