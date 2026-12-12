#!/usr/bin/env node
// Melodex 汽水音乐签名服务（独立进程）。
//
// 背景：汽水音乐 2026-08 起对 api.qishui.com 的 /luna/* 请求校验字节系签名头
// （X-Helios / X-Medusa）。签名由官方客户端内置的 bdms.node（N-API 模块）生成，
// 纯 HTTP/Python 无法复刻，所以这里用一个常驻 Node 进程专门做签名，Melodex 的
// provider 通过 HTTP 调它。
//
// bdms.node 与 metasecml.dll 是字节的专有二进制，不随本仓库分发。部署方需要：
//   1. 安装官方汽水音乐 Windows 客户端；
//   2. 从 <安装目录>/resources/app.asar.unpacked/ 复制 bdms.node 与 metasecml.dll
//      到本目录（或 --bdms 指定的目录）；
//   3. 运行本服务（见 run-signer.ps1），并把 MELODEX_SODA_SIGNER_URL 指向它。
//
// 安全：签名等价于客户端身份，不要暴露到公网。绑定非回环地址时必须给 token。
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const scriptDir = path.dirname(fileURLToPath(import.meta.url))

function option(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`)
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1]
  const envName = `MELODEX_SODA_${name.toUpperCase().replace(/-/g, '_')}`
  return process.env[envName] || fallback
}

const bdmsDir = path.resolve(option('bdms', scriptDir))
const bdmsFile = bdmsDir.endsWith('.node') ? bdmsDir : path.join(bdmsDir, 'bdms.node')
// device.json 默认写在 bdms 同目录；容器里 bdms 只读挂载，用 --state-dir 指到可写卷。
const stateDir = path.resolve(option('state-dir', path.dirname(bdmsFile)))
const host = option('host', '127.0.0.1')
const port = Number(option('port', '8765'))
const token = option('token')
const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1'

if (!fs.existsSync(bdmsFile)) {
  console.error(`[soda-signer] bdms.node 不存在: ${bdmsFile}`)
  console.error('[soda-signer] 请从官方汽水音乐客户端的 resources/app.asar.unpacked/ 复制 bdms.node 与 metasecml.dll 到该目录')
  process.exit(2)
}
if (!isLoopback && !token) {
  console.error('[soda-signer] 绑定非回环地址时必须设置 token（--token 或 MELODEX_SODA_TOKEN），否则同网任何人都能借用你的客户端身份')
  process.exit(2)
}

function loadOrCreateDeviceId() {
  const fileName = path.join(stateDir, 'device.json')
  try {
    const parsed = JSON.parse(fs.readFileSync(fileName, 'utf8'))
    if (parsed && parsed.device_id) return String(parsed.device_id)
  } catch {
    // 首次运行或文件损坏：生成新的。
  }
  const generated = `${Date.now()}${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`
  try {
    fs.writeFileSync(fileName, JSON.stringify({ device_id: generated }))
  } catch (error) {
    console.error(`[soda-signer] 写入 device.json 失败（不影响运行）: ${error}`)
  }
  return generated
}

const deviceId = option('device-id') || loadOrCreateDeviceId()

let bdms
try {
  bdms = require(bdmsFile)
  bdms.init({ deviceId })
} catch (error) {
  console.error(`[soda-signer] 加载/初始化 bdms 失败: ${error}`)
  process.exit(2)
}
console.error(`[soda-signer] bdms 已初始化，device_id=${deviceId}`)

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function parseSignature(raw) {
  const headers = {}
  const lines = String(raw || '').split('\r\n').filter(line => line.trim())
  for (let index = 0; index + 1 < lines.length; index += 2) {
    headers[lines[index]] = lines[index + 1]
  }
  return headers
}

async function readBody(req) {
  let body = ''
  req.setEncoding('utf8')
  for await (const chunk of req) {
    body += chunk
    if (body.length > 64 * 1024) throw new Error('request body too large')
  }
  return body
}

const server = http.createServer(async (req, res) => {
  if (token && req.headers['x-melodex-signer-token'] !== token) {
    sendJson(res, 401, { error: 'unauthorized' })
    return
  }
  if (req.method === 'GET' && req.url === '/health') {
    sendJson(res, 200, { ok: true, device_id: deviceId })
    return
  }
  if (req.method === 'POST' && req.url === '/sign') {
    try {
      const body = await readBody(req)
      const { url, header_lines: headerLines } = JSON.parse(body || '{}')
      if (!url) throw new Error('url is required')
      const raw = bdms.generateHttpSignatureHeaders(String(url), String(headerLines || ''))
      sendJson(res, 200, { headers: parseSignature(raw), device_id: deviceId })
    } catch (error) {
      sendJson(res, 400, { error: String((error && error.message) || error) })
    }
    return
  }
  sendJson(res, 404, { error: 'not found' })
})

server.listen(port, host, () => {
  console.error(`[soda-signer] listening on http://${host}:${port}`)
})
