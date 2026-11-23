import { fetchUpstream, log } from './logging.mjs';
import { config } from './config.mjs';
import { getSession } from './sessions.mjs';

/**
 * Identity headers copied from a real OpenCode request. No Authorization header:
 * sending one makes the gateway treat the call as API-key traffic and reject the
 * free models outright.
 */
function headersFor(session) {
  return {
    'content-type': 'application/json',
    accept: '*/*',
    'user-agent': config.userAgent,
    'x-opencode-client': 'cli',
    'x-opencode-project': config.project,
    'x-opencode-session': session,
    'x-opencode-session-id': session,
    'x-session-affinity': session,
    'x-session-id': session,
  };
}

async function callSessionGated(operation, path, payload, { retry = true } = {}) {
  const session = await getSession();

  const res = await fetchUpstream(operation, `${config.upstream}${path}`, {
    method: 'POST',
    headers: headersFor(session),
    body: JSON.stringify(payload),
  });

  if (res.status === 403 && retry) {
    const text = await res.clone().text();
    if (text.includes('FreeTierError')) {
      log().warn('refreshing session for upstream retry');
      await getSession({ force: true });
      return callSessionGated(operation, path, payload, { retry: false });
    }
  }

  return res;
}

export function callChat(payload, options) {
  return callSessionGated('chat', '/chat/completions', {
    ...payload,
    stream: true,
    stream_options: { include_usage: true },
  }, options);
}

export function callResponses(payload, options) {
  // No stream_options: the Responses API reports usage on response.completed.
  return callSessionGated('responses', '/responses', { ...payload, stream: true }, options);
}

/**
 * Jev is a decision model, not a chat model: it answers typed questions about a
 * state instead of generating text, on its own endpoint. No auth, no session,
 * and no client-shape gate — send the System One body and pass the answer back.
 */
export async function callSystemOne(payload) {
  return fetchUpstream('systemone', config.systemoneUpstream, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(60_000),
  });
}

export async function listModels() {
  const res = await fetchUpstream('models', config.modelsUrl, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    return { status: res.status, body: await res.text() };
  }
  return { status: 200, body: await res.json() };
}
