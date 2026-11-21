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

export function callGoChat(payload, sessionId, signal) {
  const baseUrl = config.goBaseUrl.replace(/\/+$/, '');
  return goRequest('go.chat', `${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-opencode-session': /^[\w.-]{1,128}$/.test(sessionId ?? '') ? sessionId : randomUUID(),
    },
    body: JSON.stringify({ ...payload, model: payload.model.slice(GO_MODEL_PREFIX.length) }),
    signal,
  });
}
