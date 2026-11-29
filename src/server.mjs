import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { logger, log, withAccessLog, errorFields } from './logging.mjs';
import { config } from './config.mjs';
import { callChat, callResponses, callSystemOne, listModels } from './gateway.mjs';
import { callGoChat, callGoResponses, GO_MODEL_PREFIX, listGoModels } from './opencode-go.mjs';
import { copilotAgent } from './copilot-agent.mjs';
import { aggregate, createFilter, readEvents } from './sse.mjs';
import { createResponsesFilter, isTerminalResponsesEvent } from './responses.mjs';
import { injectGateTool, injectResponsesGateTool } from './tools.mjs';
import { filterModelList, isDecisionModel, isListedModel, isPermittedModel } from './models.mjs';

if (!config.bridgeApiKey) {
  logger.fatal('BRIDGE_API_KEY is required.');
  process.exit(1);
}

const apiKeyDigest = createHash('sha256').update(config.bridgeApiKey).digest();

const server = createServer(withAccessLog(async (req, res) => {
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

    if (req.method === 'GET' && req.url === '/v1/copilot/models') {
      return await handleCopilotModels(res);
    }

    if (req.method === 'POST' && req.url === '/v1/copilot/agent') {
      return await handleCopilotAgent(req, res);
    }

    if (req.method === 'POST' && req.url === '/v1/systemone') {
      return await handleSystemOne(req, res);
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      return await handleChat(req, res);
    }

    if (req.method === 'POST' && req.url === '/v1/responses') {
      return await handleResponses(req, res);
    }

    sendJson(res, 404, { error: { message: `no route for ${req.method} ${req.url}` } });
  } catch (err) {
    log().error(errorFields(err), 'request handler failed');
    if (res.destroyed) return;
    if (!res.headersSent) {
      sendJson(res, 500, { error: { type: 'bridge_error', message: err.message } });
    } else {
      res.end();
    }
  }
}));

async function handleModels(res) {
  const [standard, go] = await Promise.all([
    listModels().catch((error) => {
      log().warn(errorFields(error), 'model catalog unavailable');
      return { status: 502, body: 'OpenCode model catalog is unavailable.' };
    }),
    config.goApiKey ? listGoModels().catch((error) => {
      log().warn(errorFields(error), 'Go model catalog unavailable');
      return null;
    }) : null,
  ]);

  if (standard.status !== 200 && !go) {
    return sendJson(res, standard.status, { error: { message: standard.body } });
  }

  const catalog = standard.status === 200
    ? filterModelList(standard.body)
    : { object: 'list', data: [] };
  if (go) catalog.data = [...(catalog.data ?? []), ...go.filter((model) => isListedModel(model.id))];
  return sendJson(res, 200, catalog);
}

async function handleCopilotModels(res) {
  if (!config.copilotGithubToken) {
    return sendJson(res, 503, {
      error: { type: 'provider_unavailable', message: 'Set COPILOT_GITHUB_TOKEN to use Copilot.' },
    });
  }

  try {
    return sendJson(res, 200, await copilotAgent.listModels());
  } catch (error) {
    log().error(errorFields(error), 'Copilot model discovery failed');
    return sendJson(res, 502, {
      error: { type: 'provider_error', message: 'Copilot model discovery failed.' },
    });
  }
}

async function handleCopilotAgent(req, res) {
  if (!config.copilotGithubToken) {
    return sendJson(res, 503, {
      error: { type: 'provider_unavailable', message: 'Set COPILOT_GITHUB_TOKEN to use Copilot.' },
    });
  }

  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, {
      error: { type: 'invalid_request_error', message: 'body must be valid JSON' },
    });
  }

  const prompt = body?.prompt;
  const model = body?.model ?? 'auto';
  const wantsStream = body?.stream === true;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 100_000) {
    return sendJson(res, 400, {
      error: {
        type: 'invalid_request_error',
        message: 'prompt must be a non-empty string of at most 100000 characters',
      },
    });
  }
  if (typeof model !== 'string' || !model.trim()
    || (typeof body?.stream !== 'undefined' && typeof body.stream !== 'boolean')) {
    return sendJson(res, 400, {
      error: { type: 'invalid_request_error', message: 'model must be a string and stream a boolean' },
    });
  }

  const id = `copilot-${randomUUID()}`;
  const abort = new AbortController();
  res.once('close', () => {
    if (!res.writableEnded) abort.abort(new Error('client disconnected'));
  });

  if (wantsStream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    writeCopilotEvent(res, 'copilot.agent.started', { id, model });
  }

  try {
    const outputText = await copilotAgent.complete({
      prompt,
      model,
      signal: abort.signal,
      onDelta: wantsStream
        ? (delta) => {
          if (!res.destroyed) writeCopilotEvent(res, 'copilot.agent.delta', { id, delta });
        }
        : undefined,
    });
    const response = { id, object: 'copilot.agent.response', model, output_text: outputText };

    if (wantsStream) {
      if (!res.destroyed) writeCopilotEvent(res, 'copilot.agent.completed', response);
      if (!res.writableEnded) res.end();
    } else {
      sendJson(res, 200, response);
    }
  } catch (error) {
    log().error(errorFields(error), 'Copilot agent request failed');
    if (wantsStream) {
      if (!res.destroyed) {
        writeCopilotEvent(res, 'copilot.agent.error', {
          id,
          error: { type: 'provider_error', message: 'Copilot request failed.' },
        });
      }
      if (!res.writableEnded) res.end();
    } else if (!res.destroyed) {
      sendJson(res, 502, {
        error: { type: 'provider_error', message: 'Copilot request failed.' },
      });
    }
  }
}

function writeCopilotEvent(res, type, data) {
  res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * The catalog filter only stops clients that build their picker from
 * /v1/models. Check every request too, so an allow/blocklist also holds for
 * model ids hardcoded in a client config.
 */
function denyModel(res, model) {
  if (isPermittedModel(model)) return false;
  log().debug({ model }, 'model denied by policy');
  sendJson(res, 403, {
    error: {
      type: 'model_not_allowed',
      param: 'model',
      message: `Model ${typeof model === 'string' ? model : '(missing)'} is not available through this bridge.`,
    },
  });
  return true;
}

async function handleChat(req, res) {
  const body = JSON.parse(await readBody(req));
  const wantsStream = body.stream === true;

  if (denyModel(res, body.model)) return;

  if (typeof body.model === 'string' && body.model.startsWith(GO_MODEL_PREFIX)) {
    log().debug({ provider: 'go', stream: wantsStream }, 'handling chat');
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
  log().debug({
    provider: 'opencode', stream: wantsStream, toolCount: tools.length,
    injectedGateTool: Boolean(injectedName),
  }, 'handling chat');

  const upstream = await callChat({ ...body, tools });

  if (!upstream.ok) {
    const text = await upstream.text();
    copyRetryAfter(upstream, res);
    return sendJson(res, upstream.status, safeJson(text));
  }

  if (wantsStream) {
    await pipeStream(upstream, res, injectedName);
  } else {
    await sendBuffered(upstream, res, injectedName);
  }
}

async function handleResponses(req, res) {
  const body = JSON.parse(await readBody(req));
  const wantsStream = body.stream === true;

  if (denyModel(res, body.model)) return;

  if (typeof body.model === 'string' && body.model.startsWith(GO_MODEL_PREFIX)) {
    log().debug({ provider: 'go', stream: wantsStream }, 'handling responses');
    return await handleGoResponses(req, res, body);
  }

  if (isDecisionModel(body.model)) {
    return sendJson(res, 400, {
      error: {
        type: 'unsupported_model',
        message: `${body.model} is a decision model. POST {state, questions} to /v1/systemone instead.`,
      },
    });
  }

  // Background mode returns before an answer exists. The free-tier gate needs a
  // live stream, so the bridge cannot honestly emulate it.
  if (body.background === true) {
    return sendJson(res, 400, {
      error: {
        type: 'unsupported_parameter',
        message: 'background responses are not supported by the bridge',
      },
    });
  }

  const { tools, injectedName } = injectResponsesGateTool(body);
  log().debug({
    provider: 'opencode', stream: wantsStream, toolCount: tools.length,
    injectedGateTool: Boolean(injectedName),
  }, 'handling responses');

  const upstream = await callResponses({ ...body, tools });

  if (!upstream.ok) {
    const text = await upstream.text();
    copyRetryAfter(upstream, res);
    return sendJson(res, upstream.status, safeJson(text));
  }

  if (wantsStream) {
    await pipeResponsesStream(upstream, res, injectedName);
  } else {
    await sendBufferedResponses(upstream, res, injectedName);
  }
}

async function handleGoChat(req, res, body) {
  return await proxyGo(req, res, body, callGoChat);
}

async function handleGoResponses(req, res, body) {
  return await proxyGo(req, res, body, callGoResponses);
}

async function proxyGo(req, res, body, callUpstream) {
  if (!config.goApiKey) {
    log().warn('Go provider key missing');
    return sendJson(res, 503, {
      error: { type: 'provider_unavailable', message: 'Set OPENCODE_GO_API_KEY to use Go models.' },
    });
  }

  const abort = new AbortController();
  res.once('close', () => abort.abort());
  const upstream = await callUpstream(body, req.headers, abort.signal);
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
  let eventCount = 0;

  for await (const item of readEvents(upstream.body)) {
    if (item.done) break;
    eventCount++;
    res.write(`data: ${JSON.stringify(filter.rewrite(item.event))}\n\n`);
  }

  // If the only thing the model produced was a call to the decoy tool, say so
  // instead of ending the stream with an empty assistant message.
  const extra = filter.finalize();
  if (extra) res.write(`data: ${JSON.stringify(extra.event)}\n\n`);
  log().trace({ eventCount, fallbackMessage: Boolean(extra) }, 'finished streaming chat events');

  res.write('data: [DONE]\n\n');
  res.end();
}

async function sendBuffered(upstream, res, injectedName) {
  const events = [];
  for await (const item of readEvents(upstream.body)) {
    if (item.done) break;
    events.push(item);
  }

  log().trace({ eventCount: events.length }, 'finished buffering chat events');
  sendJson(res, 200, aggregate(events, { injectedName }));
}

async function pipeResponsesStream(upstream, res, injectedName) {
  res.writeHead(upstream.status, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });

  const filter = createResponsesFilter(injectedName);
  let eventCount = 0;
  let finished = false;

  for await (const item of readEvents(upstream.body)) {
    if (item.done) break;
    for (const event of filter.rewrite(item.event)) {
      eventCount++;
      if (isTerminalResponsesEvent(event) || event.type === 'error') finished = true;
      writeResponsesEvent(res, event);
    }
  }

  if (!finished) {
    writeResponsesEvent(res, {
      type: 'error',
      code: 'bridge_error',
      message: 'upstream stream ended without a terminal response event',
      param: null,
    });
  }

  log().trace({ eventCount, terminal: finished }, 'finished streaming responses events');
  res.end();
}

async function sendBufferedResponses(upstream, res, injectedName) {
  const filter = createResponsesFilter(injectedName);
  let response = null;
  let errorEvent = null;

  for await (const item of readEvents(upstream.body)) {
    if (item.done) break;
    for (const event of filter.rewrite(item.event)) {
      if (isTerminalResponsesEvent(event)) response = event.response ?? response;
      else if (event.type === 'error') errorEvent = event;
    }
  }

  log().trace({ hasResponse: Boolean(response), upstreamError: Boolean(errorEvent) },
    'finished buffering responses events');

  if (response) return sendJson(res, 200, response);
  if (errorEvent) {
    return sendJson(res, 502, {
      error: errorEvent.error ?? {
        type: 'bridge_error',
        message: errorEvent.message ?? 'upstream response failed',
      },
    });
  }
  return sendJson(res, 502, {
    error: { type: 'bridge_error', message: 'upstream stream ended without a response' },
  });
}

function writeResponsesEvent(res, event) {
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function copyRetryAfter(upstream, res) {
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter) res.setHeader('retry-after', retryAfter);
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
    log().warn('invalid System One request JSON');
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

server.on('error', (error) => {
  logger.fatal({ ...errorFields(error), port: config.port }, 'HTTP server failed');
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  logger.info({
    event: 'listening', host: config.host, port: server.address().port,
    logLevel: logger.level, staticSession: Boolean(config.staticSession),
    goEnabled: Boolean(config.goApiKey),
    modelsAllow: config.modelsAllow, modelsBlock: config.modelsBlock,
  }, 'bridge listening');
});
