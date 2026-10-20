# OpenCode → OpenAI bridge

A small HTTP proxy that exposes OpenCode's free models through an OpenAI-compatible
API (`/v1/chat/completions`, `/v1/models`), including **real tool calling**.

It is not an agent wrapper. OpenCode is used for exactly one thing: producing a
session id. Everything else is a plain reverse proxy.

## Why this shape

The gateway at `https://opencode.ai/inference/openai/v1` is a normal OpenAI
endpoint behind an entry check. Measured behaviour (OpenCode 2.0.29, 2026-10-20):

| Request | Result |
| --- | --- |
| free model, no auth, no tools | `403 FreeTierError` |
| free model, service-account key (`oc_sk_…`) | `403 FreeTierError` |
| free model, key + `x-opencode-org-id` + `opencode` UA | `403 FreeTierError` |
| paid model, same key, empty workspace | `402 Insufficient account funds` |
| free model, `stream:true` + a tool named `read` + CLI session id | `200` |
| same, but `stream:false` | `403` |
| same, but random `ses_…` id | `403` |
| same, but tools without `read` | `403` |

So the gate wants:

1. `stream: true` (always, even when the client asked for a single response)
2. no `Authorization` header
3. a session id minted by the real CLI
4. a function named `read` in `tools` — schema and description are irrelevant

The last point is a name check. `execute`, `write`, `edit`, `glob`, `grep`,
`shell`, `webfetch`, `websearch` alone all return 403; `read` alone returns 200.

Once the gate opens, the upstream behaves normally: streamed `tool_calls` deltas
with ids and arguments, `finish_reason: "tool_calls"`, `role: "tool"` round trips,
parallel tool calls, and real usage accounting (including cached and reasoning
tokens).

## What the bridge does

- injects a decoy `read` tool when the caller has no tool of that name
- forces streaming upstream and reassembles a normal completion when the client
  did not ask for a stream
- suppresses decoy tool calls in both modes, and replaces an otherwise empty
  answer with an explanation
- mints session ids by starting the CLI only until it writes a session row, then
  killing it (about half a second, no tokens spent on an answer)
- re-mints once when the gateway answers 403

## Run

```sh
opencode --version        # the CLI must be installed and usable without login
node src/server.mjs       # needs Node >= 22.5 for node:sqlite
```

```sh
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"big-pickle","messages":[{"role":"user","content":"hi"}]}'
```

Any OpenAI client works:

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="unused")
```

## Docker

```sh
docker compose up -d --build
curl http://127.0.0.1:8787/health
```

Publish a different host port with `BRIDGE_PORT=9000 docker compose up -d`.

The image installs the OpenCode CLI as the container user (`node`, uid 1000) and
pins it through the `OPENCODE_VERSION` build arg. That version is not cosmetic:
the free-tier gate depends on the client shape of the CLI build, so bump it only
after re-testing. A named volume keeps `~/.local/share/opencode` — the session
database — across restarts, which avoids re-minting at boot.

Without compose:

```sh
docker build -t opencode-openai-bridge .
docker run -d --name opencode-bridge -p 8787:8787 \
  -v opencode-data:/home/node/.local/share/opencode \
  opencode-openai-bridge
```

The bridge still needs outbound network access at runtime: the CLI fetches the
model catalog when it mints a session.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | listen address |
| `PORT` | `8787` | listen port |
| `OPENCODE_PROJECT` | copied hash | `x-opencode-project` header |
| `OPENCODE_UA` | `opencode/latest/2.0.29/cli` | user agent |
| `OPENCODE_MINT_MODEL` | `opencode/big-pickle` | model used to mint a session |
| `OPENCODE_SESSION` | – | use a fixed session id instead of minting |
| `OPENCODE_SESSION_TTL_MS` | `1800000` | re-mint after this age |
| `OPENCODE_DB` | `~/.local/share/opencode/opencode.db` | where the CLI stores sessions |
| `DEBUG` | – | set to `1` for request logs |

`OPENCODE_SESSION` is the escape hatch for containers without the CLI: capture
`x-opencode-session` from a real request once and pin it.

## Limitations

- Non-streaming is emulated, so the first token still arrives at SSE speed and
  the client waits for the whole answer.
- The `read` name check is an implementation detail of the gateway. If it changes,
  `injectGateTool` is the only place to touch.
- Session ids are not signed (mangling the last character still passes) but they
  are not guessable either. They may expire; the bridge re-mints on 403.
- Free models are "limited time" and rotate.
- This is reverse-engineering, not a supported integration. It broke once
  already (September 2026) and can break again without notice.
