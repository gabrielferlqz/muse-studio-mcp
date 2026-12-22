// One test per failure found in the review made before the first release.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startRelay } from '../src/relay.mjs'
import { buildServer } from '../src/server.mjs'
import { cancelJob, clean, createJob, jobDir, readJob, secret } from '../src/store.mjs'
import { MP4, PNG, claude, jobId, muse, sandbox, uploadUrl } from './helpers.mjs'

const put = (u, body) => fetch(u, { method: 'PUT', body })
async function open(t, box) {
  const relay = await startRelay({ port: 0 })
  let on = true
  const close = async () => { if (on) { on = false; await relay.close() } }
  t.after(close)
  return { close, m: await muse(t, `http://127.0.0.1:${relay.port}`, secret('muse')) }
}
async function world(t) {
  const box = sandbox(t)
  return { ...box, ...(await open(t, box)), ask: await claude(t, buildServer, box.cwd) }
}

test('a second relay on the same queue is refused, and the lock is released', async (t) => {
  const w = await world(t)
  await assert.rejects(startRelay({ port: 0 }), /already running/)
  await w.close()
  await (await startRelay({ port: 0 })).close()
})

test('a lock left by a dead process does not block the start', async (t) => {
  const box = sandbox(t)
  fs.mkdirSync(box.home, { recursive: true })
  fs.writeFileSync(path.join(box.home, 'relay.lock'), '999999999')
  await (await startRelay({ port: 0 })).close()
})

test('a file saved just before a crash is found again and never overwritten', async (t) => {
  const w = await world(t)
  const id = jobId((await w.ask('muse_video', { prompt: 'x' })).text)
  await put(`${uploadUrl((await w.m('next_job')).text)}/f`, MP4)
  const state = path.join(jobDir(id), 'state.json')
  fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(fs.readFileSync(state)), files: [] }))
  const other = Buffer.concat([MP4, Buffer.from('other')])
  const again = await w.m('next_job', { resume: id })
  await put(`${uploadUrl(again.text)}/f`, other)
  assert.deepEqual(fs.readFileSync(path.join(jobDir(id), 'out', `video-${id}-1.mp4`)), MP4)
  await w.close()
  await open(t)
  assert.equal(readJob(id).files.length, 2)
})

test('the upload address does not open the reference files', async (t) => {
  const w = await world(t)
  fs.writeFileSync(path.join(w.cwd, 'a.png'), PNG)
  await w.ask('muse_image', { prompt: 'x', references: ['a.png'] })
  const job = (await w.m('next_job')).text
  const good = /https?:\/\/\S+\/i\/\S+/.exec(job)[0]
  assert.equal((await fetch(good)).status, 200)
  assert.notEqual((await fetch(`${uploadUrl(job).replace('/u/', '/i/')}/1.png`)).status, 200)
})

test('a disk error at the start of an upload does not lock the job', async (t) => {
  const w = await world(t)
  const id = jobId((await w.ask('muse_video', { prompt: 'x' })).text)
  const u = uploadUrl((await w.m('next_job')).text)
  const mv = fs.renameSync
  t.mock.method(fs, 'renameSync', (a, b) => { if (String(b).endsWith('state.json')) throw Object.assign(new Error('full'), { code: 'ENOSPC' }); return mv(a, b) })
  await put(`${u}/f`, MP4).catch(() => {})
  t.mock.restoreAll()
  await put(`${u}/f`, MP4)
  assert.equal((await w.m('complete_job', { id })).isError, false)
})

test('a job canceled at the moment of delivery is not handed over', async (t) => {
  const w = await world(t)
  const id = jobId((await w.ask('muse_video', { prompt: 'x' })).text)
  const mv = fs.renameSync
  t.mock.method(fs, 'renameSync', (a, b) => { if (String(b).endsWith('state.json')) fs.writeFileSync(path.join(jobDir(id), 'cancel'), ''); return mv(a, b) })
  const r = await w.m('next_job')
  t.mock.restoreAll()
  assert.match(r.text, /QUEUE EMPTY/)
})

test('collecting again never points to a file the user changed', async (t) => {
  const w = await world(t)
  const id = jobId((await w.ask('muse_video', { prompt: 'x' })).text)
  await put(`${uploadUrl((await w.m('next_job')).text)}/f`, MP4)
  await w.m('complete_job', { id })
  const file = path.join(w.cwd, 'muse-output', `video-${id}-1.mp4`)
  await w.ask('muse_job', { id })
  fs.writeFileSync(file, 'edited')
  const p = /^- (.+?) \(video/m.exec((await w.ask('muse_job', { id })).text)[1]
  assert.deepEqual(fs.readFileSync(p), MP4)
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited')
})

test('clean counts from the cancellation, not from the order', async (t) => {
  sandbox(t)
  const { id } = createJob({ kind: 'video', prompt: 'x' })
  const f = path.join(jobDir(id), 'job.json')
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f)), createdAt: Date.now() - 90 * 86_400_000 }))
  cancelJob(id)
  assert.equal(clean(30), 0)
})

test('a redelivered job tells Muse to wait for a generation still running', async (t) => {
  const w = await world(t)
  await w.ask('muse_video', { prompt: 'x' })
  await w.m('next_job'); await w.close()
  const again = await open(t)
  assert.match((await again.m('next_job')).text, /still (being generated|generating|running)/i)
})

test('the reason for a refusal reaches the sender, even with a large file still being sent', async (t) => {
  const w = await world(t)
  await w.ask('muse_video', { prompt: 'x' })
  const u = uploadUrl((await w.m('next_job')).text)
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${u}/f`, { method: 'PUT', body: Buffer.alloc(8 * 1024 * 1024), headers: { 'content-type': 'multipart/form-data; boundary=x' } })
    assert.equal(r.status, 415)
    assert.match((await r.json()).error, /raw file/)
  }
})
