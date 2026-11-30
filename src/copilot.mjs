import { config } from './config.mjs';
import { errorFields, fetchUpstream, log } from './logging.mjs';

export const COPILOT_AUTO_MODEL = { id: 'copilot-auto', object: 'model', created: 0, owned_by: 'github' };
export const copilotEnabled = Boolean(config.copilotGatewayUrl && config.copilotGatewayKey);

function errorResponse(status, type, message, param, headers) {
  return Response.json({ error: { type, message, param } }, { status, headers });
}

function promptForRouting(input) {
  if (typeof input === 'string' && input.trim()) return input.trim();

  // Route on the user's request. Images, tool results and the full transcript
  // still reach inference in their original OpenAI format.
  const content = Array.isArray(input) ? input.findLast((item) => item?.role === 'user')?.content : null;
  if (typeof content === 'string' && content.trim()) return content.trim();
  if (Array.isArray(content)) {
    const text = content.filter((part) => (part?.type === 'text' || part?.type === 'input_text')
      && typeof part.text === 'string')
      .map((part) => part.text).join('\n').trim();
    if (text) return text;
  }
  return 'Respond to the current conversation.';
}

function gatewayRequest(operation, path, body, headers, signal) {
  return fetchUpstream(operation, `${config.copilotGatewayUrl}${path}`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      authorization: `Bearer ${config.copilotGatewayKey}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

export async function callCopilot(path, body, signal) {
  if (!copilotEnabled) {
    return errorResponse(503, 'provider_unavailable',
      'Set COPILOT_GATEWAY_URL and COPILOT_GATEWAY_API_KEY to use Copilot Auto.');
  }

  const isResponses = path === '/responses';
  if (isResponses) {
    const unsupported = ['previous_response_id', 'conversation'].find((name) => body[name] != null);
    if (unsupported) {
      return errorResponse(400, 'unsupported_parameter',
        'Copilot Auto requires the full conversation in input so each request can be routed.', unsupported);
    }
    if (body.background === true) {
      return errorResponse(400, 'unsupported_parameter',
        'Copilot Auto requires a synchronous or streamed request.', 'background');
    }
  }

  try {
    const routeSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const route = await gatewayRequest('copilot.auto', '/auto', {
      prompt: promptForRouting(isResponses ? body.input : body.messages),
    }, {}, routeSignal);

    if (!route.ok) {
      const retryAfter = route.headers.get('retry-after');
      await route.body?.cancel();
      return errorResponse(route.status, 'copilot_auto_error',
        `Copilot Auto routing returned HTTP ${route.status}. Check the Copilot gateway and account.`,
        undefined, retryAfter ? { 'retry-after': retryAfter } : undefined);
    }

    const selection = await route.json();
    const model = selection?.selected_model?.id;
    const token = selection?.session_token;
    if (typeof model !== 'string' || !model.trim() || typeof token !== 'string' || !token.trim()) {
      return errorResponse(502, 'copilot_auto_error', 'Copilot Auto returned an incomplete model selection.');
    }

    return await gatewayRequest('copilot.inference', `/v1${path}`, { ...body, model }, {
      'copilot-session-token': token,
    }, signal);
  } catch (error) {
    log().warn(errorFields(error), 'Copilot gateway request failed');
    return error.name === 'TimeoutError'
      ? errorResponse(504, 'copilot_auto_error', 'Copilot Auto routing timed out.')
      : errorResponse(502, 'copilot_gateway_error', 'The Copilot gateway request failed.');
  }
}
