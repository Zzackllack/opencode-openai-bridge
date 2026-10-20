import { config } from './config.mjs';

/** Glob match where `*` stands for any run of characters. */
function matches(pattern, id) {
  const escaped = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${escaped.join('.*')}$`).test(id);
}

export function isExcludedModel(id) {
  return config.modelsExclude.some((pattern) => matches(pattern, id));
}

/** Jev answers typed questions on /v1/systemone, not chat messages. */
export function isDecisionModel(id) {
  return typeof id === 'string' && id.startsWith('jev-');
}

/**
 * `/v1/models` is the chat-completions catalog. Decision models are listed by
 * the upstream too, but calling one through /v1/chat/completions only yields
 * ModelProtocolUnsupported, so keep them out of discovery.
 */
export function filterModelList(body) {
  if (!Array.isArray(body?.data)) return body;
  return { ...body, data: body.data.filter((model) => !isExcludedModel(model.id)) };
}
