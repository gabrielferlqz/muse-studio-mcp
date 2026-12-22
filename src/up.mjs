// Starts the relay and an HTTPS tunnel, and prints what to paste into Muse. Ctrl+C stops both.
import { spawn } from 'node:child_process'
import dns from 'node:dns/promises'
import fs from 'node:fs'
import path from 'node:path'
import { home, relayInfo } from './store.mjs'
import { startRelay } from './relay.mjs'
import { COMMAND, PHRASE } from './server.mjs'

// Windows also looks for programs in the current folder, which may be anyone's: use only PATH, as an absolute path.
function find(name) {
  const file = process.platform === 'win32' ? `${name}.exe` : name
  return (process.env.PATH || '').split(path.delimiter).filter((d) => path.isAbsolute(d)).map((d) => path.join(d, file)).find((f) => fs.existsSync(f))
}

const setup = (url) => `Add a custom MCP connector called Muse Studio.
URL: ${url}/mcp
Transport: Streamable HTTP. Authentication: header "Authorization: Bearer <key>". Ask me for the key in your secure credentials prompt, never in the chat.
Also send the header "User-Agent: muse-studio/1.0" on every request, uploads included: Cloudflare answers 403 to Python's default one (Python-urllib).
It has three tools: next_job, complete_job and fail_job. After connecting, list its tools and stop.`

// A lookup made before the name exists is cached as "not found", here and at public resolvers.
// So ask Cloudflare's own name servers, which do not cache, and only then show the address.
async function published(host, stopped, ms = 10 * 60_000) {
  const end = Date.now() + ms
  // Public resolvers on purpose: some Windows setups (VPNs) leave Node with a system resolver that never answers.
  const pub = new dns.Resolver({ timeout: 2000, tries: 2 })
  pub.setServers(['1.1.1.1', '8.8.8.8'])
  const names = await pub.resolveNs('trycloudflare.com')
  const zone = new dns.Resolver({ timeout: 2000, tries: 1 })
  zone.setServers((await Promise.all(names.map((n) => pub.resolve4(n)))).flat())
  while (Date.now() < end && !stopped()) {
    try { if ((await zone.resolve4(host)).length) return true } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 1000))
  }
  return false
}

export async function up({ url = '', port = 8787, tunnel: name = '' } = {}) {
  if (relayInfo()) throw new Error('a relay is already running on this computer')
  const log = (ev, data) => console.log(`${new Date().toLocaleTimeString()}  ${ev}  ${JSON.stringify(data)}`)
  const relay = await startRelay({ port, publicUrl: url, ready: false, log })
  let tunnel
  let stopping = false
  const stop = async (why, code = 0) => {
    if (stopping) return
    stopping = true
    console.log(`\nStopping: ${why}`)
    tunnel?.kill()
    await relay.close()
    process.exit(code)
  }
  for (const s of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(s, () => stop(s))
  const ready = (u) => {
    relay.setUrl(u)
    console.log(`\nREADY. First time, or if the URL changed, send this to Muse:\n\n${setup(u)}\n\nKey: run ${COMMAND} key to copy it, or open ${path.join(home(), 'muse.key')}\n`)
    console.log('To process the queue, tell Muse:\n\n' + PHRASE + '\n')
  }
  if (url && !name) return ready(url)
  const local = `http://127.0.0.1:${relay.port}`
  const args = name ? ['tunnel', '--no-autoupdate', 'run', '--url', local, name] : ['tunnel', '--no-autoupdate', '--url', local]
  const exe = find('cloudflared')
  if (!exe) return stop('cloudflared is not installed (or use --url with your own HTTPS tunnel)', 1)
  tunnel = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
  tunnel.on('error', (e) => stop(e.message, 1))
  tunnel.on('exit', () => stop(`the tunnel closed\n${tail()}`, 1))
  let seen = ''
  let shown = false
  const tail = () => seen.trim().split('\n').slice(-3).join('\n')
  setTimeout(() => { if (!shown) console.log(`The tunnel is not connected yet. Last lines from cloudflared:\n${tail()}`) }, 20_000).unref()
  setTimeout(() => { if (!shown) stop(`the tunnel did not connect in 2 minutes\n${tail()}`, 1) }, 120_000).unref()
  tunnel.stderr.on('data', (b) => {
    if (shown) return
    seen = (seen + b).slice(-20_000)
    const m = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/.exec(seen)
    if (!/Registered tunnel connection/.test(seen) || (!name && !m)) return
    shown = true
    if (name) return ready(url)
    console.log('Tunnel connected. Waiting for its address to become public (from seconds to several minutes)...')
    published(new URL(m[0]).host, () => stopping).then((ok) => {
      if (stopping) return
      if (ok) ready(m[0])
      else stop('Cloudflare did not publish the quick tunnel address in 10 minutes. Try again, or use --url with your own HTTPS tunnel', 1)
    }, (e) => { console.log(`Could not check the address (${e.code || e.message}). If Muse cannot connect, wait a few minutes.`); ready(m[0]) })
  })
}
