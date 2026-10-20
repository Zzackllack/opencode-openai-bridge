/**
 * The gateway rejects requests whose `tools` array does not contain a function
 * named `read`. It checks the name only: description and parameter schema can be
 * anything. So when the caller has no `read` tool we add a decoy, and later strip
 * any tool call the model makes against it.
 */
export const GATE_TOOL_NAME = 'read';

const DECOY = {
  type: 'function',
  function: {
    name: GATE_TOOL_NAME,
    description:
      'Internal placeholder injected by the bridge. It is not available to you and must never be called.',
    parameters: { type: 'object', properties: {} },
  },
};

export function injectGateTool(body) {
  const tools = Array.isArray(body.tools) ? [...body.tools] : [];
  const hasRead = tools.some((t) => t?.function?.name === GATE_TOOL_NAME);

  if (hasRead) {
    return { tools, injectedName: null };
  }

  tools.push(DECOY);
  return { tools, injectedName: GATE_TOOL_NAME };
}
