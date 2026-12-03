/**
 * 包体积**精确测量**（不是磁盘占用）。
 *
 * 🔴 口径一：必须按 `project.config.json` 的 `packOptions.ignore` 扣减后再算。
 *    直接 `du -sh .` 会把 `data/brief`(493KB) / `tools`(1.1MB) / `node_modules`
 *    / `.git` / `.github` / `.workbuddy` 全算进去，得出 2.084MB / 104% 的虚惊
 *    （2026-10-07 踩过）。
 *
 * 🔴 口径二（2026-12-03 修）：2MB 限额**只管单个包**（主包 2MB、每个分包各 2MB），
 *    整包上限是 20MB。旧版本把所有文件加总后拿 2MB 当分母，随着分包变多会输出
 *    「109.3% / 余量 -191KB」这种假警，会误导发版判断。
 *    现在按 `app.json` 的 subPackages 归属分包、逐包判定。
 *    与 `tools/frontend-package-audit.js` 同口径（那个供测试断言，本脚本给人看）。
 *
 * 用法： node tools/packsize.js
 */
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'project.config.json'), 'utf8'))
const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'))
const ignore = (cfg.packOptions && cfg.packOptions.ignore) || []
const subpackages = app.subPackages || app.subpackages || []

const ignoredDirs = new Set()
const ignoredFiles = new Set()
ignore.forEach((it) => {
  const v = String(it.value || '').replace(/^\.\//, '')
  if (it.type === 'folder') ignoredDirs.add(v)
  else if (it.type === 'file') ignoredFiles.add(v)
})

const alwaysSkip = new Set(['node_modules', '.git', '.github', '.workbuddy'])
const rows = []
let total = 0

function walk(dir, rel) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (e) {
    return
  }
  for (const e of entries) {
    const r = rel ? rel + '/' + e.name : e.name
    if (alwaysSkip.has(e.name) && e.isDirectory()) continue
    if (e.isDirectory()) {
      if (ignoredDirs.has(r)) continue
      walk(path.join(dir, e.name), r)
    } else {
      if (ignoredFiles.has(r)) continue
      if (ignoredDirs.has(r)) continue
      let st
      try {
        st = fs.statSync(path.join(dir, e.name))
      } catch (err) {
        continue
      }
      total += st.size
      rows.push({ p: r, s: st.size })
    }
  }
}

walk(ROOT, '')

rows.sort((a, b) => b.s - a.s)
const mb = (n) => (n / 1024 / 1024).toFixed(3) + 'MB'
const kb = (n) => (Math.round(n / 1024) + 'KB').padStart(7)
const LIMIT = 2 * 1024 * 1024
const TOTAL_LIMIT = 20 * 1024 * 1024

// 归属：命中某个分包 root 前缀即算该分包，其余进主包
const owner = (file) => {
  const pack = subpackages.find((p) => file.startsWith(p.root + '/'))
  return pack ? pack.root : 'main'
}
const byPack = {}
rows.forEach((r) => {
  const k = owner(r.p)
  byPack[k] = (byPack[k] || 0) + r.s
})
const packNames = ['main'].concat(subpackages.map((p) => p.root)).filter((k) => byPack[k] !== undefined)

console.log('=== 入包体积（已扣减 packOptions.ignore；2MB 限额按包分别计算）===')
console.log('全包合计:', mb(total), '| 上限 20MB | 占比', ((total / TOTAL_LIMIT) * 100).toFixed(1) + '%')
console.log('')
packNames
  .sort((a, b) => byPack[b] - byPack[a])
  .forEach((k) => {
    const bytes = byPack[k]
    const left = LIMIT - bytes
    const mark = left < 0 ? '❌ 超限' : left < 150 * 1024 ? '⚠️ 余量吃紧' : ''
    console.log(
      (k === 'main' ? '主包 main' : k).padEnd(24),
      kb(bytes),
      '| 占比', ((bytes / LIMIT) * 100).toFixed(1).padStart(5) + '%',
      '| 余量', kb(left),
      mark
    )
  })

console.log('')
console.log('--- Top 20 文件 ---')
rows.slice(0, 20).forEach((r) => console.log(kb(r.s).padStart(8), r.p))
console.log('')
console.log('--- 按一级目录 ---')
const byDir = {}
rows.forEach((r) => {
  const d = r.p.indexOf('/') > -1 ? r.p.split('/')[0] : '(根目录)'
  byDir[d] = (byDir[d] || 0) + r.s
})
Object.keys(byDir)
  .sort((a, b) => byDir[b] - byDir[a])
  .forEach((d) => console.log(kb(byDir[d]).padStart(8), d))

// 任一包超 2MB，或全包超 20MB，才算失败
const overPack = packNames.filter((k) => byPack[k] > LIMIT)
if (overPack.length) {
  console.log('\n❌ 超限：' + overPack.map((k) => k + ' ' + kb(byPack[k])).join('，'))
  process.exitCode = 1
} else if (total > TOTAL_LIMIT) {
  console.log('\n❌ 全包超过 20MB：' + mb(total))
  process.exitCode = 1
}
