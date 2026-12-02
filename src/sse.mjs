/**
 * Minimal SSE plumbing: parse the gateway's stream, drop tool-call deltas that
 * target the injected decoy tool, and rebuild a non-streaming completion for
 * clients that did not ask for `stream: true` (the gateway rejects those).
 */
import { DECOY_NOTE } from './tools.mjs';

export async function* readEvents(body) {
  const decoder = new TextDecoder();
  let buffer = '';

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
    let cut;
    while ((cut = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const event = parseBlock(block);
      if (event) yield event;
    }
  }

  buffer += decoder.decode();
  const tail = parseBlock(buffer);
  if (tail) yield tail;
}

/** Shared with the analytics tap, which forwards raw bytes and only observes events. */
export function parseBlock(block) {
  let name = null;
  const data = [];

  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) {
      name = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      data.push(line.slice(5).trimStart());
    }
  }

  const payload = data.join('\n');
  if (!payload) return null;
  if (payload === '[DONE]') return { done: true };

  try {
    return { event: JSON.parse(payload), name };
  } catch {
    return null;
  }
}

/**
 * Tracks streamed tool calls by index so a decoy call can be suppressed across
 * the chunks that spell out its name and arguments.
 */
class ToolCallTracker {
  constructor(injectedName) {
    this.injectedName = injectedName;
    this.state = new Map();
    this.keptAny = false;
    this.droppedAny = false;
  }

  filterDelta(delta) {
    const calls = delta?.tool_calls;
    if (!Array.isArray(calls)) return delta;

    const kept = [];
    for (const call of calls) {
      const index = call.index ?? 0;
      const entry = this.state.get(index) ?? { id: null, name: null, args: '', dropped: false };

      if (call.id) entry.id = call.id;
      if (call.function?.name) entry.name = call.function.name;
      if (call.function?.arguments) entry.args += call.function.arguments;
      if (entry.name && entry.name === this.injectedName) entry.dropped = true;
      this.state.set(index, entry);

      if (!entry.dropped) kept.push(call);
    }

    if (kept.length === calls.length) {
      this.keptAny = true;
      return delta;
    }
    if (kept.length) this.keptAny = true;
    this.droppedAny = true;

    const { tool_calls: _ignored, ...rest } = delta;
    return kept.length ? { ...rest, tool_calls: kept } : rest;
  }

  adjustFinishReason(reason) {
    return reason === 'tool_calls' && !this.keptAny ? 'stop' : reason;
  }

  calls() {
    return [...this.state.entries()]
      .filter(([, entry]) => !entry.dropped)
      .sort(([a], [b]) => a - b)
      .map(([, entry]) => entry);
  }
}

export function createFilter(injectedName) {
  const tracker = new ToolCallTracker(injectedName);
  let last = null;
  let emitted = false;

  return {
    rewrite(event) {
      last = event;
      for (const choice of event.choices ?? []) {
        if (choice.delta) {
          choice.delta = tracker.filterDelta(choice.delta);
          if (choice.delta.content) emitted = true;
          if (choice.delta.tool_calls?.length) emitted = true;
        }
        if (choice.finish_reason) {
          choice.finish_reason = tracker.adjustFinishReason(choice.finish_reason);
        }
      }
      return event;
    },

    finalize() {
      if (emitted || !tracker.droppedAny || !last) return null;
      return {
        event: {
          id: last.id,
          object: 'chat.completion.chunk',
          created: last.created,
          model: last.model,
          choices: [{ index: 0, delta: { content: DECOY_NOTE }, finish_reason: 'stop' }],
        },
      };
    },
  };
}

export function aggregate(events, { injectedName }) {
  const tracker = new ToolCallTracker(injectedName);
  let content = '';
  let reasoning = '';
  let finishReason = 'stop';
  let usage = null;
  let id = null;
  let model = null;
  let created = Math.floor(Date.now() / 1000);

  for (const { event } of events) {
    if (!event) continue;
    id ??= event.id ?? null;
    model ??= event.model ?? null;
    created = event.created ?? created;
    usage = event.usage ?? usage;

    for (const choice of event.choices ?? []) {
      const delta = choice.delta ?? {};
      tracker.filterDelta(delta);
      content += delta.content ?? '';
      reasoning += delta.reasoning_content ?? '';
      if (choice.finish_reason) {
        finishReason = tracker.adjustFinishReason(choice.finish_reason);
      }
    }
  }

  const calls = tracker.calls();
  const suppressedOnly = !content && !calls.length && tracker.droppedAny;
  const message = {
    role: 'assistant',
    content: content || (calls.length ? null : suppressedOnly ? DECOY_NOTE : ''),
  };
  if (reasoning) message.reasoning_content = reasoning;
  if (calls.length) {
    message.tool_calls = calls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.args ?? '' },
    }));
  }

  return {
    id: id ?? `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created,
    model: model ?? 'unknown',
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}
