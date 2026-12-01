import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { beginRequestTrace, tapSse } from '../src/metrics.mjs';

const bridgeKey = 'test-bridge-key';
const goKey = 'test-go-key';
const copilotKey = 'test-copilot-gateway-key';
const copilotToken = 'test-copilot-session-token';
const serverPath = fileURLToPath(new URL('../src/server.mjs', import.meta.url));

test('the bridge refuses to start without a client API key', async () => {
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, BRIDGE_API_KEY: '', LOG_LEVEL: 'trace' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let error = '';
  child.stdout.on('data', (chunk) => { error += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  const record = JSON.parse(error);
  assert.equal(record.level, 'fatal');
  assert.match(record.msg, /BRIDGE_API_KEY is required/);
});

function responsesEventsBody({ model, tools, input }) {
  let sequence = 0;
  const next = () => sequence++;
  const events = [];
  const output = [];
  const base = {
    id: 'resp_mock',
    object: 'response',
    created_at: 1_700_000_000,
    status: 'in_progress',
    model,
    tools,
    output: [],
    parallel_tool_calls: true,
    tool_choice: 'auto',
    error: null,
    incomplete_details: null,
    instructions: null,
    max_output_tokens: null,
    previous_response_id: null,
    reasoning: null,
    store: false,
    temperature: 1,
    text: { format: { type: 'text' } },
    top_p: 1,
    truncation: 'disabled',
    usage: null,
    metadata: {},
  };

  events.push({ type: 'response.created', response: { ...base, output: [] }, sequence_number: next() });
  events.push({ type: 'response.in_progress', response: { ...base, output: [] }, sequence_number: next() });

  function addText(text) {
    const outputIndex = output.length;
    const itemId = `msg_${outputIndex}`;
    const part = { type: 'output_text', text, annotations: [] };
    const done = {
      id: itemId, type: 'message', status: 'completed', role: 'assistant', content: [part],
    };
    events.push({
      type: 'response.output_item.added',
      output_index: outputIndex,
      item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
      sequence_number: next(),
    });
    events.push({
      type: 'response.content_part.added',
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
      sequence_number: next(),
    });
    events.push({
      type: 'response.output_text.delta',
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      delta: text,
      logprobs: [],
      sequence_number: next(),
    });
    events.push({
      type: 'response.output_text.done',
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      text,
      logprobs: [],
      sequence_number: next(),
    });
    events.push({
      type: 'response.content_part.done',
      item_id: itemId,
      output_index: outputIndex,
      content_index: 0,
      part,
      sequence_number: next(),
    });
    events.push({
      type: 'response.output_item.done',
      output_index: outputIndex,
      item: done,
      sequence_number: next(),
    });
    output.push(done);
  }

  function addCall(name, args) {
    const outputIndex = output.length;
    const itemId = `fc_${outputIndex}`;
    const callId = `call_${name}_${outputIndex}`;
    const done = {
      id: itemId, type: 'function_call', status: 'completed', arguments: args, call_id: callId, name,
    };
    events.push({
      type: 'response.output_item.added',
      output_index: outputIndex,
      item: {
        id: itemId, type: 'function_call', status: 'in_progress',
        arguments: '', call_id: callId, name,
      },
      sequence_number: next(),
    });
    events.push({
      type: 'response.function_call_arguments.delta',
      item_id: itemId,
      output_index: outputIndex,
      delta: args.slice(0, 3),
      sequence_number: next(),
    });
    events.push({
      type: 'response.function_call_arguments.delta',
      item_id: itemId,
      output_index: outputIndex,
      delta: args.slice(3),
      sequence_number: next(),
    });
    events.push({
      type: 'response.function_call_arguments.done',
      item_id: itemId,
      output_index: outputIndex,
      arguments: args,
      sequence_number: next(),
    });
    events.push({
      type: 'response.output_item.done',
      output_index: outputIndex,
      item: done,
      sequence_number: next(),
    });
    output.push(done);
  }

  const plan = input.includes('only-decoy')
    ? [{ kind: 'call', name: 'read', args: '{"path":"README.md"}' }]
    : input.includes('decoy-then-text')
      ? [
        { kind: 'call', name: 'read', args: '{"path":"README.md"}' },
        { kind: 'text', text: 'real answer' },
      ]
      : input.includes('real-tool')
        ? [{ kind: 'call', name: 'review', args: '{"diff":"x"}' }]
        : [{ kind: 'text', text: 'hello' }];

  for (const part of plan) {
    if (part.kind === 'text') addText(part.text);
    else addCall(part.name, part.args);
  }

  const completed = {
    ...base,
    status: 'completed',
    output,
    usage: { input_tokens: 5, output_tokens: 7, total_tokens: 12 },
  };
  events.push({ type: 'response.completed', response: completed, sequence_number: next() });
  return events;
}

function writeResponsesStream(res, body) {
  const events = responsesEventsBody(body);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

function parseEvents(raw) {
  return raw
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      return JSON.parse(data);
    });
}

async function startBridge(t, { goEnabled = true, copilotEnabled = false, env = {} } = {}) {
  const requests = [];
  const analyticsDir = mkdtempSync(join(tmpdir(), 'bridge-analytics-'));
  const mock = createServer(async (req, res) => {
    let content = '';
    for await (const chunk of req) content += chunk;
    const body = content ? JSON.parse(content) : null;
    requests.push({ path: req.url, headers: req.headers, body });
    if (req.url === '/go/models') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ data: [{ id: 'kimi-k3' }, { id: 'claude-sonnet-4' }] }));
    }
    if (req.url === '/models') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({
        object: 'list',
        data: [{ id: 'big-pickle' }, { id: 'jev-free' }, { id: 'claude-opus-4' }],
      }));
    }
    if (req.url === '/systemone') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({
        model: body.model,
        answers: {},
        usage: { input_tokens: 9, output_tokens: 2 },
      }));
    }
    if (req.url === '/copilot/auto') {
      if (body.prompt === 'rate limit') {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' });
        return res.end(JSON.stringify({ error: { message: copilotToken } }));
      }
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({
        selected_model: { id: 'github-picked-model' },
        session_token: body.prompt === 'incomplete' ? undefined : copilotToken,
      }));
    }
    if (body.model === 'rate-limited') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '5' });
      return res.end('{"error":{"message":"Go allowance exceeded"}}');
    }
    if (['/responses', '/go/responses', '/copilot/v1/responses'].includes(req.url)) {
      if (req.url !== '/responses' && !body.stream) {
        res.setHeader('content-type', 'application/json');
        const events = responsesEventsBody(body);
        return res.end(JSON.stringify(events.at(-1).response));
      }
      return writeResponsesStream(res, body);
    }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end(
        'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n'
        + 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'
        + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
        + 'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7,"total_tokens":18}}\n\n'
        + 'data: [DONE]\n\n',
      );
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { tool_calls: [{ id: 'mock-tool-call' }] } }],
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    }));
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  t.after(() => {
    mock.close();
    mock.closeAllConnections();
  });
  const upstream = `http://127.0.0.1:${mock.address().port}`;
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      BRIDGE_API_KEY: bridgeKey,
      OPENCODE_GO_API_KEY: goEnabled ? goKey : '',
      OPENCODE_UPSTREAM: upstream,
      OPENCODE_GO_BASE_URL: `${upstream}/go`,
      OPENCODE_GO_MODELS_URL: `${upstream}/go/models`,
      OPENCODE_SYSTEMONE_UPSTREAM: `${upstream}/systemone`,
      COPILOT_GATEWAY_URL: copilotEnabled ? `${upstream}/copilot/` : '',
      COPILOT_GATEWAY_API_KEY: copilotEnabled ? copilotKey : '',
      OPENCODE_MODELS_URL: `${upstream}/models`,
      OPENCODE_MODELS_EXCLUDE: 'jev-*',
      OPENCODE_MODELS_ALLOW: '',
      OPENCODE_MODELS_BLOCK: '',
      OPENCODE_SESSION: 'ses_test_static',
      ANALYTICS_ENABLED: 'true',
      ANALYTICS_DB: join(analyticsDir, 'analytics.db'),
      HOST: '127.0.0.1',
      PORT: '0',
      LOG_LEVEL: 'trace',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());
  t.after(() => rmSync(analyticsDir, { recursive: true, force: true }));
  const logs = [];
  const records = new EventEmitter();
  const address = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`Bridge exited with code ${code}`)));
    createInterface({ input: child.stdout }).on('line', (line) => {
      const record = JSON.parse(line);
      logs.push(record);
      if (record.event === 'access') records.emit(record.requestId);
      if (record.event === 'listening') resolve(`http://${record.host}:${record.port}`);
    });
  });
  return { address, requests, logs, records };
}

const auth = { authorization: `Bearer ${bridgeKey}` };

function responses(address, body, headers = {}) {
  return fetch(address + '/v1/responses', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

test('authentication, Go discovery, and chat pass-through', { timeout: 10_000 }, async (t) => {
  const { address, requests } = await startBridge(t);
  assert.equal((await fetch(address + '/health')).status, 200);
  for (const [path, method] of [
    ['/v1/models', 'GET'],
    ['/v1/chat/completions', 'POST'],
    ['/v1/responses', 'POST'],
    ['/v1/systemone', 'POST'],
  ]) {
    const response = await fetch(address + path, { method });
    assert.equal(response.status, 401);
    await response.text();
  }
  const wrongKey = await fetch(address + '/v1/models', { headers: { authorization: `Bearer ${goKey}` } });
  assert.equal(wrongKey.status, 401);
  assert.equal(requests.length, 0);

  const models = await fetch(address + '/v1/models', { headers: auth });
  assert.deepEqual((await models.json()).data.map((model) => model.id),
    ['big-pickle', 'claude-opus-4', 'go-kimi-k3', 'go-claude-sonnet-4']);
  assert.equal(requests.find((req) => req.path === '/go/models').headers.authorization, `Bearer ${goKey}`);
  assert.equal(requests.find((req) => req.path === '/models').headers.authorization, undefined);

  function chat(body, sessionHeader = {}) {
    return fetch(address + '/v1/chat/completions', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', ...sessionHeader },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Review this change' }], ...body }),
    });
  }
  const tools = [{ type: 'function', function: { name: 'review' } }];
  const completion = await chat({ model: 'go-kimi-k3', tools }, { 'x-opencode-session': 'review-123' });
  assert.equal((await completion.json()).choices[0].message.tool_calls[0].id, 'mock-tool-call');
  const sent = requests.at(-1);
  assert.equal(sent.path, '/go/chat/completions');
  assert.equal(sent.headers.authorization, `Bearer ${goKey}`);
  assert.equal(sent.headers['x-opencode-session'], 'review-123');
  assert.equal(sent.headers['user-agent'], 'opencode-openai-bridge/0.1.0');
  assert.equal(sent.body.model, 'kimi-k3');
  assert.deepEqual(sent.body.tools, tools);

  const stream = await chat({ model: 'go-kimi-k3', stream: true });
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
  assert.match(await stream.text(), /data: \[DONE\]/);
  assert.match(requests.at(-1).headers['x-opencode-session'], /^[0-9a-f-]{36}$/);

  const limited = await chat({ model: 'go-rate-limited' });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '5');
  assert.match(await limited.text(), /Go allowance exceeded/);
  assert.equal(requests.at(-1).path, '/go/chat/completions');
});

test('Go model IDs fail explicitly when the subscription key is missing', { timeout: 10_000 }, async (t) => {
  const { address, requests } = await startBridge(t, { goEnabled: false });
  const response = await fetch(address + '/v1/chat/completions', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'go-kimi-k3' }),
  });
  assert.equal(response.status, 503);
  assert.match(await response.text(), /OPENCODE_GO_API_KEY/);
  assert.equal(requests.length, 0);
});

test('Copilot Auto discovers one alias and delegates both OpenAI protocols', { timeout: 10_000 }, async (t) => {
  const { address, requests, logs } = await startBridge(t, { copilotEnabled: true });
  const catalog = await fetch(address + '/v1/models', { headers: auth });
  assert.equal(catalog.status, 200);
  assert.deepEqual((await catalog.json()).data.filter(({ id }) => id.startsWith('copilot-')), [
    { id: 'copilot-auto', object: 'model', created: 0, owned_by: 'github' },
  ]);

  const chat = {
    model: 'copilot-auto',
    messages: [
      { role: 'system', content: 'Developer context' },
      { role: 'user', content: [{ type: 'text', text: 'Use the tool' }] },
      {
        role: 'assistant',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'Tool result' },
    ],
    tools: [{ type: 'function', function: { name: 'lookup' } }],
  };
  const completion = await fetch(address + '/v1/chat/completions', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', 'copilot-session-token': 'client-token' },
    body: JSON.stringify(chat),
  });
  assert.equal(completion.status, 200);
  assert.equal((await completion.json()).choices[0].message.tool_calls[0].id, 'mock-tool-call');
  const [chatRoute, chatInference] = requests.slice(-2);
  assert.equal(chatRoute.path, '/copilot/auto');
  assert.deepEqual(chatRoute.body, { prompt: 'Use the tool' });
  assert.equal(chatInference.path, '/copilot/v1/chat/completions');
  assert.deepEqual(chatInference.body, { ...chat, model: 'github-picked-model' });

  const input = { model: 'copilot-auto', input: 'another turn', stream: true };
  const response = await responses(address, input);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const events = parseEvents(await response.text());
  assert.equal(events.at(-1).type, 'response.completed');
  assert.equal(events.at(-1).response.model, 'github-picked-model');
  const [responsesRoute, responsesInference] = requests.slice(-2);
  assert.equal(responsesRoute.path, '/copilot/auto');
  assert.deepEqual(responsesRoute.body, { prompt: 'another turn' });
  assert.equal(responsesInference.path, '/copilot/v1/responses');
  assert.deepEqual(responsesInference.body, { ...input, model: 'github-picked-model' });

  for (const { headers } of [chatRoute, responsesRoute]) {
    assert.equal(headers.authorization, `Bearer ${copilotKey}`);
    assert.equal(headers['copilot-session-token'], undefined);
  }
  for (const { headers } of [chatInference, responsesInference]) {
    assert.equal(headers.authorization, `Bearer ${copilotKey}`);
    assert.equal(headers['copilot-session-token'], copilotToken);
  }
  assert.ok(!JSON.stringify(logs).includes(copilotKey));
  assert.ok(!JSON.stringify(logs).includes(copilotToken));
});

test('Copilot Auto stops before inference if routing fails', { timeout: 10_000 }, async (t) => {
  const { address, requests } = await startBridge(t, { copilotEnabled: true });

  const continued = await responses(address, { model: 'copilot-auto', previous_response_id: 'resp_1' });
  assert.equal(continued.status, 400);
  assert.equal((await continued.json()).error.param, 'previous_response_id');
  assert.equal(requests.length, 0);

  const limited = await responses(address, { model: 'copilot-auto', input: 'rate limit' });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '7');
  assert.ok(!(await limited.text()).includes(copilotToken));

  const incomplete = await responses(address, { model: 'copilot-auto', input: 'incomplete' });
  assert.equal(incomplete.status, 502);
  assert.match((await incomplete.json()).error.message, /incomplete model selection/);
  assert.deepEqual(requests.map(({ path }) => path), ['/copilot/auto', '/copilot/auto']);
});

test('Copilot Auto requires configuration and obeys model policy', { timeout: 10_000 }, async (t) => {
  const disabled = await startBridge(t);
  const unavailable = await responses(disabled.address, { model: 'copilot-auto', input: 'hello' });
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).error.type, 'provider_unavailable');
  assert.equal(disabled.requests.length, 0);

  const blocked = await startBridge(t, {
    copilotEnabled: true, env: { OPENCODE_MODELS_BLOCK: 'copilot-*' },
  });
  const catalog = await fetch(blocked.address + '/v1/models', { headers: auth });
  assert.ok(!(await catalog.json()).data.some(({ id }) => id === 'copilot-auto'));
  const denied = await responses(blocked.address, { model: 'copilot-auto', input: 'hello' });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.type, 'model_not_allowed');
  assert.ok(!blocked.requests.some(({ path }) => path.startsWith('/copilot/')));
});

test('upstream failures and access logs share a request ID and omit payloads', { timeout: 10_000 }, async (t) => {
  const { address, logs, records } = await startBridge(t);
  const response = await fetch(address + '/v1/chat/completions', {
    method: 'POST',
    headers: { ...auth, 'x-opencode-session': 'private-session' },
    body: JSON.stringify({ model: 'go-rate-limited', messages: [{ content: 'private-prompt' }] }),
  });
  await response.text();
  const requestId = response.headers.get('x-request-id');
  assert.ok(requestId);
  const access = () => logs.find((row) => row.requestId === requestId && row.event === 'access');
  if (!access()) await once(records, requestId);
  assert.equal(access().level, 'warn');
  assert.equal(access().status, 429);
  assert.equal(access().completed, true);
  assert.ok(access().durationMs >= 0);
  assert.ok(logs.some((row) => row.requestId === requestId && row.operation === 'go.chat'
    && row.status === 429));
  for (const secret of [bridgeKey, goKey, 'private-session', 'private-prompt', 'Go allowance exceeded']) {
    assert.ok(!JSON.stringify(logs).includes(secret));
  }
});

test('Responses API streams events and aggregates non-streaming calls', { timeout: 10_000 }, async (t) => {
  const { address, requests } = await startBridge(t);

  const stream = await responses(address, { model: 'big-pickle', input: 'hello', stream: true });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
  const raw = await stream.text();
  assert.match(raw, /^event: response\.created$/m);
  const events = parseEvents(raw);
  assert.equal(events.at(-1).type, 'response.completed');
  assert.equal(events.at(-1).response.output[0].content[0].text, 'hello');
  assert.ok(events.some((event) => event.type === 'response.output_text.delta' && event.delta === 'hello'));

  const sent = requests.at(-1);
  assert.equal(sent.path, '/responses');
  assert.equal(sent.body.stream, true);
  assert.equal(sent.headers['x-opencode-session'], 'ses_test_static');
  assert.ok(sent.body.tools.some((tool) => tool.type === 'function' && tool.name === 'read'));
  assert.ok(!raw.includes('"name":"read"'));

  const buffered = await responses(address, { model: 'big-pickle', input: 'hello' });
  assert.equal(buffered.status, 200);
  const response = await buffered.json();
  assert.equal(response.object, 'response');
  assert.equal(response.output[0].content[0].text, 'hello');
  assert.deepEqual(response.tools, []);
  assert.equal(requests.at(-1).body.stream, true);

  const limited = await responses(address, { model: 'rate-limited', input: 'hello' });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '5');
  assert.match(await limited.text(), /Go allowance exceeded/);
});

test('Responses API filters the decoy tool but keeps real tool calls', { timeout: 10_000 }, async (t) => {
  const { address } = await startBridge(t);
  const tools = [{
    type: 'function',
    name: 'review',
    description: 'Review a diff',
    parameters: { type: 'object', properties: {} },
  }];

  const completion = await responses(address, {
    model: 'big-pickle', input: 'use real-tool', tools,
  });
  const response = await completion.json();
  assert.equal(response.output.length, 1);
  assert.equal(response.output[0].type, 'function_call');
  assert.equal(response.output[0].name, 'review');
  assert.equal(response.output[0].call_id, 'call_review_0');
  assert.equal(response.output[0].arguments, '{"diff":"x"}');
  assert.deepEqual(response.tools.map((tool) => tool.name), ['review']);

  const suppressed = await responses(address, { model: 'big-pickle', input: 'only-decoy' });
  const suppressedResponse = await suppressed.json();
  assert.equal(suppressedResponse.output.length, 1);
  assert.equal(suppressedResponse.output[0].type, 'message');
  assert.match(suppressedResponse.output[0].content[0].text, /suppressed/);

  const suppressedStream = await responses(address, {
    model: 'big-pickle', input: 'only-decoy', stream: true,
  });
  const suppressedEvents = parseEvents(await suppressedStream.text());
  assert.ok(suppressedEvents.some(
    (event) => event.type === 'response.output_text.delta' && event.delta.includes('suppressed'),
  ));

  const shifted = await responses(address, {
    model: 'big-pickle', input: 'decoy-then-text', stream: true,
  });
  const shiftedEvents = parseEvents(await shifted.text());
  const added = shiftedEvents.filter((event) => event.type === 'response.output_item.added');
  assert.equal(added.length, 1);
  assert.equal(added[0].output_index, 0);
  assert.equal(added[0].item.type, 'message');
  const completed = shiftedEvents.at(-1);
  assert.equal(completed.type, 'response.completed');
  assert.equal(completed.response.output.length, 1);
  assert.equal(completed.response.output[0].content[0].text, 'real answer');
  assert.ok(!JSON.stringify(shiftedEvents).includes('"name":"read"'));
});

test('Go Responses API passes through with native session headers', { timeout: 10_000 }, async (t) => {
  const { address, requests } = await startBridge(t);
  const tools = [{ type: 'function', name: 'review', parameters: { type: 'object', properties: {} } }];

  const stream = await responses(address, {
    model: 'go-kimi-k3', input: 'hello', stream: true, tools,
  }, { session_id: 'codex-thread-1' });
  assert.equal(stream.status, 200);
  assert.match(await stream.text(), /event: response\.completed/);

  const sent = requests.at(-1);
  assert.equal(sent.path, '/go/responses');
  assert.equal(sent.body.model, 'kimi-k3');
  assert.equal(sent.body.stream, true);
  assert.deepEqual(sent.body.tools, tools);
  assert.equal(sent.headers.authorization, `Bearer ${goKey}`);
  assert.equal(sent.headers['x-opencode-session'], 'codex-thread-1');

  const buffered = await responses(address, { model: 'go-kimi-k3', input: 'hello' });
  assert.equal(buffered.status, 200);
  assert.equal((await buffered.json()).object, 'response');
  assert.equal(requests.at(-1).body.stream, undefined);
  assert.equal(requests.at(-1).path, '/go/responses');
});

test('Responses API rejects decision and background requests locally', { timeout: 10_000 }, async (t) => {
  const { address, requests } = await startBridge(t);

  const decision = await responses(address, { model: 'jev-1.13-free', input: 'hello' });
  assert.equal(decision.status, 400);
  assert.match(await decision.text(), /systemone/);

  const background = await responses(address, {
    model: 'big-pickle', input: 'hello', background: true,
  });
  assert.equal(background.status, 400);
  assert.match(await background.text(), /background/);

  assert.equal(requests.length, 0);
});

function chat(address, body) {
  return fetch(address + '/v1/chat/completions', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], ...body }),
  });
}

test('model blocklist hides and rejects matching models', { timeout: 10_000 }, async (t) => {
  const { address, requests } = await startBridge(t, {
    env: { OPENCODE_MODELS_BLOCK: '*claude*' },
  });

  const models = await fetch(address + '/v1/models', { headers: auth });
  assert.deepEqual((await models.json()).data.map((model) => model.id),
    ['big-pickle', 'go-kimi-k3']);

  const blocked = await chat(address, { model: 'claude-opus-4' });
  assert.equal(blocked.status, 403);
  const payload = await blocked.json();
  assert.equal(payload.error.type, 'model_not_allowed');
  assert.equal(payload.error.param, 'model');
  assert.match(payload.error.message, /claude-opus-4/);

  const blockedGo = await responses(address, { model: 'go-claude-sonnet-4', input: 'hi' });
  assert.equal(blockedGo.status, 403);
  assert.match(await blockedGo.text(), /go-claude-sonnet-4/);

  // The policy is local: nothing matching it reaches the upstream at all.
  assert.ok(!requests.some((request) => request.body?.model));
  const allowed = await chat(address, { model: 'big-pickle' });
  assert.equal(allowed.status, 200);
  await allowed.text();
});

test('model allowlist restricts the catalog and non-listed requests', { timeout: 10_000 }, async (t) => {
  const { address } = await startBridge(t, {
    env: { OPENCODE_MODELS_ALLOW: 'big-pickle,go-kimi-*' },
  });

  const models = await fetch(address + '/v1/models', { headers: auth });
  assert.deepEqual((await models.json()).data.map((model) => model.id),
    ['big-pickle', 'go-kimi-k3']);

  const allowed = await chat(address, { model: 'big-pickle' });
  assert.equal(allowed.status, 200);
  await allowed.text();

  const notListed = await chat(address, { model: 'claude-opus-4' });
  assert.equal(notListed.status, 403);
  assert.match(await notListed.text(), /not available through this bridge/);

  // A missing model cannot match an allowlist, so it fails before upstream.
  const missing = await chat(address, {});
  assert.equal(missing.status, 403);
  await missing.text();
});

test('analytics stores request KPIs and serves windowed summaries', { timeout: 10_000 }, async (t) => {
  const { address } = await startBridge(t);

  // Two OpenCode calls with upstream-reported usage: buffered and streamed.
  await (await chat(address, { model: 'big-pickle' })).text();
  await (await chat(address, { model: 'big-pickle', stream: true })).text();
  // A proxied Go call with a non-streamed JSON body and usage.
  await (await chat(address, { model: 'go-kimi-k3' })).text();
  // An upstream failure.
  await (await chat(address, { model: 'go-rate-limited' })).text();
  // A local provider failure (Copilot gateway not configured).
  await (await chat(address, { model: 'copilot-auto' })).text();

  const response = await fetch(address + '/v1/analytics/summary?window=1h', { headers: auth });
  assert.equal(response.status, 200);
  const summary = await response.json();
  assert.equal(summary.windowSeconds, 3600);
  assert.equal(summary.totals.requests, 5);
  assert.equal(summary.totals.successes, 3);
  assert.equal(summary.totals.failures, 2);
  assert.equal(summary.totals.successRate, 0.6);
  assert.equal(summary.totals.inputTokens, 25);
  assert.equal(summary.totals.outputTokens, 18);
  assert.equal(summary.totals.requestsWithUsage, 3);
  assert.ok(summary.totals.avgLatencyMs >= 0);
  assert.ok(summary.totals.p95LatencyMs >= 0);
  assert.ok(summary.totals.avgTtftMs >= 0);
  assert.equal(summary.totals.requestsWithTtft, 2);

  const bigPickle = summary.byModel.find(({ model }) => model === 'big-pickle');
  assert.equal(bigPickle.requests, 2);
  assert.equal(bigPickle.successRate, 1);
  assert.equal(bigPickle.inputTokens, 22);
  assert.equal(bigPickle.outputTokens, 14);
  assert.equal(bigPickle.requestsWithUsage, 2);

  const goModel = summary.byModel.find(({ model }) => model === 'go-kimi-k3');
  assert.equal(goModel.successes, 1);
  assert.equal(goModel.inputTokens, 3);
  assert.equal(goModel.outputTokens, 4);

  const opencode = summary.byProvider.find(({ provider }) => provider === 'opencode');
  assert.equal(opencode.requests, 2);
  assert.equal(opencode.successRate, 1);
  assert.equal(opencode.requestsWithTtft, 2);

  const go = summary.byProvider.find(({ provider }) => provider === 'go');
  assert.equal(go.requests, 2);
  assert.equal(go.successes, 1);
  assert.equal(go.inputTokens, 3);

  const empty = await fetch(
    address + '/v1/analytics/summary?from=2000-01-01T00:00:00Z&to=2000-01-02T00:00:00Z',
    { headers: auth },
  );
  assert.equal(empty.status, 200);
  const emptySummary = await empty.json();
  assert.equal(emptySummary.totals.requests, 0);
  assert.equal(emptySummary.totals.successRate, null);
  assert.equal(emptySummary.totals.avgLatencyMs, null);
  assert.deepEqual(emptySummary.byModel, []);

  const invalid = await fetch(address + '/v1/analytics/summary?window=always', { headers: auth });
  assert.equal(invalid.status, 400);
  assert.match((await invalid.json()).error.message, /window/);

  const huge = await fetch(
    address + '/v1/analytics/summary?window=' + '9'.repeat(400) + 'h',
    { headers: auth },
  );
  assert.equal(huge.status, 400);
  assert.match((await huge.json()).error.message, /too large|positive/);

  const outOfRange = await fetch(
    address + '/v1/analytics/summary?from=9999999999999999',
    { headers: auth },
  );
  assert.equal(outOfRange.status, 400);

  const conflicted = await fetch(
    address + '/v1/analytics/summary?window=1h&from=2000-01-01T00:00:00Z',
    { headers: auth },
  );
  assert.equal(conflicted.status, 400);

  const unauthorized = await fetch(address + '/v1/analytics/summary');
  assert.equal(unauthorized.status, 401);
});

test('analytics can be disabled without affecting inference', { timeout: 10_000 }, async (t) => {
  const { address } = await startBridge(t, { env: { ANALYTICS_ENABLED: 'false' } });

  const completion = await chat(address, { model: 'big-pickle' });
  assert.equal(completion.status, 200);
  await completion.text();

  const summary = await fetch(address + '/v1/analytics/summary', { headers: auth });
  assert.equal(summary.status, 503);
  assert.equal((await summary.json()).error.type, 'analytics_unavailable');
});

test('analytics ignores malformed request bodies', { timeout: 10_000 }, async (t) => {
  const { address } = await startBridge(t);

  async function sendInvalid(path) {
    const response = await fetch(address + path, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: '{"model":',
    });
    await response.text();
    return response.status;
  }

  assert.equal(await sendInvalid('/v1/chat/completions'), 500);
  assert.equal(await sendInvalid('/v1/responses'), 500);
  assert.equal(await sendInvalid('/v1/systemone'), 400);

  const summary = await (await fetch(address + '/v1/analytics/summary?window=1h',
    { headers: auth })).json();
  assert.equal(summary.totals.requests, 0);
  assert.deepEqual(summary.byProvider, []);
});

test('SSE tap drains complete blocks before enforcing its observation cap', async () => {
  const res = new EventEmitter();
  res.headersSent = false;
  res.statusCode = 200;
  res.writableFinished = false;
  const trace = beginRequestTrace(res);

  const usage = 'data: {"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":5}}\n\n';
  const largeEvent = `data: {"choices":[{"delta":{"content":"${'x'.repeat(1024 * 1024)}"}}]}\n\n`;
  const payload = Buffer.from(usage + largeEvent);
  const forwarded = [];
  for await (const chunk of tapSse(Readable.from([payload], { objectMode: false }), res)) {
    forwarded.push(chunk);
  }

  assert.equal(Buffer.concat(forwarded).length, payload.length);
  assert.equal(trace.inputTokens, 4);
  assert.equal(trace.outputTokens, 5);
  assert.equal(trace.usageReported, true);
});

test('analytics storage failure does not prevent startup', { timeout: 10_000 }, async (t) => {
  const { address } = await startBridge(t, {
    env: { ANALYTICS_DB: '/dev/null/analytics.db' },
  });

  const completion = await chat(address, { model: 'big-pickle' });
  assert.equal(completion.status, 200);
  await completion.text();

  const summary = await fetch(address + '/v1/analytics/summary', { headers: auth });
  assert.equal(summary.status, 503);
  assert.equal((await summary.json()).error.type, 'analytics_unavailable');
});

test('analytics captures usage from responses, System One, and proxied streams', { timeout: 10_000 }, async (t) => {
  const { address } = await startBridge(t);

  await (await responses(address, { model: 'big-pickle', input: 'hello', stream: true })).text();
  await (await responses(address, { model: 'big-pickle', input: 'hello' })).text();
  await (await fetch(address + '/v1/systemone', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'jev-1.13-free', state: 'hello', questions: {} }),
  })).text();
  await (await fetch(address + '/v1/chat/completions', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'go-kimi-k3', stream: true }),
  })).text();

  const summary = await (await fetch(address + '/v1/analytics/summary?window=1h', { headers: auth })).json();
  assert.equal(summary.totals.requests, 4);
  assert.equal(summary.totals.successes, 4);
  assert.equal(summary.totals.inputTokens, 30);
  assert.equal(summary.totals.outputTokens, 23);
  assert.equal(summary.totals.requestsWithUsage, 4);
  assert.equal(summary.totals.requestsWithTtft, 3);

  const systemone = summary.byProvider.find(({ provider }) => provider === 'systemone');
  assert.equal(systemone.requests, 1);
  assert.equal(systemone.inputTokens, 9);
  assert.equal(systemone.outputTokens, 2);
  assert.equal(systemone.requestsWithTtft, 0);

  const go = summary.byProvider.find(({ provider }) => provider === 'go');
  assert.equal(go.requests, 1);
  assert.equal(go.inputTokens, 11);
  assert.equal(go.outputTokens, 7);
  assert.equal(go.requestsWithTtft, 1);

  const opencode = summary.byProvider.find(({ provider }) => provider === 'opencode');
  assert.equal(opencode.requests, 2);
  assert.equal(opencode.inputTokens, 10);
  assert.equal(opencode.outputTokens, 14);
  assert.equal(opencode.requestsWithTtft, 2);
});
