import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config, log } from './config.mjs';
import { callChat, callSystemOne, listModels } from './gateway.mjs';
import { callGoChat, GO_MODEL_PREFIX, listGoModels } from './opencode-go.mjs';
import { aggregate, createFilter, readEvents } from './sse.mjs';
import { injectGateTool } from './tools.mjs';
import { filterModelList, isDecisionModel } from './models.mjs';

if (!config.bridgeApiKey) {
  console.error('BRIDGE_API_KEY is required.');
  process.exit(1);
}

const apiKeyDigest = createHash('sha256').update(config.bridgeApiKey).digest();

const server = createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      return sendJson(res, 200, { ok: true, upstream: config.upstream });
    }

    const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!token || !timingSafeEqual(apiKeyDigest, createHash('sha256').update(token).digest())) {
      res.setHeader('www-authenticate', 'Bearer');
      return sendJson(res, 401, {
        error: { type: 'authentication_error', message: 'A valid bridge API key is required.' },
      });
    }

    if (req.method === 'GET' && req.url === '/v1/models') {
      return await handleModels(res);
    }

    if (req.method === 'POST' && req.url === '/v1/systemone') {
      return await handleSystemOne(req, res);
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      return await handleChat(req, res);
    }

    sendJson(res, 404, { error: { message: `no route for ${req.method} ${req.url}` } });
  } catch (err) {
    if (res.destroyed) return;
    log('request failed:', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: { type: 'bridge_error', message: err.message } });
    } else {
      res.end();
    }
  }
});

async function handleModels(res) {
  const [standard, go] = await Promise.all([
    listModels().catch((error) => {
      log('model catalog unavailable:', error.message);
      return { status: 502, body: 'OpenCode model catalog is unavailable.' };
    }),
    config.goApiKey ? listGoModels().catch((error) => {
      log('Go model catalog unavailable:', error.message);
      return null;
    }) : null,
  ]);

  if (standard.status !== 200 && !go) {
    return sendJson(res, standard.status, { error: { message: standard.body } });
  }

  const catalog = standard.status === 200
    ? filterModelList(standard.body)
    : { object: 'list', data: [] };
  if (go) catalog.data = [...(catalog.data ?? []), ...go];
  return sendJson(res, 200, catalog);
}

async function handleChat(req, res) {
  const body = JSON.parse(await readBody(req));
  const wantsStream = body.stream === true;

  if (typeof body.model === 'string' && body.model.startsWith(GO_MODEL_PREFIX)) {
    return await handleGoChat(req, res, body);
  }

  if (isDecisionModel(body.model)) {
    return sendJson(res, 400, {
      error: {
        type: 'unsupported_model',
        message: `${body.model} is a decision model. POST {state, questions} to /v1/systemone instead.`,
      },
    });
  }

  const { tools, injectedName } = injectGateTool(body);
  log('chat', body.model, wantsStream ? 'stream' : 'buffered', `${tools.length} tools`);

  const upstream = await callChat({ ...body, tools });

  if (!upstream.ok) {
    const text = await upstream.text();
    log('upstream rejected:', upstream.status, text.slice(0, 120));
    return sendJson(res, upstream.status, safeJson(text));
  }

  if (wantsStream) {
    await pipeStream(upstream, res, injectedName);
  } else {
    await sendBuffered(upstream, res, injectedName);
  }
}

async function handleGoChat(req, res, body) {
  if (!config.goApiKey) {
    return sendJson(res, 503, {
      error: { type: 'provider_unavailable', message: 'Set OPENCODE_GO_API_KEY to use Go models.' },
    });
  }

  const abort = new AbortController();
  res.once('close', () => abort.abort());
  const upstream = await callGoChat(body, req.headers['x-opencode-session'], abort.signal);
  const headers = { 'content-type': upstream.headers.get('content-type') ?? 'application/json' };
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter) headers['retry-after'] = retryAfter;
  res.writeHead(upstream.status, headers);

  if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
  else res.end();
}

async function pipeStream(upstream, res, injectedName) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });

  const filter = createFilter(injectedName);

  for await (const item of readEvents(upstream.body)) {
    if (item.done) break;
    res.write(`data: ${JSON.stringify(filter.rewrite(item.event))}\n\n`);
  }

  // If the only thing the model produced was a call to the decoy tool, say so
  // instead of ending the stream with an empty assistant message.
  const extra = filter.finalize();
  if (extra) res.write(`data: ${JSON.stringify(extra.event)}\n\n`);

  res.write('data: [DONE]\n\n');
  res.end();
}

async function sendBuffered(upstream, res, injectedName) {
  const events = [];
  for await (const item of readEvents(upstream.body)) {
    if (item.done) break;
    events.push(item);
  }

  sendJson(res, 200, aggregate(events, { injectedName }));
}

/**
 * System One is its own protocol: the caller sends `{ model, state, questions }`
 * and gets typed answers back. There is nothing to rewrite, so the response is
 * passed through with its status and content type intact.
 */
async function handleSystemOne(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, {
      error: { type: 'invalid_request_error', message: 'body must be valid JSON' },
    });
  }

  const upstream = await callSystemOne(body);
  const text = await upstream.text();
  res.writeHead(upstream.status, {
    'content-type': upstream.headers.get('content-type') ?? 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return { error: { message: text } };
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

server.listen(config.port, config.host, () => {
  console.log(`bridge listening on http://${config.host}:${server.address().port}`);
  console.log(`upstream ${config.upstream}`);
  if (config.staticSession) console.log('using static session from OPENCODE_SESSION');
});
