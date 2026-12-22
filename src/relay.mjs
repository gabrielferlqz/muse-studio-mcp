// The only part reachable from the internet. Muse calls it through an HTTPS tunnel.
//   POST /mcp                    Bearer key; tools next_job, complete_job, fail_job
//   PUT  /u/<job>/<token>/<name> raw file upload, only while that job is being worked on
//   GET  /i/<job>/<token>/<n>    reference files of that job
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { beat, clearBeat, expectedFiles, isOver, jobDir, listJobs, lockRelay, moveFile, readJob, removeQuietly, secret, setState } from './store.mjs'
import { sniffFile } from './media.mjs'

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest()
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b))
const EMPTY = 'QUEUE EMPTY. Stop here: do not call next_job again until the user asks.'
const MAX_FILES = 10

export async function startRelay({ port = 8787, publicUrl = '', maxUpload = 100 * 1024 * 1024, leaseMs = 20 * 60_000, maxDeliveries = 3, idleMs = 45_000, ready = true, log = () => {} } = {}) {
  const lock = lockRelay()
  try { return await run(lock, { port, publicUrl, maxUpload, leaseMs, maxDeliveries, idleMs, ready, log }) } catch (e) { lock.release(); throw e }
}

async function run(lock, { port, publicUrl, maxUpload, leaseMs, maxDeliveries, idleMs, ready, log }) {
  const key = secret('muse')
  const uploadKey = secret('upload')
  // dir is u (upload) or i (reference files): one address does not open the other.
  const token = (dir, id) => crypto.createHmac('sha256', uploadKey).update(`${dir}/${id}`).digest('hex').slice(0, 40)
  let url = publicUrl
  let lastMuseAt = null
  const uploading = new Map() // job id -> uploads in progress
  const session = crypto.randomBytes(4).toString('hex') // jobs delivered by an earlier run have a dead address

  // A crash between saving a file and recording it would hide a result already paid for.
  function recover(job, out) {
    try {
      const lost = fs.readdirSync(out).filter((f) => f.startsWith(`${job.kind}-${job.id}-`) && !job.files.some((x) => x.name === f)).flatMap((name) => {
        const file = path.join(out, name)
        const kind = sniffFile(file)
        const body = kind && fs.readFileSync(file)
        return kind ? [{ name, mime: kind.mime, bytes: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') }] : []
      })
      if (lost.length) setState(job.id, { files: [...job.files, ...lost] })
    } catch (e) { log('error', { id: job.id, name: 'recover', code: e.code }) }
  }

  for (const job of listJobs()) {
    const out = path.join(jobDir(job.id), 'out')
    try { for (const f of fs.readdirSync(out)) if (f.endsWith('.part')) removeQuietly(path.join(out, f)) } catch { /* nothing to clean */ }
    if (job.status !== 'damaged') recover(job, out)
  }

  const link = (job, dir, name) => `${url}/${dir}/${job.id}/${token(dir, job.id)}/${name}`
  const curl = (job) => `curl --fail-with-body -sS -T "FILE" "${link(job, 'u', 'file')}"`
  // A job that failed only because time ran out still accepts its result; so does one completed with files missing.
  const lateOk = (job) => job.status === 'failed' && job.expired
  const takesFiles = (job) => job.status === 'working' || lateOk(job) || (job.status === 'done' && job.files.length < expectedFiles(job))

  function describe(job, again = job.deliveries > 1) {
    const media = job.kind !== 'research'
    const lines = [`JOB ${job.id} (${job.kind})`]
    if (again) lines.push('WARNING: this job was handed to you before and never finished. If it is still being generated, wait for it. If you already have the result, upload that one. Generate only if neither is true.')
    if (job.files.length) lines.push(`${job.files.length} file(s) already received for this job. If nothing is missing, just call complete_job.`)
    lines.push('Do only what this job asks. Do not use other connectors, reminders or memory for it.', '', 'REQUEST:', job.prompt, '')
    if (job.kind === 'image') lines.push(`Generate ${job.count} image(s).`)
    if (job.kind === 'video') lines.push(`Generate 1 video of about ${job.duration} seconds, with sound.`)
    if (job.ratio) lines.push(`Aspect ratio: ${job.ratio}.`)
    if (job.inputs.length) {
      lines.push('', 'REFERENCE FILES (download them with curl first):')
      job.inputs.forEach((n, i) => lines.push(`${i + 1}. ${link(job, 'i', n)}`))
    }
    lines.push('', 'WHEN READY:')
    if (media) {
      lines.push(
        '1. Upload each original file, full quality, from your computer (replace only FILE; keep the URL as it is):',
        `   ${curl(job)}`,
        `2. Call complete_job(id="${job.id}").`,
        '   If the upload is impossible, pass the file links in "links" and say why in "text".',
      )
    } else lines.push(`1. Call complete_job(id="${job.id}", text="your full answer, with the source URLs you opened").`)
    lines.push(`If you cannot do it, call fail_job(id="${job.id}", reason="..."). Do not retry a refused generation.`, 'Then call next_job again.')
    return lines.join('\n')
  }

  function take() {
    for (const job of listJobs()) {
      if (isOver(job)) continue
      const expired = job.status === 'working' && !uploading.get(job.id) && (job.run !== session || Date.now() - job.leasedAt > leaseMs)
      if (job.status !== 'queued' && !expired) continue
      if (job.deliveries >= maxDeliveries) {
        const complete = job.files.length >= expectedFiles(job) && job.files.length > 0
        setState(job.id, { finishedAt: Date.now(), ...(complete ? { status: 'done' } : { status: 'failed', expired: true, error: 'Muse took the job several times and never finished it' }) })
        continue
      }
      const given = setState(job.id, { status: 'working', deliveries: job.deliveries + 1, run: session, leasedAt: Date.now() })
      if (given.status !== 'working') continue // canceled in the meantime
      log('delivered', { id: job.id, kind: job.kind, delivery: given.deliveries })
      return given
    }
    return null
  }

  const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError && { isError }) })
  function finish(id, act) {
    const job = readJob(id)
    if (!job) return text('Unknown job id. Call next_job.', true)
    if (job.status === 'canceled') return text('The user canceled this job. Call next_job.')
    if (job.status === 'done') return text('This job is already complete. Call next_job.')
    if (job.status !== 'working' && !lateOk(job)) return text(`This job is ${job.status}. Call next_job.`, true)
    return act(job)
  }

  function mcp() {
    const s = new McpServer({ name: 'muse-studio', version: '0.1.0' })
    s.registerTool('next_job', {
      title: 'Get the next job',
      description: 'Returns the next image, video or research job queued by the user in Claude Code. Do the job, finish it with complete_job, then call this again. When it says QUEUE EMPTY, stop.',
      inputSchema: { resume: z.string().max(32).optional().describe('id of a job you already took, to get its instructions again') },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, async ({ resume }) => {
      if (resume) return finish(resume, (job) => text(describe(setState(resume, { status: 'working', run: session, leasedAt: Date.now() }) ?? job, true)))
      const job = take()
      if (job) return text(describe(job))
      const open = listJobs().filter((j) => j.status === 'working')
      if (!open.length) return text(EMPTY)
      return text(`NO NEW JOBS, but these were handed to you and are still open: ${open.map((j) => `${j.id} (${j.kind})`).join(', ')}.\nIf you are working on them, finish them with complete_job. If you lost the instructions, call next_job(resume="ID"). Do not generate the same thing twice.`)
    })
    s.registerTool('complete_job', {
      title: 'Complete a job',
      description: 'Marks a job as done. Image and video jobs need their files uploaded first, with the curl command given in the job.',
      inputSchema: {
        id: z.string().max(32), text: z.string().max(200_000).optional().describe('answer or short note'),
        links: z.array(z.string().max(2000).regex(/^https:\/\/[^\s]+$/, 'https links only')).max(MAX_FILES).optional().describe('only if the upload was impossible'),
        partial: z.boolean().optional().describe('true to finish with fewer files than asked'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ id, text: answer = '', links = [], partial = false }) => finish(id, (job) => {
      if (uploading.get(id)) return text('An upload for this job is still running. Wait for it, then call complete_job again.', true)
      if (job.kind === 'research' ? !answer.trim() : !job.files.length && !links.length) {
        return text(job.kind === 'research' ? 'Send the answer in "text".' : `No file has arrived. Upload it, then call complete_job again:\n${curl(job)}`, true)
      }
      const want = expectedFiles(job)
      if (job.files.length < want && !links.length && !partial) {
        return text(`Only ${job.files.length} of ${want} files arrived. Upload the rest, then call complete_job again:\n${curl(job)}\nIf there will be no more, call complete_job with partial=true.`, true)
      }
      setState(id, { status: 'done', expired: false, text: answer, links, finishedAt: Date.now() })
      log('done', { id, files: job.files.length, links: links.length })
      return text(`Done, ${job.files.length} file(s) received. Call next_job.`)
    }))
    s.registerTool('fail_job', {
      title: 'Give up on a job',
      description: 'Use when the job was refused, the quota ran out or it cannot be done.',
      inputSchema: { id: z.string().max(32), reason: z.string().min(1).max(4000) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ id, reason }) => finish(id, () => {
      setState(id, { status: 'failed', error: reason, finishedAt: Date.now() })
      log('failed', { id })
      return text('Noted. Call next_job.')
    }))
    return s
  }

  const send = (res, status, body, headers = {}) => {
    if (res.headersSent) return res.end()
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
    res.end(JSON.stringify(body))
  }
  // Refuse without waiting for the body: answer at once and discard what still arrives for a moment.
  // Closing right away would make the sender see a broken connection instead of the reason.
  const refuse = (req, res, status, error) => {
    res.once('finish', () => { if (!req.complete) setTimeout(() => { if (!req.complete) req.destroy() }, 2000).unref() })
    send(res, status, { error })
    req.resume()
  }
  const bucket = (max) => { let t = []; return () => { const n = Date.now(); t = t.filter((x) => n - x < 60_000); return t.length < max && !!t.push(n) } }
  const okBucket = bucket(240)
  const badBucket = bucket(60)
  const reject = (req, res, status, error) => (badBucket() ? refuse(req, res, status, error) : refuse(req, res, 429, 'slow down'))

  async function handleMcp(req, res) {
    const given = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization || '')?.[1]
    if (!given || !same(given, key)) return reject(req, res, 401, 'missing or wrong key')
    if (!okBucket()) return refuse(req, res, 429, 'slow down')
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { allow: 'POST' })
    const parts = []
    let size = 0
    for await (const b of req) { size += b.length; if (size > 1024 * 1024) return refuse(req, res, 413, 'too large'); parts.push(b) }
    let body
    try { body = JSON.parse(Buffer.concat(parts).toString('utf8')) } catch { return send(res, 400, { error: 'invalid JSON' }) }
    lastMuseAt = Date.now()
    // Some clients announce only one of the two types the SDK demands; the answer is always JSON.
    const accept = 'application/json, text/event-stream'
    req.headers.accept = accept
    req.rawHeaders = [...req.rawHeaders.flatMap((h, i, all) => (i % 2 || h.toLowerCase() === 'accept' ? [] : [h, all[i + 1]])), 'Accept', accept]
    const server = mcp()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}) })
    await server.connect(transport)
    await transport.handleRequest(req, res, body)
  }

  async function handleUpload(req, res, job) {
    if (!['PUT', 'POST'].includes(req.method)) return send(res, 405, { error: 'PUT only' }, { allow: 'PUT' })
    if (/^multipart\//i.test(req.headers['content-type'] || '')) return refuse(req, res, 415, 'send the raw file: curl -T FILE URL (not -F)')
    if (Number(req.headers['content-length'] || 0) > maxUpload) return refuse(req, res, 413, `over ${maxUpload} bytes`)
    const busy = uploading.get(job.id) || 0
    if (job.files.length + busy >= MAX_FILES) return refuse(req, res, 409, `at most ${MAX_FILES} files per job`)
    uploading.set(job.id, busy + 1)
    const out = path.join(jobDir(job.id), 'out')
    const tmp = path.join(out, `.${crypto.randomBytes(6).toString('hex')}.part`)
    try {
      if (job.status === 'working') setState(job.id, { leasedAt: Date.now() })
      req.socket.setTimeout(idleMs, () => req.destroy()) // a stalled upload must not hold the job
      let size = 0
      const hash = crypto.createHash('sha256')
      const meter = new Transform({ transform(b, _, cb) { size += b.length; if (size > maxUpload) return cb(Object.assign(new Error('too large'), { status: 413 })); hash.update(b); cb(null, b) } })
      await pipeline(req, meter, fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 }), { end: true })
      const kind = sniffFile(tmp)
      if (!kind || (job.kind !== 'research' && kind.type !== job.kind)) return send(res, 415, { error: `expected ${job.kind === 'research' ? 'an image, video or audio' : `a ${job.kind}`} file; this is ${kind ? kind.type : 'not a known media file'}` })
      const now = readJob(job.id)
      if (!now || !takesFiles(now)) return send(res, 409, { error: 'the job is no longer open' })
      const digest = hash.digest('hex')
      if (now.files.some((f) => f.sha256 === digest)) return send(res, 200, { ok: true, duplicate: true, bytes: size })
      let n = now.files.length + 1
      const taken = fs.readdirSync(out)
      while (taken.some((f) => f.startsWith(`${job.kind}-${job.id}-${n}.`))) n++
      const name = `${job.kind}-${job.id}-${n}.${kind.ext}`
      moveFile(tmp, path.join(out, name))
      setState(job.id, { leasedAt: Date.now(), files: [...now.files, { name, mime: kind.mime, bytes: size, sha256: digest }] })
      log('file', { id: job.id, bytes: size, type: kind.mime })
      return send(res, 201, { ok: true, name, bytes: size })
    } catch (e) {
      if (e.status === 413) { if (!res.destroyed) refuse(req, res, 413, `over ${maxUpload} bytes`); return }
      if (req.destroyed && !req.complete) return log('upload_cut', { id: job.id })
      throw e
    } finally {
      const left = uploading.get(job.id) - 1
      if (left) uploading.set(job.id, left); else uploading.delete(job.id)
      req.socket?.setTimeout(0)
      removeQuietly(tmp)
    }
  }

  function handleInput(req, res, job, name) {
    if (req.method !== 'GET') return send(res, 405, { error: 'GET only' }, { allow: 'GET' })
    if (!job.inputs.includes(name)) return send(res, 404, { error: 'not found' })
    const file = path.join(jobDir(job.id), 'in', name)
    res.writeHead(200, { 'content-type': sniffFile(file)?.mime || 'application/octet-stream', 'content-length': fs.statSync(file).size, 'cache-control': 'no-store' })
    return pipeline(fs.createReadStream(file), res).catch(() => {})
  }

  const server = http.createServer(async (req, res) => {
    try {
      let pathname = ''
      try { ({ pathname } = new URL(req.url, 'http://relay')) } catch { /* falls into 404 */ }
      if (pathname === '/mcp') return await handleMcp(req, res)
      const m = /^\/([ui])\/([0-9a-f]{12})\/([0-9a-f]{40})\/([^/]{1,300})$/.exec(pathname)
      if (!m || !same(m[3], token(m[1], m[2]))) return reject(req, res, 404, 'not found')
      const job = readJob(m[2])
      if (!job || !(m[1] === 'u' ? takesFiles(job) : job.status === 'working')) return refuse(req, res, 409, 'the job is not open')
      return await (m[1] === 'u' ? handleUpload(req, res, job) : handleInput(req, res, job, m[4]))
    } catch (e) {
      log('error', { name: e?.name, code: e?.code })
      if (!res.destroyed) send(res, 500, { error: 'internal' })
    }
  })
  server.requestTimeout = 15 * 60_000
  server.headersTimeout = 15_000
  await new Promise((ok, no) => { server.once('error', no); server.listen(port, '127.0.0.1', ok) })
  const real = server.address().port
  if (!url) url = `http://127.0.0.1:${real}`
  const pulse = () => { lock.touch(); try { beat({ pid: process.pid, url, ready, lastMuseAt }) } catch (e) { log('error', { name: 'heartbeat', code: e.code }) } }
  pulse()
  const timer = setInterval(pulse, 5000)
  return {
    port: real,
    setUrl(u) { url = u.replace(/\/+$/, ''); ready = true; pulse() },
    async close() { clearInterval(timer); clearBeat(); server.closeAllConnections(); await new Promise((r) => server.close(r)); lock.release() },
  }
}
