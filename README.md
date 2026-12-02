# OpenCode → OpenAI bridge

A small HTTP proxy for OpenCode inference and OpenCode Go. It provides an
OpenAI-compatible API (`/v1/chat/completions`, `/v1/responses`, `/v1/models`),
including **real tool calling**. It also forwards the free decision model
(`jev-1.13-free`) on `/v1/systemone`, which is a different protocol and
deliberately not part of the chat catalog.

## Runtime logs

The bridge writes newline-delimited JSON to stdout. After redeploying in Coolify,
copy the `x-request-id` response header from a failing call and search the
container logs for that value. The `access` event records the route, HTTP status,
elapsed milliseconds, and whether the response finished. Upstream timings measure
time to response headers. Trace also shows session mint lock acquisition, waits,
and release. Set `LOG_LEVEL=info` for quieter access and operational logs.

## Analytics

The bridge records one row per inference request (`/v1/chat/completions`,
`/v1/responses`, `/v1/systemone`) in a local SQLite database. It does not store
prompts or answers: only the route, provider, model, HTTP status, success flag,
token counts, total latency, and time to first token.

```sh
curl 'http://127.0.0.1:8787/v1/analytics/summary?window=24h' \
  -H "Authorization: Bearer $BRIDGE_API_KEY"
```

```json
{
  "generatedAt": "2026-12-01T09:00:00.000Z",
  "from": "2026-11-30T09:00:00.000Z",
  "to": "2026-12-01T09:00:00.000Z",
  "windowSeconds": 86400,
  "totals": {
    "requests": 42,
    "successes": 41,
    "failures": 1,
    "successRate": 0.9762,
    "inputTokens": 12800,
    "outputTokens": 5300,
    "requestsWithUsage": 41,
    "avgLatencyMs": 845.2,
    "p95LatencyMs": 2210,
    "avgTtftMs": 312.4,
    "requestsWithTtft": 38
  },
  "byModel": [{ "model": "big-pickle", "requests": 30, "successRate": 1, "avgLatencyMs": 801.4 }],
  "byProvider": [{ "provider": "opencode", "requests": 30, "successRate": 1, "avgLatencyMs": 801.4 }]
}
```

Each `byModel`/`byProvider` entry carries the same KPI keys as `totals`, plus
the group id.

- `window` accepts `15m`, `24h`, `7d`, or `4w` (default `24h`, maximum span
  10 years). Use `from`/`to` instead for an absolute range; both take ISO 8601
  timestamps or epoch milliseconds.
- `successRate` is a fraction. A request succeeds when the response finished
  with a 2xx/3xx status; aborted streams and upstream errors are failures.
- Token totals only include requests where the upstream reported usage.
  `requestsWithUsage` shows that coverage. A streamed Go or Copilot response
  that omits `usage` still counts as a request but contributes no tokens.
- `avgTtftMs` only includes requests where the bridge saw a streamed output
  token. Non-streamed System One and proxied JSON responses have no TTFT sample.
- The database defaults to
  `~/.local/share/opencode-openai-bridge/analytics.db`; the compose file keeps
  it in the `bridge-data` volume. Rows older than `ANALYTICS_RETENTION_DAYS`
  (default 30) are pruned. Set `ANALYTICS_ENABLED=false` to disable recording.

## API keys and OpenCode Go

- Set `BRIDGE_API_KEY` to a random secret, for example one generated with
  `openssl rand -hex 32`. Clients send that key as an OpenAI bearer token.
  `/health` stays open for container probes.
- Set `OPENCODE_GO_API_KEY` on the bridge to an API key from your Go-enabled
  OpenCode Console workspace. Keep it separate from the client key.
- Models discovered from Go appear as `go-<model-id>`, for example
  `go-kimi-k3`. They use the authenticated Go endpoint. Clients can send
  `x-opencode-session` to share a session across calls in one conversation.
  The bridge uses a fresh ID for requests without a session header.

For Mira, put the bridge key in `MIRA_LLM_API_KEY` and select a `go-` model
for indexing and review. If you used an existing client with a placeholder
key such as `unused`, replace it with the bridge key. Go limits and any
pay-as-you-go Extra Usage are managed in the OpenCode Console.

[OpenCode Go](https://opencode.ai/docs/console/go/) ·
[OpenCode client endpoints](https://opencode.ai/docs/console/harnesses#base-urls)

## GitHub Copilot Auto

The optional `copilot-auto` model uses GitHub Copilot's Auto router. GitHub
supports Auto on the Student plan, including in Copilot CLI. This bridge uses
the third-party `Ashesh3/copilot-api` gateway for GitHub sign-in and protocol
translation. Each request asks GitHub to pick an eligible model, then sends the
OpenAI request through the gateway with the model and session token GitHub
returned. GitHub applies the account's Copilot usage limits.
[GitHub Copilot plans](https://docs.github.com/en/copilot/get-started/plans) ·
[Gateway compatibility](https://github.com/Ashesh3/copilot-api/blob/9da44c23affc05c6441efc2f99892d18674280c4/docs/copilot-api-compatibility.md)

1. Set `BRIDGE_API_KEY` in `.env`. Build and start the optional gateway.

   ```sh
   docker compose --profile copilot build copilot-api
   docker compose --profile copilot run --rm --no-deps copilot-api admin --setup-code
   docker compose --profile copilot up -d copilot-api
   ```

2. Open `http://127.0.0.1:4141/dashboard`, enter the setup code, and add your
   GitHub Education account. Use a single account so that Auto selection and
   inference use the same Copilot entitlement. The gateway keeps the sign-in
   in the `copilot-data` volume. Set `COPILOT_GATEWAY_PORT` if you need a
   different localhost port for the dashboard. [Gateway setup](https://github.com/Ashesh3/copilot-api/blob/9da44c23affc05c6441efc2f99892d18674280c4/README.md#docker)
3. Set `COPILOT_GATEWAY_URL=http://copilot-api:4141` and
   `COPILOT_GATEWAY_API_KEY` to the gateway key from setup in `.env`. Restart the
   bridge with `docker compose --profile copilot up -d --build bridge`. For a
   gateway already running elsewhere, use its root URL without `/v1` and its key.

Call `copilot-auto` using the bridge's `/v1` base URL and `BRIDGE_API_KEY`.

```sh
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $BRIDGE_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"copilot-auto","messages":[{"role":"user","content":"Say hello"}]}'
```

`copilot-auto` is also available on `/v1/responses`. Both endpoints pass through
streaming and non-streaming replies, including tool calls. Send the full
conversation on each turn. Copilot Auto can pick a different model on the next
request, so the bridge rejects `previous_response_id`, `conversation`, and
background mode for this model. Catalog and request policies match `copilot-auto`
itself. Add that ID if you use a model allowlist.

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
- serves both OpenAI protocols from the same gate logic: Chat Completions
  (`/v1/chat/completions`) and Responses (`/v1/responses`)

## Responses API

`/v1/responses` accepts the normal OpenAI Responses request shape (`input`,
`instructions`, flat function tools, `previous_response_id`, …). Streaming
clients get the upstream events unchanged, minus the bridge's decoy tool;
non-streaming clients get the `response.completed` object.

The gateway's free tier only accepts streamed requests, so the bridge always
asks upstream for a stream and reassembles the response for `stream: false`.
Background mode is therefore rejected for free models: the bridge cannot return
a response id before the answer exists.

```sh
curl http://127.0.0.1:8787/v1/responses \
  -H "Authorization: Bearer $BRIDGE_API_KEY" \
  -H 'content-type: application/json' \
  -d '{
    "model": "big-pickle",
    "input": "Summarize this change in one sentence.",
    "stream": true
  }'
```

The Python SDK works with either protocol:

```python
import os
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key=os.environ["BRIDGE_API_KEY"])
answer = client.responses.create(model="big-pickle", input="hi")
print(answer.output_text)
```

For Go models, native session headers sent by Codex and similar clients
(`session_id`, `conversation_id`, `x-session-id`) are mapped to
`x-opencode-session`, so conversations keep their prompt cache.

## Decision models (System One)

`jev-1.13-free` is not an LLM. It evaluates a `state` against typed questions
and returns probabilities on its own endpoint, which needs no auth and has no
client-shape gate:

```sh
curl http://127.0.0.1:8787/v1/systemone \
  -H "Authorization: Bearer $BRIDGE_API_KEY" \
  -H 'content-type: application/json' \
  -d '{
    "model": "jev-1.13-free",
    "state": "My order arrived late and the item is damaged. I want a refund.",
    "questions": {
      "department": {
        "type": "choice",
        "instructions": "Which team should handle this?",
        "criteria": { "returns": "Refunds or damaged items", "shipping": "Delivery delays" }
      },
      "frustration": {
        "type": "score",
        "instructions": "How frustrated is the customer?",
        "criteria": ["Calm", "Frustrated", "Very angry"]
      },
      "is_urgent": { "type": "noul", "instructions": "Does this need urgent attention?" }
    }
  }'
```

The answer keeps the question ids:

```json
{
  "model": "jev-1.13-free",
  "answers": {
    "department": { "type": "choice", "choice": "returns", "confidence": 1 },
    "frustration": { "type": "score", "score": 0.99, "confidence": 0.98 },
    "is_urgent": { "type": "noul", "noul": 0.64 }
  },
  "usage": { "input_tokens": 407, "output_tokens": 73 }
}
```

Decision models are excluded from `/v1/models` by default
(`OPENCODE_MODELS_EXCLUDE=jev-*`). They cannot answer Chat Completions or
Responses requests, and listing them there only makes importers register a model
that fails every call. A chat or Responses request naming one returns a 400 that
points at `/v1/systemone`.

## Model allow/blocklists

`/v1/models` is the picker most clients show, but hiding a model there is not
access control: a client with a model id hardcoded in its config still calls it.
Two glob lists (`*` matches any run of characters) enforce both discovery and
requests:

```sh
# only these models are listed and callable
OPENCODE_MODELS_ALLOW='big-pickle,go-kimi-*'

# everything except Claude, unless the allowlist already excludes it
OPENCODE_MODELS_BLOCK='*claude*'
```

- An empty allowlist means "everything". A non-empty allowlist restricts the
  catalog and rejects every other id with `403 model_not_allowed`.
- The blocklist vetoes after the allowlist, so it wins when both match.
- Patterns match the id the client sends; Go models keep their prefix, so
  `go-claude-sonnet-4` matches `*claude*`.
- A denied request returns
  `{"error":{"type":"model_not_allowed","param":"model"}}` without contacting
  the upstream. `/v1/systemone` is not affected.
- `OPENCODE_MODELS_EXCLUDE` stays catalog-only. It is meant for models that
  cannot serve chat at all (decision models); use `OPENCODE_MODELS_BLOCK` for a
  cost policy that must hold at runtime.

## Run

```sh
pnpm install --frozen-lockfile
node --env-file=.env src/server.mjs  # needs Node >= 22.5 for node:sqlite
```

```sh
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $BRIDGE_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"model":"big-pickle","messages":[{"role":"user","content":"hi"}]}'
```

Any OpenAI client works:

```python
import os
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key=os.environ["BRIDGE_API_KEY"])
```

## Docker

Set `BRIDGE_API_KEY` and optionally `OPENCODE_GO_API_KEY` in `.env` or in
your deployment's runtime environment. Keep the bridge on a private network
or behind HTTPS since the client key is sent in each request.

```sh
docker compose up -d --build
curl http://127.0.0.1:8787/health
```

Publish a different host port with `BRIDGE_PORT=9000 docker compose up -d`.

To keep the port off public interfaces, bind it to one address:

```sh
BRIDGE_BIND_ADDRESS=100.100.0.5 docker compose up -d
```

That is the host-side publish address, not `HOST`. `HOST` is the listen address
inside the container and has to stay `0.0.0.0`; a NetBird address only exists on
the host, so binding to it inside the container fails with `EADDRNOTAVAIL`.

The image installs the OpenCode CLI as the container user (`node`, uid 1000) and
pins it through the `OPENCODE_VERSION` build arg. That version is not cosmetic:
the free-tier gate depends on the client shape of the CLI build, so bump it only
after re-testing. One named volume keeps `~/.local/share/opencode` — the session
database — across restarts, which avoids re-minting at boot. A second volume
keeps the analytics SQLite file.

Without compose:

```sh
docker build -t opencode-openai-bridge .
docker run -d --name opencode-bridge -p 8787:8787 \
  -v opencode-data:/home/node/.local/share/opencode \
  -v bridge-data:/home/node/.local/share/opencode-openai-bridge \
  opencode-openai-bridge
```

The bridge still needs outbound network access at runtime: the CLI fetches the
model catalog when it mints a session.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | listen address inside the container |
| `PORT` | `8787` | listen port |
| `BRIDGE_API_KEY` | required | Shared bearer token for clients |
| `OPENCODE_GO_API_KEY` | unset | Key for the Go-enabled workspace |
| `COPILOT_GATEWAY_URL` | unset | Copilot gateway root URL, without `/v1` |
| `COPILOT_GATEWAY_API_KEY` | unset | Bearer key set up in the Copilot gateway |
| `OPENCODE_PROJECT` | copied hash | `x-opencode-project` header |
| `OPENCODE_UA` | `opencode/latest/2.0.29/cli` | user agent |
| `OPENCODE_MINT_MODEL` | `opencode/big-pickle` | model used to mint a session |
| `OPENCODE_SESSION` | – | use a fixed session id instead of minting |
| `OPENCODE_SESSION_TTL_MS` | `1800000` | re-mint after this age |
| `OPENCODE_DB` | `~/.local/share/opencode/opencode.db` | where the CLI stores sessions |
| `OPENCODE_SYSTEMONE_UPSTREAM` | OpenCode System One URL | decision-model endpoint |
| `OPENCODE_MODELS_EXCLUDE` | `jev-*` | glob list hidden from `/v1/models` (catalog only) |
| `OPENCODE_MODELS_ALLOW` | – (all) | glob list of models listed and callable |
| `OPENCODE_MODELS_BLOCK` | – | glob list of models hidden and rejected |
| `LOG_LEVEL` | `trace` | Minimum severity: trace, debug, info, warn, error, fatal, or silent |
| `DEBUG` | – | Legacy setting: `1` selects debug when LOG_LEVEL is unset |
| `ANALYTICS_ENABLED` | `true` | Record per-request KPIs and serve `/v1/analytics/summary` |
| `ANALYTICS_DB` | `~/.local/share/opencode-openai-bridge/analytics.db` | SQLite file for request metrics |
| `ANALYTICS_RETENTION_DAYS` | `30` | Prune KPI rows older than this; `0` keeps them forever |

`OPENCODE_SESSION` is the escape hatch for containers without the CLI: capture
`x-opencode-session` from a real request once and pin it.

`BRIDGE_BIND_ADDRESS` and `BRIDGE_PORT` in `compose.yaml` are Compose variables,
not container settings: they pick the host address and port the container is
published on.

## Limitations

- Non-streaming is emulated, so the first token still arrives at SSE speed and
  the client waits for the whole answer.
- The `read` name check is an implementation detail of the gateway. If it changes,
  `injectGateTool` is the only place to touch.
- Session ids are not signed (mangling the last character still passes) but they
  are not guessable either. They may expire; the bridge re-mints on 403.
- Free models are "limited time" and rotate.
- Decision models are not chat models. An OpenAI-only aggregator (FreeLLMAPI,
  LiteLLM, Open WebUI) can list and route the chat catalog but has no place for
  a System One call, so `/v1/systemone` is for direct callers.
- This is reverse-engineering, not a supported integration. It broke once
  already (September 2026) and can break again without notice.
