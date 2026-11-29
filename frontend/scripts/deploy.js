import { rm, cp, readFile, readdir, writeFile } from 'fs/promises'
import { existsSync } from 'fs'
import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = resolve(__dirname, '..', '..')
const dist = resolve(__dirname, '..', 'dist')

const assets = resolve(root, 'assets')
const newAssets = resolve(dist, 'assets')
const assetList = resolve(root, 'data', 'assets-current.txt')
const current = await readdir(newAssets)
const installed = existsSync(assets) ? await readdir(assets, { withFileTypes: true }) : []
const previous = existsSync(assetList)
  ? (await readFile(assetList, 'utf8')).trim().split('\n')
  : installed.map(file => file.name)

// 舊頁面仍可載入上一版的按需分塊。
await cp(newAssets, assets, { recursive: true })
if (existsSync(resolve(dist, 'data'))) {
  await cp(resolve(dist, 'data'), resolve(root, 'data'), { recursive: true })
}
await writeFile(assetList, `${current.sort().join('\n')}\n`)
await cp(resolve(dist, 'favicon.ico'), resolve(root, 'favicon.ico'))
await cp(resolve(dist, 'index.html'), resolve(root, 'index.html'))

const keep = new Set([...current, ...previous])
for (const file of installed) {
  if (file.isFile() && !keep.has(file.name)) await rm(resolve(assets, file.name))
}

// 清理 dist 目录
if (existsSync(dist)) await rm(dist, { recursive: true })

console.log('✓ 已部署到根目录')
