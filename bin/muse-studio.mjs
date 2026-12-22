#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const HELP = `muse-studio-mcp            MCP server for Claude Code (stdio)
muse-studio-mcp up         start the relay and a Cloudflare quick tunnel
   --url https://...       use your own HTTPS tunnel instead
   --tunnel NAME           with --url: also run this named Cloudflare tunnel
   --port 8787             local port of the relay
muse-studio-mcp key        copy the connector key to the clipboard
muse-studio-mcp clean      delete finished jobs older than --days (default 30) from the queue folder`

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { url: { type: 'string' }, port: { type: 'string' }, tunnel: { type: 'string' }, days: { type: 'string' }, help: { type: 'boolean', short: 'h' } } })
  const cmd = positionals[0] || 'mcp'
  if (values.help) console.log(HELP)
  else if (cmd === 'mcp') await (await import('../src/server.mjs')).serveStdio()
  else if (cmd === 'up') {
    const port = Number(values.port ?? 8787)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port must be from 1 to 65535')
    if (values.url && !/^https:\/\/[^/?#]+\/?$/.test(values.url)) throw new Error('--url must look like https://host')
    if (values.tunnel && (!values.url || !/^[\w-]+$/.test(values.tunnel))) throw new Error('--tunnel needs a tunnel name and --url')
    await (await import('../src/up.mjs')).up({ url: values.url?.replace(/\/$/, ''), port, tunnel: values.tunnel })
  } else if (cmd === 'key') {
    const { home, secret } = await import('../src/store.mjs')
    const options = { win32: [[`${process.env.SystemRoot || 'C:\\Windows'}\\System32\\clip.exe`]], darwin: [['pbcopy']] }[process.platform] || [['wl-copy'], ['xclip', '-selection', 'clipboard']]
    const input = secret('muse')
    // stdout is ignored because xclip and wl-copy stay in the background holding it open.
    const ok = options.some(([bin, ...args]) => { const r = spawnSync(bin, args, { input, stdio: ['pipe', 'ignore', 'ignore'] }); return !r.error && r.status === 0 })
    if (!ok) throw new Error(`could not use the clipboard. Open ${join(home(), 'muse.key')} and copy the key from there`)
    console.log('Key copied. Paste it only in the secure credentials prompt of Muse.')
  } else if (cmd === 'clean') {
    const days = Number(values.days ?? 30)
    if (!(days >= 0)) throw new Error('--days must be a number')
    console.log(`${(await import('../src/store.mjs')).clean(days)} job(s) deleted.`)
  } else throw new Error(`unknown command "${cmd}"\n\n${HELP}`)
} catch (e) { console.error(`muse-studio-mcp: ${e.message}`); process.exit(1) }
