// Scan every .js entry in an asar for a literal substring, without writing files.
import fs from 'node:fs'

const archive = process.argv[2]
const needle = process.argv[3] ?? 'GAkraW'
const fd = fs.openSync(archive, 'r')
const head = Buffer.alloc(16)
fs.readSync(fd, head, 0, 16, 0)
const headerPickleSize = head.readUInt32LE(4)
const jsonSize = head.readUInt32LE(12)
const jsonBuf = Buffer.alloc(jsonSize)
fs.readSync(fd, jsonBuf, 0, jsonSize, 16)
const header = JSON.parse(jsonBuf.toString('utf8'))
const dataOffset = 8 + headerPickleSize

const all = []
const walk = (node, prefix) => {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const full = prefix === '' ? name : `${prefix}/${name}`
    if (entry.files) walk(entry, full)
    else all.push({ path: full, offset: Number(entry.offset), size: Number(entry.size) })
  }
}
walk(header, '')

const needleBuf = Buffer.from(needle, 'utf8')
let scans = 0
for (const f of all) {
  if (!/\.(js|mjs|cjs|css|json|map)$/.test(f.path)) continue
  if (!f.path.includes('dsh/')) continue
  if (f.size > 4 * 1024 * 1024) continue
  if (!Number.isFinite(f.offset)) continue
  const buf = Buffer.alloc(f.size)
  fs.readSync(fd, buf, 0, f.size, dataOffset + f.offset)
  scans += 1
  if (buf.includes(needleBuf)) console.log(`${f.size}\t${f.path}`)
}
console.error(`scanned ${scans} entries of ${all.length}`)
