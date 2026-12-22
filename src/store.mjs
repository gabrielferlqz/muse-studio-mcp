// Disk queue shared by the Claude side (creates, cancels, collects) and the relay (delivers, completes).
// Each file has a single writer: job.json is written once by Claude, state.json only by the relay.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

export const home = () => process.env.MUSE_STUDIO_HOME || path.join(os.homedir(), '.muse-studio')
const jobsDir = () => path.join(home(), 'jobs')
const ID = /^[0-9a-f]{12}$/
export const validId = (id) => typeof id === 'string' && ID.test(id)
export const jobDir = (id) => {
  if (!validId(id)) throw new Error('invalid job id')
  return path.join(jobsDir(), id)
}

const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
export function writeJson(file, data) {
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try { fs.writeFileSync(fd, JSON.stringify(data, null, 2)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  try { moveFile(tmp, file) } catch (e) { removeQuietly(tmp); throw e }
}
// Windows refuses to replace a file while someone (a reader, an antivirus) has it open: retry briefly.
export function moveFile(from, to) {
  for (let i = 0; ; i++) {
    try { return fs.renameSync(from, to) } catch (e) {
      if (i >= 30 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e
      nap(10)
    }
  }
}
export function removeQuietly(file) { try { fs.rmSync(file, { force: true }) } catch { /* cleaned at the next start */ } }
export function readJson(file) {
  for (let i = 0; ; i++) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (e) {
      if (e.code === 'ENOENT') return null
      if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e
      nap(10)
    }
  }
}

// 32 random bytes, created on first use, never printed or logged.
export function secret(name) {
  const file = path.join(home(), `${name}.key`)
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 })
  try { fs.writeFileSync(file, crypto.randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 }) } catch (e) {
    if (e.code !== 'EEXIST') throw e
  }
  const value = fs.readFileSync(file, 'utf8').trim()
  if (value.length < 32) throw new Error(`key too short in ${file}: delete it to generate a new one`)
  return value
}

// inputs: [{ source, ext }], already checked by the caller.
export function createJob({ inputs = [], ...data }) {
  const id = crypto.randomBytes(6).toString('hex')
  fs.mkdirSync(jobsDir(), { recursive: true, mode: 0o700 })
  const tmp = path.join(jobsDir(), `.new-${id}`)
  try {
    fs.mkdirSync(path.join(tmp, 'in'), { recursive: true })
    fs.mkdirSync(path.join(tmp, 'out'))
    const names = inputs.map(({ source, ext }, i) => {
      const name = `${i + 1}.${ext}`
      fs.copyFileSync(source, path.join(tmp, 'in', name))
      return name
    })
    writeJson(path.join(tmp, 'job.json'), { id, createdAt: Date.now(), inputs: names, ...data })
    fs.renameSync(tmp, path.join(jobsDir(), id)) // the job appears whole or not at all
  } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e }
  return readJob(id)
}

const FRESH = { status: 'queued', deliveries: 0, files: [], links: [] }
export const isOver = (job) => ['done', 'failed', 'canceled', 'damaged'].includes(job.status)
export const expectedFiles = (job) => (job.kind === 'image' ? job.count : job.kind === 'video' ? 1 : 0)

export function readJob(id) {
  if (!validId(id)) return null
  const dir = jobDir(id)
  let job
  let state
  try {
    job = readJson(path.join(dir, 'job.json'))
    if (!job) return null
    state = readJson(path.join(dir, 'state.json'))
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e
    // Never put it back in the queue by guessing: the generation may already be paid for.
    return { ...FRESH, inputs: [], prompt: '', kind: '?', createdAt: 0, ...job, id, status: 'damaged' }
  }
  const all = { ...job, ...FRESH, ...state }
  if (!isOver(all) && fs.existsSync(path.join(dir, 'cancel'))) all.status = 'canceled'
  return all
}

export function setState(id, patch) {
  const file = path.join(jobDir(id), 'state.json')
  writeJson(file, { ...FRESH, ...readJson(file), ...patch })
  return readJob(id)
}

export function cancelJob(id) {
  const job = readJob(id)
  if (!job) return null
  if (!isOver(job)) fs.writeFileSync(path.join(jobDir(id), 'cancel'), '') // its date is the date of the cancellation
  return readJob(id)
}

export function listJobs() {
  let names = []
  try { names = fs.readdirSync(jobsDir()) } catch (e) { if (e.code !== 'ENOENT') throw e }
  return names.filter(validId).map(readJob).filter(Boolean)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

// ---------- relay heartbeat ----------
const relayFile = () => path.join(home(), 'relay.json')
export const beat = (data) => writeJson(relayFile(), { ...data, beatAt: Date.now() })
export const clearBeat = () => fs.rmSync(relayFile(), { force: true })
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
// One relay per queue: two of them would hand out the same job twice. The lock is touched at every heartbeat,
// so one left by a crash goes stale even if its process number was reused.
const LOCK_STALE = 60_000
export function lockRelay() {
  const file = path.join(home(), 'relay.lock')
  const mine = `${process.pid} ${crypto.randomBytes(6).toString('hex')}`
  const read = () => { try { return fs.readFileSync(file, 'utf8') } catch { return '' } }
  const write = () => { try { fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o600 }); return true } catch (e) { if (e.code !== 'EEXIST') throw e; return false } }
  const busy = () => {
    let age
    try { age = Date.now() - fs.statSync(file).mtimeMs } catch { return false }
    const pid = parseInt(read(), 10)
    return age < LOCK_STALE && !(pid > 0 && !alive(pid))
  }
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 })
  if (!write()) {
    let ok = false
    if (!busy()) { removeQuietly(file); ok = write(); if (ok) nap(100) } // someone else may be taking over the same stale lock
    if (!ok || read() !== mine) throw new Error('a relay is already running on this computer')
  }
  return {
    touch() { const now = new Date(); try { fs.utimesSync(file, now, now) } catch { /* the next one will do */ } },
    release() { if (read() === mine) removeQuietly(file) },
  }
}
export function relayInfo() {
  let r
  try { r = readJson(relayFile()) } catch { return null } // unreadable is the same as off
  return r && Date.now() - r.beatAt < 20_000 && alive(r.pid) ? r : null
}

const canceledAt = (id) => { try { return fs.statSync(path.join(jobDir(id), 'cancel')).mtimeMs } catch { return 0 } }
// Deletes finished jobs older than `days`. Copies already collected into projects are not touched.
export function clean(days) {
  const old = listJobs().filter((j) => ['done', 'failed', 'canceled'].includes(j.status) && Date.now() - (j.finishedAt || canceledAt(j.id) || j.createdAt) > days * 86_400_000)
  for (const j of old) fs.rmSync(jobDir(j.id), { recursive: true, force: true, maxRetries: 5 })
  return old.length
}
