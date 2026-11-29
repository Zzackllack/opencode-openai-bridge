import { homedir } from 'node:os';
import { join } from 'node:path';

/** Comma-separated glob list; empty entries are ignored. */
function globList(value) {
  return (value ?? '')
    .split(',')
    .map((pattern) => pattern.trim())
    .filter(Boolean);
}

/**
 * Everything the bridge needs is either a constant copied from a real OpenCode
 * request or an env override. The project hash identifies a workspace to the
 * gateway; reusing one is enough, it does not have to match anything local.
 */
export const config = {
  host: process.env.HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 8787),
  bridgeApiKey: process.env.BRIDGE_API_KEY?.trim(),
  goApiKey: process.env.OPENCODE_GO_API_KEY?.trim(),
  copilotGithubToken: process.env.COPILOT_GITHUB_TOKEN?.trim(),
  copilotRuntimeDir:
    process.env.COPILOT_RUNTIME_DIR ?? join(homedir(), '.local/share/opencode/copilot-runtime'),
  goBaseUrl: process.env.OPENCODE_GO_BASE_URL ?? 'https://opencode.ai/inference/go/openai/v1',
  goModelsUrl: process.env.OPENCODE_GO_MODELS_URL ?? 'https://opencode.ai/inference/go/v1/models',

  upstream: process.env.OPENCODE_UPSTREAM ?? 'https://opencode.ai/inference/openai/v1',
  modelsUrl: process.env.OPENCODE_MODELS_URL ?? 'https://opencode.ai/inference/v1/models',
  // Decision models (System One) live on a different path and protocol.
  systemoneUpstream:
    process.env.OPENCODE_SYSTEMONE_UPSTREAM ?? 'https://opencode.ai/inference/systemone/v1/systemone',

  // Models that exist upstream but cannot answer chat completions. Hidden from
  // /v1/models so an OpenAI client (or a gateway importing this list) does not
  // register something that fails on every request.
  modelsExclude: globList(process.env.OPENCODE_MODELS_EXCLUDE ?? 'jev-*'),

  // Policy lists. Unlike `modelsExclude`, these also reject requests: hiding a
  // model from /v1/models only stops clients that build their picker from the
  // catalog, not ones with a model id hardcoded in a config file.
  // An empty allowlist means "everything"; the blocklist always wins.
  modelsAllow: globList(process.env.OPENCODE_MODELS_ALLOW),
  modelsBlock: globList(process.env.OPENCODE_MODELS_BLOCK),

  project: process.env.OPENCODE_PROJECT ?? '431d3db3572a199697edebe732be838d8d15aed5',
  userAgent: process.env.OPENCODE_UA ?? 'opencode/latest/2.0.29/cli',

  // `opencode run` is only used to mint a session id; the model itself is irrelevant.
  mintModel: process.env.OPENCODE_MINT_MODEL ?? 'opencode/big-pickle',
  mintTimeoutMs: Number(process.env.OPENCODE_MINT_TIMEOUT_MS ?? 120_000),

  // A session survives far longer than this in practice, but re-minting is cheap
  // and keeps the bridge working if the gateway starts rejecting old ids.
  sessionTtlMs: Number(process.env.OPENCODE_SESSION_TTL_MS ?? 30 * 60 * 1000),

  // Escape hatch for containers without the CLI: paste a session id you captured
  // from a real `opencode` request (`x-opencode-session` header).
  staticSession: process.env.OPENCODE_SESSION ?? null,

  dbPath: process.env.OPENCODE_DB ?? join(homedir(), '.local/share/opencode/opencode.db'),
};
