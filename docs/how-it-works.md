# How it works

Two processes share one folder, `~/.muse-studio`.

| Process | Started by | Talks to |
|---|---|---|
| MCP server (`src/server.mjs`) | Claude Code, over stdio | the queue on disk |
| Relay (`src/relay.mjs`) | you, with `up` | the queue on disk, and Muse through the tunnel |

They never talk to each other directly, so the queue survives a restart of either one.

## Life of a job

| Status | Meaning |
|---|---|
| `queued` | written by Claude, waiting for Muse |
| `working` | handed to Muse |
| `done` | Muse finished it |
| `failed` | Muse gave up, or took it 3 times without finishing |
| `canceled` | canceled from Claude |
| `damaged` | its record cannot be read; it is never queued again by guessing, because it may already have spent quota |

Quota is limited, so the design avoids generating twice:

- A job in progress is offered again only after 20 minutes without news or after the relay restarts, and comes with a warning to wait for a generation still running and to reuse a result that already exists. Muse decides, so a repeated generation is unlikely but possible.
- If Muse loses the instructions, `next_job(resume="ID")` returns them without counting as a new order.
- A result that arrives after the time ran out is still accepted.
- The same file uploaded twice counts once.
- A job with fewer files than ordered is not completed unless Muse says so with `partial=true`.

## Queue folder

```
~/.muse-studio/
  config.json     optional limits, written by you
  muse.key        connector key
  upload.key      signs the upload addresses
  relay.json      heartbeat of the running relay
  relay.lock      allows one relay per queue
  jobs/<id>/
    job.json      the order, written once by the MCP server
    state.json    progress, written only by the relay
    cancel        exists if the job was canceled
    in/           copies of the reference files
    out/          files received from Muse
```

Each file has one writer, and JSON files are replaced whole, so no lock is needed.

## Relay routes

| Route | Protection | Use |
|---|---|---|
| `POST /mcp` | `Authorization: Bearer <key>` | the tools `next_job`, `complete_job`, `fail_job` |
| `PUT /u/<job>/<token>/file` | token of that job, while it accepts files | raw upload with `curl -T` |
| `GET /i/<job>/<token>/<n>` | token of that job, while in progress | reference files |

Upload addresses exist because an MCP message is a poor way to carry a 20 MB video. The token is an HMAC of the job id and of the direction, so an upload address does not open the reference files.
