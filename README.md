# muse-studio-mcp

[Português](README.pt-BR.md)

An MCP server that lets Claude Code order **images, videos and web research from your own Meta Muse app**. You ask Claude, Muse generates, and the files land in your project folder.

It works with the free Muse plan: no paid API, no browser automation, no cookies, and it never asks for your Meta login. Muse connects to it as a custom connector.

<img src="assets/demo.gif" alt="Vertical clip of a teal robot barista pouring coffee" width="200">

*First clip ordered through it: vertical, 10 seconds, with sound. It arrived 41 seconds after Muse took the job.*

> **Status: early (0.1).** One real run so far, on the free plan, on Dec 22, 2026: one image (1152x2048, 20 s) and one video (720x1280, 41 s). Everything else is covered by automated tests against a simulated Muse. Expect rough edges and please open an issue.

## How it works

```mermaid
flowchart LR
  C[Claude Code] -- "muse_video(...)" --> S[MCP server<br/>stdio]
  S -- writes a job --> Q[(Queue on disk<br/>~/.muse-studio/jobs)]
  R[Relay<br/>127.0.0.1:8787] -- reads and updates --> Q
  M[Muse app] -- "next_job / upload / complete_job<br/>HTTPS tunnel + key" --> R
  S -- copies the files --> P[your project<br/>muse-output/]
```

1. Claude queues a job. Nothing is spent yet.
2. You tell Muse to process the queue. Muse takes one job at a time, generates it and uploads the original file.
3. Claude collects the files into `muse-output/` and sees a preview of the images.

**You still have to send Muse one message per batch.** Muse does not listen for new jobs by itself, and this project does not click for you. One message is enough for the whole queue.

More detail in [docs/how-it-works.md](docs/how-it-works.md).

## Requirements

- [Node.js](https://nodejs.org) 20 or newer
- [Claude Code](https://claude.com/claude-code)
- A [Muse](https://muse.ai) account that can add custom connectors (the free plan could, on Dec 22, 2026)
- [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/), or any other HTTPS tunnel to your computer

## Set up

**1. Install**

```sh
git clone https://github.com/gabrielferlqz/muse-studio-mcp.git
cd muse-studio-mcp
npm install
```

**2. Register it in Claude Code** (use the full path)

```sh
claude mcp add muse-studio --scope user -- node /full/path/to/muse-studio-mcp/bin/muse-studio.mjs
```

**3. Start the relay** and leave the window open

```sh
node bin/muse-studio.mjs up
```

This opens a temporary Cloudflare tunnel. It is fine for a first try, but Cloudflare may take minutes to publish the address, or never do it, and the address changes at every start. For daily use, set up a [fixed address](#fixed-address).

**4. Connect Muse**

Send Muse the text that `up` prints. When it asks for the key, run this in another window and paste the key in Muse's **secure prompt, never in the chat**:

```sh
node bin/muse-studio.mjs key
```

Muse should answer with three tools: `next_job`, `complete_job` and `fail_job`.

## Use

Ask Claude, for example:

> Order from Muse a vertical image of a robot barista in a Brazilian café. If it looks good, use it as the reference for two 10-second shots.

Then tell Muse:

> Process the Muse Studio queue: call next_job, do the job, finish it with complete_job, and repeat until it says QUEUE EMPTY.

Then ask Claude to collect the result.

### Tools Claude gets

| Tool | What it does | Main options |
|---|---|---|
| `muse_image` | queues an image job, new or edited | `prompt`, `ratio`, `count` (1 to 4), `references` |
| `muse_video` | queues one clip with sound | `prompt`, `ratio` (default 9:16), `duration` (4 to 30 s, default 10), `references` |
| `muse_research` | queues a question for Muse to research on the web | `prompt`, `references` |
| `muse_job` | checks a job, waits for it, collects its files | `id`, `wait_seconds` (up to 300) |
| `muse_jobs` | shows if the relay is on and lists recent jobs | `limit` |
| `muse_cancel` | cancels a job that is not finished | `id` |

Ratios: 16:9, 9:16, 4:3, 3:4, 1:1, 21:9, 4:5. References: up to 10 image, video or audio files, 50 MB each.

### Tips from the first run

- The length is a request, not a guarantee: a 6-second order came back with 10 seconds.
- "No text" was not respected in the background. Add titles and captions afterwards, in an editor.
- To keep the same character across shots, approve one image first and send it as a reference in every shot.

## Fixed address

With a domain on Cloudflare, create a named tunnel once:

```sh
cloudflared tunnel login
cloudflared tunnel create muse-studio
cloudflared tunnel route dns muse-studio muse.example.com
```

Then start the relay with it. The address stays the same, so the connector in Muse keeps working:

```sh
node bin/muse-studio.mjs up --url https://muse.example.com --tunnel muse-studio
```

With another tunnel provider, point it to `http://127.0.0.1:8787` and use only `--url`.

## Commands

| Command | What it does |
|---|---|
| `node bin/muse-studio.mjs` | MCP server over stdio; Claude Code starts it for you |
| `... up [--url URL] [--tunnel NAME] [--port 8787]` | starts the relay and the tunnel |
| `... key` | copies the connector key to the clipboard (Linux needs `wl-copy` or `xclip`) |
| `... clean [--days 30]` | deletes finished jobs older than that from the queue folder; files in your projects stay |

## Privacy and security

- Prompts and reference files go to Muse. Nothing else in your project is sent.
- The relay listens only on `127.0.0.1` and is reached through your tunnel. Muse needs a random 256-bit key, kept in `~/.muse-studio/muse.key`. Each job has its own upload address.
- Uploads are checked by content: only image, video and audio files, up to 100 MB each.
- Text that comes from Muse is handed to Claude marked as untrusted data.
- Prompts that look like they contain a secret (API keys, tokens, private keys) are refused.

Optional limits in `~/.muse-studio/config.json`:

```json
{ "denyDirs": ["C:/work"], "blocklist": ["client name"], "inputDirs": ["D:/assets"] }
```

| Setting | Effect |
|---|---|
| `denyDirs` | the tools refuse to run in these folders |
| `blocklist` | prompts with these terms are refused |
| `inputDirs` | extra folders allowed for reference files, besides the current project |

This is a safety net, not a guarantee. Read what you send. If the key leaks, stop the relay, delete `~/.muse-studio/muse.key`, start again and update the connector.

Environment variables: `MUSE_STUDIO_HOME` (queue and keys folder) and `MUSE_STUDIO_OUTPUT_DIR` (default `muse-output`).

## Troubleshooting

| Problem | Cause and fix |
|---|---|
| Muse reports **403** | It comes from Cloudflare, not from the relay: requests with the user agent `Python-urllib` are blocked even with the right key. Tell Muse to send `User-Agent: muse-studio/1.0`. |
| Muse reports **401** | Missing or wrong key. Copy it again with `key` and update the connector. |
| Claude says the relay is **OFF** | Start it with `up` and keep the window open. |
| The job stays **queued** | Muse was not told to process the queue. Send the message above. |
| The quick tunnel address never appears | Cloudflare did not publish it. Try again, or use a fixed address. |

## Limits

- Every generation spends your Muse quota. We found no published figure for the free allowance.
- One Muse account and one relay per computer. The queue is shared by all your projects: Claude can list the jobs of one from another.
- The type of each file is checked, not whether it plays. Look at the result before using it.
- Muse can change how custom connectors work at any time.
- You are responsible for following Meta's terms and for what you publish.

## Development

```sh
npm test
```

The tests use a simulated Muse and spend no quota. Issues and pull requests are welcome, above all reports of real runs on other plans and systems.

## License

[MIT](LICENSE). Unofficial project, not affiliated with Meta or Anthropic. Muse is a product of Meta; Claude is a product of Anthropic.
