import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
export const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(5000, 7)])
export function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'muse-studio-')))
  const cwd = path.join(root, 'project')
  fs.mkdirSync(cwd)
  process.env.MUSE_STUDIO_HOME = path.join(root, 'home')
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  return { root, cwd, home: process.env.MUSE_STUDIO_HOME }
}
const talk = (c) => async (name, args = {}) => { const r = await c.callTool({ name, arguments: args }); return { text: r.content.filter((x) => x.type === 'text').map((x) => x.text).join('\n'), content: r.content, isError: !!r.isError } }
export async function claude(t, buildServer, cwd) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  const c = new Client({ name: 'claude', version: '1' })
  await buildServer({ cwd }).connect(a)
  await c.connect(b)
  t.after(() => c.close())
  return talk(c)
}
export async function muse(t, base, key) {
  const c = new Client({ name: 'muse', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${key}` } } }))
  t.after(() => c.close())
  return talk(c)
}
export const uploadUrl = (job) => /"(https?:\/\/[^"]+\/u\/[^"]+)\/[^\/"]+"/.exec(job)?.[1]
export const jobId = (s) => /job ([0-9a-f]{12})/i.exec(s)[1]
