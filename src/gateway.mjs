import { config, log } from './config.mjs';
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

export async function callChat(payload, { retry = true } = {}) {
  const session = await getSession();
  const body = JSON.stringify({ ...payload, stream: true, stream_options: { include_usage: true } });

  const res = await fetch(`${config.upstream}/chat/completions`, {
    method: 'POST',
    headers: headersFor(session),
    body,
  });

  if (res.status === 403 && retry) {
    const text = await res.clone().text();
    if (text.includes('FreeTierError')) {
      log('gate rejected the session, minting a new one');
      await getSession({ force: true });
      return callChat(payload, { retry: false });
    }
  }

  return res;
}

/**
 * Jev is a decision model, not a chat model: it answers typed questions about a
 * state instead of generating text, on its own endpoint. No auth, no session,
 * and no client-shape gate — send the System One body and pass the answer back.
 */
export async function callSystemOne(payload) {
  return fetch(config.systemoneUpstream, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(60_000),
  });
}

export async function listModels() {
  const res = await fetch(config.modelsUrl, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    return { status: res.status, body: await res.text() };
  }
  return { status: 200, body: await res.json() };
}
