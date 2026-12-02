import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { logger, log, withAccessLog, errorFields } from './logging.mjs';
import { config } from './config.mjs';
import { callChat, callResponses, callSystemOne, listModels } from './gateway.mjs';
import { callGoChat, callGoResponses, GO_MODEL_PREFIX, listGoModels } from './opencode-go.mjs';
import { callCopilot, COPILOT_AUTO_MODEL, copilotEnabled } from './copilot.mjs';
import { aggregate, createFilter, readEvents } from './sse.mjs';
import { createResponsesFilter, isTerminalResponsesEvent } from './responses.mjs';
import { injectGateTool, injectResponsesGateTool } from './tools.mjs';
import { filterModelList, isDecisionModel, isListedModel, isPermittedModel } from './models.mjs';
import {
  analyticsAvailable, initAnalytics, resolveAnalyticsWindow, summarize,
} from './analytics.mjs';
import {
  beginRequestTrace, noteChatEvent, noteResponsesEvent, noteUsagePayload,
  tapJson, tapSse, trackRequest,
} from './metrics.mjs';

if (!config.bridgeApiKey) {
  logger.fatal('BRIDGE_API_KEY is required.');
  process.exit(1);
}

initAnalytics();

const apiKeyDigest = createHash('sha256').update(config.bridgeApiKey).digest();

const server = createServer(withAccessLog(async (req, res) => {
  beginRequestTrace(res);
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

    if (req.method === 'GET') {
      const queryIndex = req.url.indexOf('?');
      const path = queryIndex === -1 ? req.url : req.url.slice(0, queryIndex);
      if (path === '/v1/analytics/summary') {
        const searchParams = new URLSearchParams(
          queryIndex === -1 ? '' : req.url.slice(queryIndex + 1),
        );
        return handleAnalyticsSummary(searchParams, res);
      }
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

  const copilot = copilotEnabled && isListedModel(COPILOT_AUTO_MODEL.id) ? [COPILOT_AUTO_MODEL] : [];
  if (standard.status !== 200 && !go && !copilot.length) {
    return sendJson(res, standard.status, { error: { message: standard.body } });
  }

  const catalog = standard.status === 200
    ? filterModelList(standard.body)
    : { object: 'list', data: [] };
  const standardModels = Array.isArray(catalog?.data) ? catalog.data : null;
  if (standardModels || go || copilot.length) {
    const data = [
      ...(standardModels ?? []).filter((model) => model.id !== COPILOT_AUTO_MODEL.id),
      ...(go ?? []).filter((model) => isListedModel(model.id)),
      ...copilot,
    ];
    return sendJson(res, 200, { ...catalog, data });
  }
  return sendJson(res, 200, catalog);
}

function analyticsUnavailable(res) {
  return sendJson(res, 503, {
    error: {
      type: 'analytics_unavailable',
      message: 'Analytics summary is unavailable.',
    },
  });
}

function handleAnalyticsSummary(searchParams, res) {
  if (!analyticsAvailable()) return analyticsUnavailable(res);

  let range;
  try {
    range = resolveAnalyticsWindow(searchParams);
  } catch (error) {
    return sendJson(res, 400, {
      error: { type: 'invalid_request_error', message: error.message },
    });
  }

  let result;
  try {
    result = summarize(range);
  } catch (error) {
    log().error(errorFields(error), 'analytics summary failed');
    return analyticsUnavailable(res);
  }

  if (!result) return analyticsUnavailable(res);

  const fromDate = new Date(range.from);
  const toDate = new Date(range.to);
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
    return sendJson(res, 400, {
      error: { type: 'invalid_request_error', message: 'from/to must be valid timestamps' },
    });
  }

  const { totals, byModel, byProvider } = result;
  sendJson(res, 200, {
    generatedAt: new Date().toISOString(),
    from: fromDate.toISOString(),
    to: toDate.toISOString(),
    windowSeconds: Math.round((range.to - range.from) / 1000),
    totals,
    byModel,
    byProvider,
  });
}

/**
 * Provider label for analytics. Model policy is checked before dispatch, so
 * this must not require the provider to be configured.
 */
function providerFor(model) {
  if (model === COPILOT_AUTO_MODEL.id) return 'copilot';
  if (typeof model === 'string' && model.startsWith(GO_MODEL_PREFIX)) return 'go';
  return 'opencode';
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
  trackRequest(res, {
    route: 'chat.completions',
    model: body.model,
    provider: providerFor(body.model),
    stream: wantsStream,
  });

  if (denyModel(res, body.model)) return;

  if (body.model === COPILOT_AUTO_MODEL.id) {
    return await proxyUpstream(res, (signal) => callCopilot('/chat/completions', body, signal));
  }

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
  trackRequest(res, {
    route: 'responses',
    model: body.model,
    provider: providerFor(body.model),
    stream: wantsStream,
  });

  if (denyModel(res, body.model)) return;

  if (body.model === COPILOT_AUTO_MODEL.id) {
    return await proxyUpstream(res, (signal) => callCopilot('/responses', body, signal));
  }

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

  return await proxyUpstream(res, (signal) => callUpstream(body, req.headers, signal));
}

async function proxyUpstream(res, callUpstream) {
  const abort = new AbortController();
  res.once('close', () => abort.abort());
  const upstream = await callUpstream(abort.signal);
  if (res.destroyed) {
    await upstream.body?.cancel();
    return;
  }
  const contentType = upstream.headers.get('content-type') ?? 'application/json';
  const headers = { 'content-type': contentType };
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter) headers['retry-after'] = retryAfter;
  res.writeHead(upstream.status, headers);

  if (!upstream.body) return res.end();

  // The proxy must stay byte-transparent, so the tap observes a copy rather
  // than rewriting events the way the OpenCode paths do.
  const source = Readable.fromWeb(upstream.body);
  const tapped = contentType.includes('text/event-stream')
    ? tapSse(source, res)
    : tapJson(source, res);
  await pipeline(Readable.from(tapped, { objectMode: false }), res);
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
    noteChatEvent(res, item.event);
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
    noteChatEvent(res, item.event);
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
    noteResponsesEvent(res, item.event);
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
    noteResponsesEvent(res, item.event);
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
  trackRequest(res, { route: 'systemone', provider: 'systemone', model: body.model });

  const upstream = await callSystemOne(body);
  const text = await upstream.text();
  noteUsagePayload(res, safeJson(text));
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
    goEnabled: Boolean(config.goApiKey), copilotEnabled,
    modelsAllow: config.modelsAllow, modelsBlock: config.modelsBlock,
    analyticsEnabled: analyticsAvailable(),
  }, 'bridge listening');
});
