import { config } from './config.mjs';

/** Glob match where `*` stands for any run of characters. */
function matches(pattern, id) {
  const escaped = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${escaped.join('.*')}$`).test(id);
}

export function isExcludedModel(id) {
  return config.modelsExclude.some((pattern) => matches(pattern, id));
}

/**
 * Allow/block policy, checked against the model id the client sends (Go models
 * keep their `go-` prefix). An empty allowlist allows everything, then the
 * blocklist vetoes. Non-string ids only survive when there is no allowlist;
 * otherwise they cannot match and are denied.
 */
export function isPermittedModel(id) {
  const model = typeof id === 'string' ? id : '';
  const allowed = config.modelsAllow.length === 0
    || config.modelsAllow.some((pattern) => matches(pattern, model));
  return allowed && !config.modelsBlock.some((pattern) => matches(pattern, model));
}

/** A model is listed when policy permits it and it is not hidden from the catalog. */
export function isListedModel(id) {
  return isPermittedModel(id) && !isExcludedModel(id);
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
  return { ...body, data: body.data.filter((model) => isListedModel(model.id)) };
}
