// One test per failure found in the independent review.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { startRelay } from '../src/relay.mjs'
import { buildServer } from '../src/server.mjs'
import { listJobs, readJob, secret, setState } from '../src/store.mjs'
import { MP4, PNG, claude, jobId, muse, sandbox, uploadUrl } from './helpers.mjs'

const put = (u, body) => fetch(u, { method: 'PUT', body })
const png = (n) => Buffer.concat([PNG, Buffer.from([n])])
const pause = (ms) => new Promise((r) => setTimeout(r, ms))
async function world(t, opts = {}) {
  const box = sandbox(t)
  const relay = await startRelay({ port: 0, ...opts })
  let open = true
  const close = async () => { if (open) { open = false; await relay.close() } }
  t.after(close)
  const base = `http://127.0.0.1:${relay.port}`
  return { ...box, base, close, ask: await claude(t, buildServer, box.cwd), m: await muse(t, base, secret('muse')) }
}
// An upload that sends the first part and leaves the rest for later.
function slowPut(url, head) {
  const req = http.request(url, { method: 'PUT', headers: { 'transfer-encoding': 'chunked' } })
  const done = new Promise((r) => { req.on('response', (res) => { res.resume(); r(res.statusCode) }); req.on('error', () => r('cut')) })
  req.write(head)
  return { req, done }
}

test('1: a leftover that cannot be deleted does not lock the job', async (t) => {
  const w = await world(t)
  const id = jobId((await w.ask('muse_video', { prompt: 'x' })).text)
  const u = uploadUrl((await w.m('next_job')).text)
  const rm = fs.rmSync
  t.mock.method(fs, 'rmSync', (p, o) => { if (String(p).endsWith('.part')) throw Object.assign(new Error('busy'), { code: 'EPERM' }); return rm(p, o) })
  await put(`${u}/f`, PNG)
  t.mock.restoreAll()
  assert.equal((await put(`${u}/f`, MP4)).status, 201)
  assert.equal((await w.m('complete_job', { id })).isError, false)
})

test('2: files already received survive a failure and a redelivery', async (t) => {
  const w = await world(t, { leaseMs: 60, maxDeliveries: 2 })
  const a = jobId((await w.ask('muse_image', { prompt: 'x', count: 4 })).text)
  await put(`${uploadUrl((await w.m('next_job')).text)}/f`, png(1))
  await w.m('fail_job', { id: a, reason: 'quota' })
  const ra = await w.ask('muse_job', { id: a })
  assert.match(ra.text, /failed[\s\S]*image-.*-1\.png/)
  const b = jobId((await w.ask('muse_video', { prompt: 'y' })).text)
  await put(`${uploadUrl((await w.m('next_job')).text)}/f`, MP4)
  await pause(80)
  assert.match((await w.m('next_job')).text, /1 file\(s\) already received/)
  await pause(80); await w.m('next_job')
  const rb = await w.ask('muse_job', { id: b })
  assert.match(rb.text, /video-.*-1\.mp4/); assert.equal(rb.isError, false)
})

test('3: the deadline does not expire during an upload; a late result is accepted', async (t) => {
  const w = await world(t, { leaseMs: 100, maxDeliveries: 1 })
  const a = jobId((await w.ask('muse_video', { prompt: 'x' })).text)
  const up = slowPut(`${uploadUrl((await w.m('next_job')).text)}/f`, MP4.subarray(0, 100))
  await pause(250)
  await w.m('next_job')
  assert.equal(readJob(a).status, 'working')
  up.req.end(MP4.subarray(100)); assert.equal(await up.done, 201)
  await w.m('complete_job', { id: a })
  const b = jobId((await w.ask('muse_video', { prompt: 'y' })).text)
  const u = uploadUrl((await w.m('next_job')).text)
  await pause(150); await w.m('next_job')
  assert.equal(readJob(b).status, 'failed')
  assert.equal((await put(`${u}/f`, MP4)).status, 201)
  assert.equal((await w.m('complete_job', { id: b })).isError, false)
  assert.equal(readJob(b).status, 'done')
})

test('4: lost answer and relay restart do not hide the open job', async (t) => {
  const w = await world(t)
  const id = jobId((await w.ask('muse_video', { prompt: 'x' })).text)
  await w.m('next_job')
  const again = (await w.m('next_job')).text
  assert.doesNotMatch(again, /^QUEUE EMPTY/); assert.ok(again.includes(id))
  const resumed = (await w.m('next_job', { resume: id })).text
  assert.ok(uploadUrl(resumed)); assert.match(resumed, /WARNING/)
  assert.equal(readJob(id).deliveries, 1)
  assert.ok(uploadUrl((await w.m('complete_job', { id })).text), 'the error brings the current address')
  await w.close()
  const relay = await startRelay({ port: 0 }); t.after(() => relay.close())
  const m2 = await muse(t, `http://127.0.0.1:${relay.port}`, secret('muse'))
  const job = (await m2('next_job')).text
  assert.ok(job.includes(id)); assert.match(job, /WARNING/)
  assert.equal((await put(`${uploadUrl(job)}/f`, MP4)).status, 201)
})

test('5: a damaged file neither duplicates an order nor stops the queue', async (t) => {
  const w = await world(t)
  const bad = jobId((await w.ask('muse_image', { prompt: 'bad' })).text)
  setState(bad, {}); fs.writeFileSync(path.join(w.home, 'jobs', bad, 'state.json'), '')
  await w.close(); fs.writeFileSync(path.join(w.home, 'relay.json'), Buffer.alloc(40))
  const r = await w.ask('muse_image', { prompt: 'good' })
  assert.equal(r.isError, false)
  const relay = await startRelay({ port: 0 }); t.after(() => relay.close())
  const m = await muse(t, `http://127.0.0.1:${relay.port}`, secret('muse'))
  assert.ok((await m('next_job')).text.includes(jobId(r.text)))
  assert.match((await w.ask('muse_jobs')).text, new RegExp(`${bad}.*damaged`))
  assert.equal((await w.ask('muse_job', { id: bad })).isError, true)
  assert.equal(listJobs().length, 2)
})

test('6: useless links are refused and an incomplete result is not final', async (t) => {
  const w = await world(t)
  const id = jobId((await w.ask('muse_image', { prompt: 'x', count: 2 })).text)
  const u = uploadUrl((await w.m('next_job')).text)
  assert.equal((await w.m('complete_job', { id, links: ['javascript:alert(1)'] })).isError, true)
  await put(`${u}/f`, png(1))
  assert.match((await w.m('complete_job', { id })).text, /1 of 2/)
  assert.equal(readJob(id).status, 'working')
  await w.m('complete_job', { id, partial: true })
  assert.match((await w.ask('muse_job', { id })).text, /1 of 2/)
  assert.equal((await put(`${u}/f`, png(2))).status, 201)
  assert.match((await w.ask('muse_job', { id })).text, /-2\.png/)
})

test('9: a stalled upload is dropped', async (t) => {
  const w = await world(t, { idleMs: 200 })
  const id = jobId((await w.ask('muse_video', { prompt: 'x' })).text)
  const u = uploadUrl((await w.m('next_job')).text)
  const up = slowPut(`${u}/f`, MP4.subarray(0, 100))
  await put(`${u}/f`, MP4)
  await pause(500)
  assert.equal((await w.m('complete_job', { id })).isError, false)
  assert.equal(await up.done, 'cut')
})

test('12: blocklist ignores spacing and punctuation; more secret formats', async (t) => {
  const w = await world(t)
  const no = async (prompt) => assert.equal((await w.ask('muse_research', { prompt })).isError, true, prompt)
  await no(`k sk_live_${'a1'.repeat(12)}`); await no(`k npm_${'a1'.repeat(18)}`); await no('postgres://user:pass@host/db')
  fs.writeFileSync(path.join(w.home, 'config.json'), JSON.stringify({ blocklist: ['Cliente Tal'] }))
  await no('o cliente  tal'); await no('o cliente\ntal'); await no('o cliente-tal')
  assert.equal((await w.ask('muse_research', { prompt: 'see https://example.com/a?b=c@d' })).isError, false)
})

test('low: odd URL, Accept header, preview, progress', async (t) => {
  const w = await world(t)
  const raw = await new Promise((r) => http.get({ host: '127.0.0.1', port: new URL(w.base).port, path: '//' }, (x) => { x.resume(); r(x.statusCode) }))
  assert.equal(raw, 404)
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }
  const r = await fetch(`${w.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${secret('muse')}` }, body: JSON.stringify(init) })
  assert.equal(r.status, 200)
  const id = jobId((await w.ask('muse_image', { prompt: 'x' })).text)
  await put(`${uploadUrl((await w.m('next_job')).text)}/f`, PNG); await w.m('complete_job', { id })
  await w.ask('muse_job', { id })
  fs.writeFileSync(path.join(w.cwd, 'muse-output', `image-${id}-1.png`), Buffer.alloc(4e6))
  assert.equal(Buffer.from((await w.ask('muse_job', { id })).content.at(-1).data, 'base64').length, PNG.length)
})

test('clean deletes only old finished jobs', async (t) => {
  const { clean } = await import('../src/store.mjs')
  const w = await world(t)
  const a = jobId((await w.ask('muse_image', { prompt: 'a' })).text)
  const b = jobId((await w.ask('muse_image', { prompt: 'b' })).text)
  setState(a, { status: 'failed', finishedAt: Date.now() - 40 * 86_400_000 })
  assert.equal(clean(30), 1)
  assert.deepEqual(listJobs().map((j) => j.id), [b])
})
