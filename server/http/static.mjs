/* ============================================================================
   server/http/static.mjs — 托管前端（SPA）与单文件外壳
   ----------------------------------------------------------------------------
   一个部署要同时回答两件事：

     1. **正常的前端**：`/` 是构建好的 SPA（slides/dist-web），带哈希的资源
        可以长缓存，index.html 不能缓存（否则升级后还是旧壳）。
     2. **单文件外壳**：`/shell` 是与桥时代一样的 .wizdeck.html —— 一个文件、
        双击可用。它仍然有用：离线分发、邮件附件、归档。

   找不到 SPA 产物时**不报错**：退回到单文件外壳。这样「只 build 了外壳」
   的部署也能用，而不必先读文档才发现少了 dist-web。

   路径安全：一律 path.resolve 后确认仍在根目录内。`..%2f` 这类编码穿越在这里
   被拆掉，而不是指望调用方记得做。
   ========================================================================== */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
}

function contentType(file) {
  return TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream'
}

/**
 * @param {{ root: string, shellFile?: string, indexFile?: string }} config
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, url: URL) => Promise<boolean>}
 */
export function createStatic({ root, shellFile = '', indexFile = 'index.html' }) {
  const rootDir = root ? path.resolve(root) : ''
  const hasSpa = !!rootDir && fs.existsSync(path.join(rootDir, indexFile))
  const hasShell = !!shellFile && fs.existsSync(path.resolve(shellFile))
  const shellPath = hasShell ? path.resolve(shellFile) : ''

  async function sendFile(res, file, { cache = false } = {}) {
    const stat = await fsp.stat(file)
    if (!stat.isFile()) return false
    const type = contentType(file)
    const isHtml = type.startsWith('text/html')
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': stat.size,
      /* 带哈希的资源可以长缓存；HTML 绝不能缓存，否则升级后还是旧壳。 */
      'Cache-Control': cache && !isHtml ? 'public, max-age=31536000, immutable' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    })
    if (res.req && res.req.method === 'HEAD') {
      res.end()
      return true
    }
    res.end(await fsp.readFile(file))
    return true
  }

  async function sendShell(res) {
    if (!shellPath) return false
    return sendFile(res, shellPath)
  }

  return async function serveStatic(req, res, url) {
    const method = String(req.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') return false

    let pathname
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      pathname = url.pathname
    }

    /* 单文件外壳单独一个地址：它的 Content-Type 与普通页面一样，但它本身就是
       一份可下载的文档。 */
    if (pathname === '/shell' || pathname === '/shell.wizdeck.html') {
      return sendShell(res)
    }

    if (hasSpa && rootDir) {
      const rel = pathname === '/' ? indexFile : pathname.replace(/^\/+/, '')
      const file = path.resolve(rootDir, rel)
      if (file.startsWith(rootDir + path.sep) || file === path.join(rootDir, indexFile)) {
        try {
          if (await sendFile(res, file, { cache: true })) return true
        } catch (e) {
          if (!e || e.code !== 'ENOENT') throw e
        }
      }
      /* SPA 回退：形如 /decks/dk_x 的地址交给前端路由，不 404。 */
      try {
        return await sendFile(res, path.join(rootDir, indexFile))
      } catch {
        return false
      }
    }

    /* 没有 SPA 产物：用单文件外壳顶上去（它自己就是整个应用）。 */
    if (hasShell && (pathname === '/' || pathname === '/index.html')) return sendShell(res)
    return false
  }
}
