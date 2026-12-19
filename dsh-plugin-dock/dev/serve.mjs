// 只为验证台起一个静态文件服务：node dev/serve.mjs 8791
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = normalize(fileURLToPath(new URL('..', import.meta.url)))
const port = Number(process.argv[2] ?? 8791)
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
}

createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
    const target = normalize(join(root, pathname === '/' ? 'dev/harness.html' : pathname))
    if (!target.startsWith(root)) {
      response.writeHead(403).end('forbidden')
      return
    }
    const body = await readFile(target)
    response.writeHead(200, { 'content-type': types[extname(target)] ?? 'application/octet-stream', 'cache-control': 'no-store' })
    response.end(body)
  } catch (error) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end(String(error?.message ?? error))
  }
}).listen(port, '127.0.0.1', () => console.log(`harness on http://127.0.0.1:${port}/dev/harness.html`))
