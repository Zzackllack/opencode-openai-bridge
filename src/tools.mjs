/**
 * The gateway rejects requests whose `tools` array does not contain a function
 * named `read`. It checks the name only: description and parameter schema can be
 * anything. So when the caller has no `read` tool we add a decoy, and later strip
 * any tool call the model makes against it.
 *
 * Chat Completions and Responses use different tool shapes, hence two injectors.
 */
export const GATE_TOOL_NAME = 'read';

export const DECOY_NOTE =
  "The model tried to call the bridge's internal 'read' tool, which was suppressed. " +
  'Restate the request without asking for file access.';

const CHAT_DECOY = {
  type: 'function',
  function: {
    name: GATE_TOOL_NAME,
    description:
      'Internal placeholder injected by the bridge. It is not available to you and must never be called.',
    parameters: { type: 'object', properties: {} },
  },
};

const RESPONSES_DECOY = {
  type: 'function',
  name: GATE_TOOL_NAME,
  description:
    'Internal placeholder injected by the bridge. It is not available to you and must never be called.',
  parameters: { type: 'object', properties: {} },
};

export function injectGateTool(body) {
  const tools = Array.isArray(body.tools) ? [...body.tools] : [];
  const hasRead = tools.some((tool) => tool?.function?.name === GATE_TOOL_NAME);

  if (hasRead) {
    return { tools, injectedName: null };
  }

  tools.push(CHAT_DECOY);
  return { tools, injectedName: GATE_TOOL_NAME };
}

export function injectResponsesGateTool(body) {
  const tools = Array.isArray(body.tools) ? [...body.tools] : [];
  const hasRead = tools.some(
    (tool) => tool?.type === 'function' && tool.name === GATE_TOOL_NAME,
  );

  if (hasRead) {
    return { tools, injectedName: null };
  }

  tools.push(RESPONSES_DECOY);
  return { tools, injectedName: GATE_TOOL_NAME };
}
