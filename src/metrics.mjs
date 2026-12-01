import { recordRequest } from './analytics.mjs';
import { parseBlock } from './sse.mjs';

/**
 * Per-request analytics hook. Handlers call trackRequest once the route and
 * model are known; the streaming helpers report the first upstream token and
 * the final usage object. Nothing here stores prompts or response content.
 */
const TRACE = Symbol('bridgeRequestTrace');
// Observation buffers are capped; forwarding always continues byte-for-byte.
const MAX_TAP_BUFFER = 1024 * 1024;

const RESPONSES_DELTA_TYPES = new Set([
  'response.output_text.delta',
  'response.refusal.delta',
  'response.function_call_arguments.delta',
  'response.reasoning_text.delta',
  'response.reasoning_summary_text.delta',
]);

export function beginRequestTrace(res) {
  const trace = {
    startedAt: Date.now(),
    startedMono: performance.now(),
    finished: false,
    route: null,
    provider: null,
    model: null,
    stream: false,
    inputTokens: 0,
    outputTokens: 0,
    usageReported: false,
    firstTokenMono: null,
  };
  res[TRACE] = trace;

  // `finish` fires before `close` on a normal response; `close` still catches
  // aborted connections, where `finish` never happens.
  const settle = () => finishRequestTrace(res, trace);
  res.once('finish', settle);
  res.once('close', settle);
  return trace;
}

export function trackRequest(res, fields) {
  const trace = res[TRACE];
  if (!trace) return;
  Object.assign(trace, fields);
}

export function noteChatEvent(res, event) {
  const trace = res[TRACE];
  if (!trace) return;

  applyUsage(res, event?.usage);
  if (trace.firstTokenMono != null) return;
  if (chatEventHasOutput(event)) trace.firstTokenMono = performance.now();
}

export function noteResponsesEvent(res, event) {
  const trace = res[TRACE];
  if (!trace) return;

  applyUsage(res, event?.usage);
  applyUsage(res, event?.response?.usage);
  if (trace.firstTokenMono != null) return;
  if (responsesEventHasOutput(event)) trace.firstTokenMono = performance.now();
}

/** Extract usage from a complete JSON body (System One or a proxied response). */
export function noteUsagePayload(res, payload) {
  applyUsage(res, payload?.usage);
}

function chatEventHasOutput(event) {
  return Boolean(event?.choices?.some((choice) => {
    const delta = choice?.delta;
    if (!delta) return false;
    return Boolean(delta.content
      || delta.reasoning_content
      || (Array.isArray(delta.tool_calls) && delta.tool_calls.length));
  }));
}

function responsesEventHasOutput(event) {
  return RESPONSES_DELTA_TYPES.has(event?.type)
    && typeof event.delta === 'string'
    && event.delta.length > 0;
}

function applyUsage(res, usage) {
  if (!usage || typeof usage !== 'object') return;
  const trace = res[TRACE];
  if (!trace) return;

  const input = tokenCount(usage.prompt_tokens ?? usage.input_tokens);
  const output = tokenCount(usage.completion_tokens ?? usage.output_tokens);
  if (input == null && output == null) return;

  trace.inputTokens = input ?? 0;
  trace.outputTokens = output ?? 0;
  trace.usageReported = true;
}

function tokenCount(value) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.round(value))
    : null;
}

function finishRequestTrace(res, trace) {
  if (trace.finished) return;
  trace.finished = true;
  if (!trace.route) return;

  const status = res.headersSent ? res.statusCode : 0;
  const completed = res.writableFinished;
  const durationMs = performance.now() - trace.startedMono;

  // Model ids are short; bound what an abusive client can persist.
  const model = typeof trace.model === 'string' && trace.model
    ? trace.model.slice(0, 200)
    : null;

  recordRequest({
    ts: trace.startedAt,
    route: trace.route,
    provider: trace.provider ?? 'unknown',
    model,
    stream: trace.stream,
    status,
    // A client that hangs up mid-stream did not get a successful answer.
    ok: completed && status >= 200 && status < 400,
    inputTokens: trace.inputTokens,
    outputTokens: trace.outputTokens,
    usageReported: trace.usageReported,
    latencyMs: Math.max(0, Math.round(durationMs)),
    ttftMs: trace.firstTokenMono == null
      ? null
      : Math.max(0, Math.round(trace.firstTokenMono - trace.startedMono)),
  });
}

/**
 * Forward an SSE body byte-for-byte while observing usage and the first output
 * delta. Proxied Go and Copilot streams must not be rewritten.
 */
export async function* tapSse(source, res) {
  const decoder = new TextDecoder();
  let buffer = '';
  let truncated = false;

  for await (const chunk of source) {
    if (!truncated) {
      buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
      if (buffer.length > MAX_TAP_BUFFER) {
        // Upstream is not speaking SSE; stop observing so the buffer cannot grow.
        truncated = true;
        buffer = '';
      } else {
        let cut;
        while ((cut = buffer.indexOf('\n\n')) !== -1) {
          noteSseBlock(res, buffer.slice(0, cut));
          buffer = buffer.slice(cut + 2);
        }
      }
    }
    yield chunk;
  }

  if (truncated) return;
  buffer += decoder.decode();
  if (buffer) noteSseBlock(res, buffer);
}

function noteSseBlock(res, block) {
  const parsed = parseBlock(block);
  if (!parsed || parsed.done) return;
  noteChatEvent(res, parsed.event);
  noteResponsesEvent(res, parsed.event);
}

/**
 * Forward a JSON body byte-for-byte and parse a bounded copy at the end for
 * usage. Streamed proxies use the SSE tap instead.
 */
export async function* tapJson(source, res) {
  const decoder = new TextDecoder();
  let text = '';
  let truncated = false;

  for await (const chunk of source) {
    if (!truncated) {
      text += decoder.decode(chunk, { stream: true });
      if (text.length > MAX_TAP_BUFFER) {
        truncated = true;
        text = '';
      }
    }
    yield chunk;
  }

  if (truncated) return;
  text += decoder.decode();
  try {
    noteUsagePayload(res, JSON.parse(text));
  } catch {
    // Error pages and non-JSON bodies simply have no usage to record.
  }
}
