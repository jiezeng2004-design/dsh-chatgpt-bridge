import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { startHttpServer } from '../../lib/http.js';

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };
const token = 'test-mcp-token';
const initialize = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
});
const ping = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' });

async function start(t, authMode = 'none', createServer = () => new McpServer({ name: 'test', version: '1' })) {
  const handle = await startHttpServer(createServer, { host: '127.0.0.1', port: 0, authMode, authToken: token }, silentLog);
  t.after(() => handle.close());
  return handle;
}

function call(handle, { method = 'POST', headers, body = initialize, setHost = true } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(handle.url, {
      method,
      setHost,
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('MCP test request timed out')));
    req.end(method === 'POST' ? body : undefined);
  });
}

function assertNoCors(response) {
  assert.ok(Object.keys(response.headers).every((header) => !header.startsWith('access-control-')));
}

async function createSession(handle) {
  const response = await call(handle);
  assert.equal(response.status, 200, response.body);
  assert.ok(response.headers['mcp-session-id']);
  return response.headers['mcp-session-id'];
}

function pingSession(handle, sessionId) {
  return call(handle, { headers: { 'mcp-session-id': sessionId }, body: ping });
}

test('unauthenticated MCP denies non-loopback authorities and browser origins before allocating sessions', async (t) => {
  const handle = await start(t, 'none', () => { assert.fail('rejected requests must not allocate a session'); });
  const missingHost = await call(handle, { setHost: false });
  // Node can reject a missing HTTP/1.1 Host before the bridge handler runs.
  assert.ok([400, 403].includes(missingHost.status), missingHost.status);
  assertNoCors(missingHost);
  for (const options of [
    { setHost: false, headers: { host: '' } },
    { headers: { host: 'rebound.example:1234' } },
    { headers: { host: 'localhost.example:1234' } },
    { headers: { host: '[::1]invalid' } },
    { headers: { origin: 'https://outside.example' } },
    { headers: { origin: 'null' } },
    { headers: { origin: '' } },
    { method: 'OPTIONS', headers: { origin: 'https://outside.example' } },
  ]) {
    const response = await call(handle, options);
    assert.equal(response.status, 403, JSON.stringify(options));
    assertNoCors(response);
  }
});

test('unauthenticated MCP accepts loopback authorities with or without a loopback origin', async (t) => {
  const handle = await start(t);
  for (const headers of [
    { host: '127.0.0.1' },
    { host: 'LOCALHOST:1234', origin: 'http://127.0.0.1:5678' },
    { host: '[::1]', origin: 'https://localhost' },
    { host: '[::1]:1234', origin: 'http://[::1]:5678' },
  ]) {
    const response = await call(handle, { headers });
    assert.equal(response.status, 200, JSON.stringify(headers));
    assertNoCors(response);
  }
});

test('token MCP accepts a tunnel Host with a valid bearer and emits no browser CORS headers', async (t) => {
  const handle = await start(t, 'token');
  const headers = { host: 'tunnel.example', origin: 'https://outside.example' };
  const denied = await call(handle, { headers });
  assert.equal(denied.status, 401);
  assertNoCors(denied);
  const allowed = await call(handle, { headers: { ...headers, authorization: `Bearer ${token}` } });
  assert.equal(allowed.status, 200, allowed.body);
  assertNoCors(allowed);
  const preflight = await call(handle, { method: 'OPTIONS', headers });
  assert.equal(preflight.status, 204);
  assertNoCors(preflight);
});

test('malformed MCP JSON yields a JSON-RPC parse error on fresh and existing sessions', async (t) => {
  let created = 0;
  const handle = await start(t, 'none', () => {
    created += 1;
    return new McpServer({ name: 'test', version: '1' });
  });
  const sessionId = await createSession(handle);
  for (const options of [{ body: '{broken' }, { body: '' }, { body: ' ', headers: { 'mcp-session-id': sessionId } }]) {
    const response = await call(handle, options);
    assert.equal(response.status, 400);
    assert.match(response.headers['content-type'], /^application\/json/);
    assert.deepEqual(JSON.parse(response.body), {
      jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null,
    });
  }
  assert.equal(created, 1);
  assert.equal((await pingSession(handle, sessionId)).status, 200);
});

test('the unrefed interval sweeps idle sessions below capacity and is cleared at close', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const setInterval = t.mock.method(globalThis, 'setInterval');
  const clearInterval = t.mock.method(globalThis, 'clearInterval');
  const handle = await startHttpServer(
    () => new McpServer({ name: 'test', version: '1' }),
    { host: '127.0.0.1', port: 0, authMode: 'none', authToken: '' },
    silentLog,
  );
  const timer = setInterval.mock.calls[0].result;
  try {
    assert.equal(timer.hasRef(), false);
    const idle = await createSession(handle);
    now += 29 * 60 * 1000;
    const active = await createSession(handle);
    now += 60 * 1000;
    // Fire the actual interval callback without waiting for the wall clock.
    setInterval.mock.calls[0].arguments[0]();
    assert.equal((await pingSession(handle, idle)).status, 404);
    assert.equal((await pingSession(handle, active)).status, 200);
  } finally {
    await handle.close();
  }
  assert.ok(clearInterval.mock.calls.some(({ arguments: args }) => args[0] === timer));
});

test('MCP overflow evicts the least recently active session even when timestamps tie', async (t) => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const handle = await start(t);
  const first = await createSession(handle);
  const second = await createSession(handle);
  for (let index = 2; index < 128; index += 1) await createSession(handle);

  assert.equal((await pingSession(handle, first)).status, 200);
  const newest = await createSession(handle);
  assert.equal((await pingSession(handle, second)).status, 404);
  assert.equal((await pingSession(handle, first)).status, 200);
  assert.equal((await pingSession(handle, newest)).status, 200);
});
