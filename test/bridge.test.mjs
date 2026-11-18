import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bridgeKey = 'test-bridge-key';
const goKey = 'test-go-key';
const serverPath = fileURLToPath(new URL('../src/server.mjs', import.meta.url));

test('the bridge refuses to start without a client API key', async () => {
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, BRIDGE_API_KEY: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let error = '';
  child.stderr.on('data', (chunk) => { error += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  assert.match(error, /BRIDGE_API_KEY is required/);
});

async function startBridge(t, { goEnabled = true } = {}) {
  const requests = [];
  const mock = createServer(async (req, res) => {
    let content = '';
    for await (const chunk of req) content += chunk;
    const body = content ? JSON.parse(content) : null;
    requests.push({ path: req.url, headers: req.headers, body });
    if (req.url === '/go/models') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ data: [{ id: 'kimi-k3' }] }));
    }
    if (req.url === '/models') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'big-pickle' }, { id: 'jev-free' }] }));
    }
    if (body.model === 'rate-limited') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '5' });
      return res.end('{"error":{"message":"Go allowance exceeded"}}');
    }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n');
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { tool_calls: [{ id: 'mock-tool-call' }] } }] }));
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
      OPENCODE_GO_BASE_URL: `${upstream}/go`,
      OPENCODE_GO_MODELS_URL: `${upstream}/go/models`,
      OPENCODE_MODELS_URL: `${upstream}/models`,
      OPENCODE_MODELS_EXCLUDE: 'jev-*',
      HOST: '127.0.0.1',
      PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());
  const address = await new Promise((resolve, reject) => {
    let output = '';
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`Bridge exited with code ${code}`)));
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match = /bridge listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
      if (match) resolve(match[1]);
    });
  });
  return { address, requests };
}

const auth = { authorization: `Bearer ${bridgeKey}` };

test('authentication, Go discovery, and chat pass-through', { timeout: 10_000 }, async (t) => {
  const { address, requests } = await startBridge(t);
  assert.equal((await fetch(address + '/health')).status, 200);
  for (const [path, method] of [
    ['/v1/models', 'GET'],
    ['/v1/chat/completions', 'POST'],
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
  assert.deepEqual((await models.json()).data.map((model) => model.id), ['big-pickle', 'go-kimi-k3']);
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
