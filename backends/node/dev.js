const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { WebSocketServer } = require('ws')

const PORT = process.env.PORT || 8080
const ROOT = path.resolve(__dirname, '..', '..', 'frontend')
const FILES_DIR = process.env.FILES_DIR || path.resolve(__dirname, '..', '..', 'data', 'files')
const MAX_FILE_SIZE = Number(process.env.MAX_FILE_SIZE || 20 * 1024 * 1024)
const MAX_TOTAL_SIZE = Number(process.env.MAX_TOTAL_SIZE || 1024 * 1024 * 1024)
const FILE_ID_RE = /^[a-z0-9]{1,64}$/

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

const clients = new Map()
const userSessions = new Map()
const groupFiles = new Map()
let totalSize = 0

let uploadChain = Promise.resolve()
function withUploadLock(fn) {
  const run = uploadChain.then(fn, fn)
  uploadChain = run.then(() => {}, () => {})
  return run
}

const mime = (p) => MIME[path.extname(p)] || 'application/octet-stream'

function sanitizeFileName(name) {
  let n = String(name || '').replace(/\\/g, '/')
  const idx = n.lastIndexOf('/')
  if (idx >= 0) n = n.slice(idx + 1)
  n = n.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (Array.from(n).length > 200) n = Array.from(n).slice(0, 200).join('')
  if (!n || n === '.' || n === '..') return 'file'
  return n
}

function limitText(s, max) {
  return Array.from(String(s || '').trim()).slice(0, max).join('')
}

function formatSize(size) {
  if (size >= 1024 * 1024) return (size / 1024 / 1024).toFixed(1) + 'MB'
  if (size >= 1024) return (size / 1024).toFixed(1) + 'KB'
  return size + 'B'
}

function encodeRFC5987(s) {
  let out = ''
  const buf = Buffer.from(s, 'utf8')
  for (const c of buf) {
    const ch = String.fromCharCode(c)
    if (/[A-Za-z0-9\-_.~]/.test(ch)) out += ch
    else out += '%' + c.toString(16).toUpperCase().padStart(2, '0')
  }
  return out
}

function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_').trim() || 'file'
  return 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeRFC5987(name)
}

function json(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function loadFiles() {
  fs.mkdirSync(FILES_DIR, { recursive: true })
  for (const entry of fs.readdirSync(FILES_DIR)) {
    if (!entry.endsWith('.json')) continue
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(FILES_DIR, entry), 'utf8'))
      if (!meta || !FILE_ID_RE.test(meta.id || '')) continue
      const st = fs.statSync(path.join(FILES_DIR, meta.id))
      if (st.isDirectory()) continue
      meta.size = st.size
      groupFiles.set(meta.id, meta)
      totalSize += meta.size
    } catch {}
  }
}

function listFiles() {
  return Array.from(groupFiles.values()).sort((a, b) => b.time - a.time)
}

function broadcastFilesChanged(action, meta) {
  const msg = JSON.stringify({
    type: 'files_changed',
    cmd: action,
    name: '系统',
    text: meta.name,
    time: Date.now(),
    online: userSessions.size,
  })
  for (const ws of clients.keys()) {
    if (ws.readyState === 1) ws.send(msg)
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let failed = false
    req.on('data', (chunk) => {
      if (failed) return
      size += chunk.length
      if (size > limit) {
        failed = true
        reject(Object.assign(new Error('file too large'), { tooLarge: true }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function filesPayload() {
  return { files: listFiles(), totalSize, maxTotalSize: MAX_TOTAL_SIZE }
}

async function handleFilesApi(req, res, url) {
  const pathname = url.pathname

  if (pathname === '/api/files') {
    if (req.method === 'GET') return json(res, 200, filesPayload())
    if (req.method === 'POST') return withUploadLock(() => handleUpload(req, res, url))
    res.setHeader('Allow', 'GET, POST')
    return json(res, 405, { error: 'method not allowed' })
  }

  const id = pathname.slice('/api/files/'.length)
  if (!FILE_ID_RE.test(id)) {
    res.writeHead(404)
    return res.end('Not Found')
  }

  if (req.method === 'GET') {
    const meta = groupFiles.get(id)
    if (!meta) {
      res.writeHead(404)
      return res.end('Not Found')
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': meta.size,
      'Content-Disposition': contentDisposition(meta.name),
    })
    const stream = fs.createReadStream(path.join(FILES_DIR, id))
    stream.on('error', () => res.destroy())
    return stream.pipe(res)
  }

  if (req.method === 'DELETE') {
    const meta = groupFiles.get(id)
    if (!meta) {
      res.writeHead(404)
      return res.end('Not Found')
    }
    groupFiles.delete(id)
    totalSize -= meta.size
    fs.rmSync(path.join(FILES_DIR, id), { force: true })
    fs.rmSync(path.join(FILES_DIR, id + '.json'), { force: true })
    broadcastFilesChanged('delete', meta)
    return json(res, 200, { ok: true })
  }

  res.setHeader('Allow', 'GET, DELETE')
  return json(res, 405, { error: 'method not allowed' })
}

async function handleUpload(req, res, url) {
  const name = sanitizeFileName(url.searchParams.get('name'))
  const uploader = limitText(url.searchParams.get('uploader'), 32)
  const senderId = limitText(url.searchParams.get('senderId'), 64)

  const remaining = MAX_TOTAL_SIZE - totalSize
  if (remaining <= 0) {
    return rejectUpload(req, res, 507, '群文件空间不足，总大小上限 ' + formatSize(MAX_TOTAL_SIZE))
  }
  const limit = Math.min(MAX_FILE_SIZE, remaining)

  let buf
  try {
    buf = await readBody(req, limit)
  } catch (err) {
    if (err.tooLarge) {
      if (limit === MAX_FILE_SIZE) {
        return rejectUpload(req, res, 413, '文件过大，单个文件上限 ' + formatSize(MAX_FILE_SIZE))
      }
      return rejectUpload(req, res, 507, '群文件空间不足，总大小上限 ' + formatSize(MAX_TOTAL_SIZE))
    }
    return json(res, 400, { error: '上传失败' })
  }

  const id = crypto.randomBytes(8).toString('hex')
  const meta = { id, name, size: buf.length, uploader, senderId, time: Date.now() }
  try {
    fs.writeFileSync(path.join(FILES_DIR, id), buf)
    fs.writeFileSync(path.join(FILES_DIR, id + '.json'), JSON.stringify(meta))
  } catch (err) {
    console.error('Upload error:', err)
    return json(res, 500, { error: '上传失败' })
  }
  groupFiles.set(id, meta)
  totalSize += meta.size
  broadcastFilesChanged('upload', meta)
  return json(res, 201, meta)
}

function rejectUpload(req, res, status, message) {
  const body = JSON.stringify({ error: message })
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Connection': 'close',
  })
  res.end(body, () => req.destroy())
}

loadFiles()

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname === '/api/files' || url.pathname.startsWith('/api/files/')) {
    handleFilesApi(req, res, url).catch((err) => {
      console.error('Files API error:', err)
      if (!res.headersSent) json(res, 500, { error: '服务器错误' })
      else res.destroy()
    })
    return
  }

  let file = req.url === '/' ? '/index.html' : req.url
  file = path.join(ROOT, file)
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not Found'); return }
    res.writeHead(200, { 'Content-Type': mime(file) })
    res.end(data)
  })
})

const wss = new WebSocketServer({ server })

function broadcast(data) {
  data.online = userSessions.size
  const msg = JSON.stringify(data)
  for (const ws of clients.keys()) {
    if (ws.readyState === 1) ws.send(msg)
  }
}

wss.on('connection', (ws) => {
  clients.set(ws, { name: '', senderId: '' })

  ws.on('message', (raw) => {
    let msg
    try { msg = JSON.parse(raw) } catch { return }
    const info = clients.get(ws)
    if (!info) return

    if (!info.name) {
      if (!msg.name || !msg.senderId) return
      info.name = msg.name
      info.senderId = msg.senderId
      const session = userSessions.get(msg.senderId)
      if (session) {
        session.count++
        ws.send(JSON.stringify({ name: '系统', text: '已连接', online: userSessions.size }))
      } else {
        userSessions.set(msg.senderId, { name: msg.name, count: 1 })
        broadcast({ name: '系统', text: msg.name + ' 加入了群聊', time: Date.now() })
      }
      return
    }

    if (msg.cmd === 'rename') {
      if (!msg.name) return
      const oldName = info.name
      info.name = msg.name
      const session = userSessions.get(info.senderId)
      if (session) session.name = msg.name
      for (const [, ci] of clients) {
        if (ci.senderId === info.senderId) ci.name = msg.name
      }
      broadcast({ name: '系统', text: oldName + ' 改名为 ' + msg.name, time: Date.now() })
      return
    }

    if (msg.cmd === 'whoisonline') {
      const users = []
      for (const s of userSessions.values()) {
        if (s.name) users.push(s.name)
      }
      ws.send(JSON.stringify({ type: 'online_list', users }))
      return
    }

    if (!msg.text) return
    msg.name = info.name
    msg.time = Date.now()
    broadcast(msg)
  })

  ws.on('close', () => {
    const info = clients.get(ws)
    clients.delete(ws)
    if (info && info.name && info.senderId) {
      const session = userSessions.get(info.senderId)
      if (session) {
        session.count--
        if (session.count <= 0) {
          userSessions.delete(info.senderId)
          broadcast({ name: '系统', text: info.name + ' 离开了群聊', time: Date.now() })
        }
      }
    }
  })

  ws.on('error', () => clients.delete(ws))
})

server.listen(PORT, () => {
  console.log('Dev server at http://localhost:' + PORT)
  console.log('For production, build Go: go build -o server ./backends/go && ./server')
})
