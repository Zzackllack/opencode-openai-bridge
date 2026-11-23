import { randomUUID } from 'node:crypto';
import { fetchUpstream } from './logging.mjs';
import { config } from './config.mjs';

export const GO_MODEL_PREFIX = 'go-';

async function goRequest(operation, url, { headers, ...options } = {}) {
  return fetchUpstream(operation, url, {
    ...options,
    redirect: 'error',
    headers: {
      ...headers,
      authorization: `Bearer ${config.goApiKey}`,
      'user-agent': 'opencode-openai-bridge/0.1.0',
    },
  });
}

export async function listGoModels() {
  const response = await goRequest('go.models', config.goModelsUrl, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`OpenCode Go model catalog returned HTTP ${response.status}`);

  const { data } = await response.json();
  return data.map((model) => ({ ...model, id: GO_MODEL_PREFIX + model.id }));
}

/**
 * Go requires a stable conversation id. Clients such as Codex send their own
 * native session header, so accept those before falling back to a random id.
 */
function sessionIdFrom(headers) {
  const candidates = [
    headers?.['x-opencode-session'],
    headers?.session_id,
    headers?.conversation_id,
    headers?.['x-session-id'],
  ];
  return candidates.find((value) => /^[\w.-]{1,128}$/.test(value ?? '')) ?? randomUUID();
}

function callGo(operation, path, payload, incomingHeaders, signal) {
  const baseUrl = config.goBaseUrl.replace(/\/+$/, '');
  return goRequest(operation, `${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-opencode-session': sessionIdFrom(incomingHeaders),
    },
    body: JSON.stringify({ ...payload, model: payload.model.slice(GO_MODEL_PREFIX.length) }),
    signal,
  });
}

export function callGoChat(payload, incomingHeaders, signal) {
  return callGo('go.chat', '/chat/completions', payload, incomingHeaders, signal);
}

export function callGoResponses(payload, incomingHeaders, signal) {
  return callGo('go.responses', '/responses', payload, incomingHeaders, signal);
}
