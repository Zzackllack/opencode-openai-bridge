import { mkdir } from 'node:fs/promises';
import { CopilotClient, RuntimeConnection } from '@microsoft/copilot-sdk';
import { log, errorFields } from './logging.mjs';
import { config } from './config.mjs';

/**
 * Copilot is exposed as a separate SDK-backed agent API, not mixed into the
 * OpenAI model catalog. Empty mode keeps host tools disabled for API callers.
 */
export function createCopilotAgent({
  token = config.copilotGithubToken,
  runtimeDir = config.copilotRuntimeDir,
  createClient = (options) => new CopilotClient(options),
} = {}) {
  let clientPromise;

  async function getClient() {
    if (!token) throw new Error('COPILOT_GITHUB_TOKEN is required to use Copilot.');

    if (!clientPromise) {
      clientPromise = (async () => {
        await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
        const client = createClient({
          mode: 'empty',
          runtime: RuntimeConnection.forInProcess({ baseDirectory: runtimeDir }),
          github: { token, useLoggedInUser: false },
          observability: { logLevel: 'error' },
        });
        await client.start();
        return client;
      })().catch((error) => {
        clientPromise = null;
        throw error;
      });
    }

    return clientPromise;
  }

  return {
    async listModels() {
      const client = await getClient();
      const models = await client.listModels();
      return {
        object: 'list',
        data: models
          .filter((model) => model.provider?.kind === 'copilot')
          .map((model) => ({
            id: model.id,
            object: 'model',
            created: 0,
            owned_by: 'github-copilot',
          })),
      };
    },

    async complete({ prompt, model, signal, onDelta }) {
      if (signal?.aborted) throw signal.reason ?? new Error('request aborted');
      const client = await getClient();
      const session = await client.createSession({
        model,
        tools: { availableTools: [] },
        events: {
          streaming: Boolean(onDelta),
          includeSubAgentStreamingEvents: false,
        },
      });

      const unsubscribe = onDelta
        ? session.on('assistant.message_delta', (event) => {
          if (!event.agentId) onDelta(event.data.deltaContent);
        })
        : null;
      const abort = () => {
        session.abort().catch((error) => {
          log().warn(errorFields(error), 'Copilot session abort failed');
        });
      };
      signal?.addEventListener('abort', abort, { once: true });

      try {
        if (signal?.aborted) throw signal.reason ?? new Error('request aborted');
        const response = await session.sendAndWait({ prompt }, 120_000);
        if (!response) throw new Error('Copilot completed without an assistant message.');
        return response.data.content;
      } finally {
        unsubscribe?.();
        signal?.removeEventListener('abort', abort);
        try {
          await client.deleteSession(session.sessionId);
        } catch (error) {
          log().warn(errorFields(error), 'Copilot session cleanup failed');
        }
      }
    },
  };
}

export const copilotAgent = createCopilotAgent();
