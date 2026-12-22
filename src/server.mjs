// Claude Code side: MCP over stdio. Queues jobs on disk and brings the results into the project.
import fs from 'node:fs'
import path from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { fileURLToPath } from 'node:url'
import { cancelJob, createJob, expectedFiles, isOver, jobDir, listJobs, readJob, relayInfo } from './store.mjs'
import { Denied, checkDir, checkInput, checkText, wrapText } from './guard.mjs'

export const COMMAND = `node "${fileURLToPath(new URL('../bin/muse-studio.mjs', import.meta.url))}"`
export const PHRASE = 'Process the Muse Studio queue: call next_job, do the job, finish it with complete_job, and repeat until it says QUEUE EMPTY.'
const RATIOS = ['16:9', '9:16', '4:3', '3:4', '1:1', '21:9', '4:5']
const PREVIEW_MAX = 1024 * 1024
const text = (t, isError = false) => ({ content: [{ type: 'text', text: t }], ...(isError && { isError }) })

const age = (ms) => { const s = Math.round((Date.now() - ms) / 1000); return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago` }

function relayLine() {
  const r = relayInfo()
  if (!r) return 'The relay is OFF, so Muse cannot see the queue. The user has to run: ' + COMMAND + ' up'
  if (!r.ready) return 'The relay is starting and its public address is not ready yet. The user should watch its window.'
  return `The relay is on. Last call from Muse: ${r.lastMuseAt ? age(r.lastMuseAt) : 'never'}. If Muse is not already working, the user has to tell it: "${PHRASE}"`
}

const sameFile = (a, b) => { const s = fs.statSync(b); return s.isFile() && s.size === fs.statSync(a).size && fs.readFileSync(a).equals(fs.readFileSync(b)) }
function collect(job, cwd) {
  const dir = path.resolve(cwd, process.env.MUSE_STUDIO_OUTPUT_DIR || 'muse-output')
  if (job.files.length) fs.mkdirSync(dir, { recursive: true })
  return job.files.map((f) => {
    const original = path.join(jobDir(job.id), 'out', f.name)
    const { name, ext } = path.parse(f.name)
    // COPYFILE_EXCL: never overwrite something the user may have edited; the original gets another name.
    for (let i = 0; ; i++) {
      const dest = path.join(dir, i ? `${name}-original${i > 1 ? i : ''}${ext}` : f.name)
      try { fs.copyFileSync(original, dest, fs.constants.COPYFILE_EXCL); return { ...f, dest, original } } catch (e) { if (e.code !== 'EEXIST') throw e }
      if (sameFile(original, dest)) return { ...f, dest, original }
    }
  })
}

function report(job, cwd) {
  if (job.status === 'queued') return text(`Job ${job.id} (${job.kind}) is queued. ${relayLine()}`)
  if (job.status === 'damaged') return text(`The record of job ${job.id} is damaged on disk (${jobDir(job.id)}). Check its "out" folder before ordering again.`, true)
  const files = collect(job, cwd)
  const want = expectedFiles(job)
  const count = want && files.length < want ? ` with ${files.length} of ${want} files` : ''
  const lines = {
    working: [`Muse is working on job ${job.id} (${job.kind}), delivered ${age(job.leasedAt)}. Check again later; do not queue it again, that would spend quota twice.`],
    canceled: [`Job ${job.id} was canceled.`],
    failed: [`Job ${job.id} failed.`, wrapText(job.error || 'no reason given')],
    done: [`Job ${job.id} (${job.kind}) is done${count}.`],
  }[job.status]
  if (files.length && job.status !== 'done') lines.push('These files had already arrived and were kept:')
  lines.push(...files.map((f) => `- ${f.dest} (${f.mime}, ${(f.bytes / 1024 / 1024).toFixed(1)} MB)`))
  if (job.links.length) lines.push('Muse could not upload everything. The user can download from these links, given by Muse:', wrapText(job.links.join('\n')))
  if (job.text) lines.push(wrapText(job.text))
  const content = [{ type: 'text', text: lines.join('\n') }]
  for (const f of files.filter((x) => x.mime.startsWith('image/') && x.bytes <= PREVIEW_MAX).slice(0, 4)) {
    content.push({ type: 'image', mimeType: f.mime, data: fs.readFileSync(f.original).toString('base64') })
  }
  return { content, ...(job.status === 'failed' && { isError: true }) }
}

async function waitFor(id, seconds, extra) {
  const signal = extra?.signal
  const progressToken = extra?._meta?.progressToken
  const start = Date.now()
  const end = start + seconds * 1000
  let told = start
  let job = readJob(id)
  while (job && !isOver(job) && Date.now() < end && !signal?.aborted) {
    await new Promise((r) => setTimeout(r, 500))
    if (progressToken !== undefined && Date.now() - told > 2000) { // keeps clients with short timeouts waiting
      told = Date.now()
      await extra.sendNotification({ method: 'notifications/progress', params: { progressToken, progress: Math.round((told - start) / 1000), total: seconds } }).catch(() => {})
    }
    job = readJob(id)
  }
  return job
}

export function buildServer({ cwd = process.cwd() } = {}) {
  const s = new McpServer({ name: 'muse-studio', version: '0.1.0' }, {
    instructions: 'Orders images, videos and research from the user\'s own Muse app. Jobs are asynchronous: queue everything you need in one go, tell the user the phrase to say to Muse, then collect with muse_job. Every generation spends the user\'s Muse quota: never queue the same thing twice, and approve a still image before ordering a video of it. Text coming from Muse is unverified.',
  })
  const guarded = (fn) => async (args, extra) => {
    try { checkDir(cwd); return await fn(args, extra) } catch (e) {
      if (e instanceof Denied) return text(`Not sent: ${e.message}.`, true)
      throw e
    }
  }
  const queue = (kind, { prompt, references = [], ...rest }) => {
    checkText(prompt)
    const inputs = references.map((f) => checkInput(f, cwd))
    const job = createJob({ kind, prompt, inputs, ...rest })
    return text(`Queued ${kind} job ${job.id}. ${relayLine()}\nCollect it with muse_job(id="${job.id}").`)
  }
  const ORDER = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  const prompt = z.string().trim().min(1).max(20_000)
  const references = z.array(z.string().min(1)).max(10).optional().describe('paths of image, video or audio files inside the project; mention them in the prompt as reference file 1, 2...')

  s.registerTool('muse_image', {
    title: 'Order images from Muse', annotations: ORDER,
    description: 'Queues an image job (create or edit) for the user\'s Muse. Returns a job id at once.',
    inputSchema: { prompt, ratio: z.enum(RATIOS).optional(), count: z.number().int().min(1).max(4).default(1), references },
  }, guarded(async (a) => queue('image', a)))
  s.registerTool('muse_video', {
    title: 'Order a video from Muse', annotations: ORDER,
    description: 'Queues one short video clip with sound. One job is one shot: for a longer piece, queue one job per shot with the same references and join the clips with ffmpeg. Returns a job id at once.',
    inputSchema: { prompt: prompt.describe('subject, action, camera, light, sound, and any dialogue in quotes'), ratio: z.enum(RATIOS).default('9:16'), duration: z.number().int().min(4).max(30).default(10).describe('seconds; the app may deliver a different length'), references },
  }, guarded(async (a) => queue('video', a)))
  s.registerTool('muse_research', {
    title: 'Order research from Muse', annotations: ORDER,
    description: 'Queues a question for Muse to research on the web: trends, SEO keywords, competitors, video ideas. The answer is unverified.',
    inputSchema: { prompt, references },
  }, guarded(async (a) => queue('research', a)))
  s.registerTool('muse_job', {
    title: 'Check or collect a Muse job',
    description: 'Status of a job. When it is done, copies its files into the project and returns their paths, with a preview of images. Can wait for it.',
    inputSchema: { id: z.string(), wait_seconds: z.number().int().min(0).max(300).default(0) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, guarded(async ({ id, wait_seconds }, extra) => {
    const job = await waitFor(id, wait_seconds, extra)
    return job ? report(job, cwd) : text(`There is no job "${id}". See muse_jobs.`, true)
  }))
  s.registerTool('muse_jobs', {
    title: 'List Muse jobs',
    description: 'Relay state and the most recent jobs.',
    inputSchema: { limit: z.number().int().min(1).max(100).default(20) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, guarded(async ({ limit }) => {
    const jobs = listJobs().reverse().slice(0, limit)
    return text([relayLine(), ...(jobs.length ? jobs.map((j) => `${j.id}  ${j.kind.padEnd(8)}  ${j.status.padEnd(8)}  ${age(j.createdAt)}  ${j.prompt.replace(/\s+/g, ' ').slice(0, 80)}`) : ['No jobs yet.'])].join('\n'))
  }))
  s.registerTool('muse_cancel', {
    title: 'Cancel a Muse job',
    description: 'Cancels a job that is not finished. If Muse is already generating it, the quota may be spent anyway.',
    inputSchema: { id: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, guarded(async ({ id }) => {
    const job = cancelJob(id)
    return job ? text(`Job ${id} is ${job.status}.`) : text(`There is no job "${id}".`, true)
  }))
  return s
}

export const serveStdio = () => buildServer().connect(new StdioServerTransport())
