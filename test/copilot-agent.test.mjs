import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCopilotAgent } from '../src/copilot-agent.mjs';

test('Copilot models are filtered to the authenticated Copilot provider', async (t) => {
  const runtimeDir = await mkdtemp(join(tmpdir(), 'copilot-agent-'));
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));

  let clientOptions;
  const service = createCopilotAgent({
    token: 'test-token',
    runtimeDir,
    createClient: (options) => {
      clientOptions = options;
      return {
        start: async () => {},
        listModels: async () => [
          { id: 'gpt-test', provider: { kind: 'copilot' } },
          { id: 'other-provider', provider: { kind: 'loki' } },
          { id: 'unattributed' },
        ],
      };
    },
  });

  assert.deepEqual(await service.listModels(), {
    object: 'list',
    data: [{
      id: 'gpt-test',
      object: 'model',
      created: 0,
      owned_by: 'github-copilot',
    }],
  });
  assert.equal(clientOptions.mode, 'empty');
  assert.equal(clientOptions.github.token, 'test-token');
  assert.equal(clientOptions.github.useLoggedInUser, false);
});

test('Copilot completion streams root-agent text and removes its temporary session', async (t) => {
  const runtimeDir = await mkdtemp(join(tmpdir(), 'copilot-agent-'));
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));

  let sessionOptions;
  let deletedSession;
  const service = createCopilotAgent({
    token: 'test-token',
    runtimeDir,
    createClient: () => ({
      start: async () => {},
      createSession: async (options) => {
        sessionOptions = options;
        let deltaHandler;
        return {
          sessionId: 'session-test',
          on: (event, handler) => {
            assert.equal(event, 'assistant.message_delta');
            deltaHandler = handler;
            return () => { deltaHandler = null; };
          },
          sendAndWait: async ({ prompt }, timeout) => {
            assert.equal(prompt, 'hello');
            assert.equal(timeout, 120_000);
            deltaHandler({ data: { deltaContent: 'ignored subagent' }, agentId: 'subagent-1' });
            deltaHandler({ data: { deltaContent: 'hello' } });
            return { data: { content: 'hello' } };
          },
        };
      },
      deleteSession: async (sessionId) => { deletedSession = sessionId; },
    }),
  });
  const deltas = [];

  assert.equal(await service.complete({
    prompt: 'hello',
    model: 'gpt-test',
    onDelta: (delta) => deltas.push(delta),
  }), 'hello');

  assert.deepEqual(deltas, ['hello']);
  assert.equal(sessionOptions.model, 'gpt-test');
  assert.deepEqual(sessionOptions.tools.availableTools, []);
  assert.equal(sessionOptions.events.streaming, true);
  assert.equal(sessionOptions.events.includeSubAgentStreamingEvents, false);
  assert.equal(deletedSession, 'session-test');
});

test('Copilot service fails explicitly without a configured user token', async () => {
  const service = createCopilotAgent({ token: '' });
  await assert.rejects(service.listModels(), /COPILOT_GITHUB_TOKEN is required/);
});

test('Copilot completion aborts the SDK session when the caller disconnects', async (t) => {
  const runtimeDir = await mkdtemp(join(tmpdir(), 'copilot-agent-'));
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));

  let rejectResponse;
  let deletedSession;
  let abortCalled = false;
  let sendStarted;
  const started = new Promise((resolve) => { sendStarted = resolve; });
  const service = createCopilotAgent({
    token: 'test-token',
    runtimeDir,
    createClient: () => ({
      start: async () => {},
      createSession: async () => ({
        sessionId: 'session-abort-test',
        sendAndWait: () => new Promise((resolve, reject) => {
          rejectResponse = reject;
          sendStarted();
        }),
        abort: async () => {
          abortCalled = true;
          rejectResponse(new Error('aborted'));
        },
      }),
      deleteSession: async (sessionId) => { deletedSession = sessionId; },
    }),
  });
  const controller = new AbortController();
  const completion = service.complete({
    prompt: 'long-running request',
    model: 'auto',
    signal: controller.signal,
  });

  await started;
  controller.abort();
  await assert.rejects(completion, /aborted/);
  assert.equal(abortCalled, true);
  assert.equal(deletedSession, 'session-abort-test');
});
