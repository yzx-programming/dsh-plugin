// Minimal asar reader: list / extract entries from an Electron asar archive.
// usage: node asar.mjs list <asar> [pattern]
//        node asar.mjs extract <asar> <entryPath> <outFile>
import fs from 'node:fs'
import path from 'node:path'

const [cmd, archive, ...rest] = process.argv.slice(2)
if (!cmd || !archive) {
  console.error('usage: node asar.mjs list <asar> [pattern] | extract <asar> <entry> <out>')
  process.exit(1)
}
const fd = fs.openSync(archive, 'r')
const head = Buffer.alloc(16)
fs.readSync(fd, head, 0, 16, 0)
const headerPickleSize = head.readUInt32LE(4)
const jsonSize = head.readUInt32LE(12)
const jsonBuf = Buffer.alloc(jsonSize)
fs.readSync(fd, jsonBuf, 0, jsonSize, 16)
const header = JSON.parse(jsonBuf.toString('utf8'))
const dataOffset = 8 + headerPickleSize

const walk = (node, prefix, out) => {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const full = prefix === '' ? name : `${prefix}/${name}`
    if (entry.files) walk(entry, full, out)
    else out.push({ path: full, offset: Number(entry.offset), size: Number(entry.size), unpacked: entry.unpacked === true })
  }
}
const all = []
walk(header, '', all)
if (all.length === 0) {
  const [name, entry] = Object.entries(header.files)[0] ?? []
  if (name !== undefined && entry?.files) walk(entry, name, all)
}

if (cmd === 'list') {
  const pattern = rest[0]
  const list = pattern === undefined ? all : all.filter(f => f.path.includes(pattern))
  for (const f of list) console.log(`${String(f.size).padStart(10)}  ${f.path}`)
  console.error(`matched ${list.length} / ${all.length}`)
  process.exit(0)
}

if (cmd === 'extract') {
  const [entryPath, outFile] = rest
  const target = all.find(f => f.path === entryPath) ?? all.find(f => f.path.endsWith('/' + entryPath))
  if (!target) {
    console.error(`not found: ${entryPath}`)
    process.exit(1)
  }
  const buf = Buffer.alloc(target.size)
  fs.readSync(fd, buf, 0, target.size, dataOffset + target.offset)
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  fs.writeFileSync(outFile, buf)
  console.error(`wrote ${outFile} (${target.size} bytes)`)
  process.exit(0)
}

console.error(`unknown command: ${cmd}`)
process.exit(1)
