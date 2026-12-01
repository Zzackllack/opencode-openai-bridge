import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import pino from 'pino';

const context = new AsyncLocalStorage();
const sourceDirectory = new URL('.', import.meta.url).href;
export const logger = pino({
  level: process.env.LOG_LEVEL || (process.env.DEBUG === '1' ? 'debug' : 'trace'),
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: { level: (level) => ({ level }) },
});

export function log() {
  return context.getStore() ?? logger;
}

// Parser and fetch errors can quote the request body or URL in their messages.
export function errorFields(error) {
  const frame = error.stack?.split('\n').find((line) =>
    line.trimStart().startsWith('at ') && line.includes(sourceDirectory));
  const source = frame?.slice(frame.indexOf(sourceDirectory) + sourceDirectory.length)
    .match(/^[\w.-]+:\d+:\d+/)?.[0];
  return { errorType: error.name, errorCode: error.cause?.code ?? error.code, source };
}

const routes = new Set([
  '/health', '/v1/models', '/v1/analytics/summary', '/v1/systemone',
  '/v1/chat/completions', '/v1/responses',
]);

export function withAccessLog(handler) {
  return (req, res) => {
    const requestId = randomUUID();
    const pathname = req.url.split('?')[0];
    const requestLog = logger.child({
      requestId, method: req.method, route: routes.has(pathname) ? pathname : 'unmatched',
    });
    const start = performance.now();
    res.setHeader('x-request-id', requestId);
    res.once('close', () => {
      const completed = res.writableFinished;
      const status = res.headersSent ? res.statusCode : null;
      const level = status >= 500 ? 'error' : !completed || status >= 400 ? 'warn' : 'info';
      requestLog[level]({
        event: 'access', status, completed, durationMs: Math.round(performance.now() - start),
      }, completed ? 'request finished' : 'connection closed early');
    });
    requestLog.trace('request received');
    return context.run(requestLog, handler, req, res);
  };
}

export async function fetchUpstream(operation, url, options) {
  const start = performance.now();
  const upstreamLog = log().child({ operation });
  upstreamLog.trace('sending upstream request');
  let response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    upstreamLog.error({ ...errorFields(error), durationMs: Math.round(performance.now() - start) },
      'upstream request failed');
    throw error;
  }
  const level = response.ok ? 'debug' : response.status >= 500 ? 'error' : 'warn';
  upstreamLog[level]({ status: response.status, durationMs: Math.round(performance.now() - start) },
    'received upstream headers');
  return response;
}
