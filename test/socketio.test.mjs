// Runs the attacks against a real Socket.IO server: a namespace, a login in the handshake, and answers to events.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';
import { parseConfig } from '../dist/config.js';
import { Engine } from '../dist/engine.js';
import { rawSocketIo } from '../dist/attacks.js';
import { decode, encode } from '../dist/socketio.js';
import { readMessages } from '../dist/schema.js';

const here = dirname(fileURLToPath(import.meta.url));
const freePort = () => new Promise((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
const CONFIG = (port, bugs = '') => `
target: http://127.0.0.1:${port}
protocol: socket.io
namespace: /shop
server: { command: '"${process.execPath}" socketio-server.mjs ${bugs}' }
clients:
  alice: { auth: { user: alice-$run } }
  bob: { auth: { user: bob-$run } }
  eve: { auth: { user: eve-$run } }
checks:
  alive:
    probe: { send: [gold, $ack], reply: [$ack, gold] }
  once:
    - client: alice
      message: [buy, { item: potion, id: $uuid }, $ack]
      done: [$ack, buy, { ok: true }]
      probe: { send: [gold, $ack], reply: [$ack, gold], value: /2/gold }
      min: 0
  private:
    - client: alice
      recipient: bob
      message: [dm, { to: bob-$run, text: $canary }]
`;
async function run(bugs, change = (s) => s) {
  const engine = new Engine(parseConfig(change(CONFIG(await freePort(), bugs)), here), { permission: { allowHosts: [], authorized: false }, seed: 1, repeat: 3, log: () => {} });
  try { await engine.start(); return await engine.run(); } finally { await engine.stop(); }
}

describe('Socket.IO', { concurrency: 6 }, () => {
  for (const [bug, signature, maxSteps] of [['double-charge', /^once:repeated:buy$/, 3], ['leak', /^private:/, 3], ['crash', /^alive:at .*socketio-server\.mjs/, 2]]) {
    test(`finds ${bug} and nothing else`, async () => {
      const r = await run(bug);
      assert.deepEqual(r.findings.map((f) => signature.test(f.violation.signature)), [true], JSON.stringify(r.findings.map((f) => [f.violation, f.transcript])));
      assert.ok(r.findings[0].steps.length <= maxSteps, JSON.stringify(r.findings[0].steps));
      assert.ok(r.findings[0].reproduced.hits >= 4);
      assert.deepEqual(r.unverified, []);
      if (bug === 'double-charge') assert.match(r.findings[0].transcript.join('\n'), /alice#1 <- \["\$ack","buy",\{"ok":true\}\]/);
    });
  }
  test('passes the fixed server', async () => {
    const r = await run('');
    assert.deepEqual([r.findings, r.unverified, r.stoppedEarly], [[], [], undefined]);
    assert.ok(r.cases >= 40, `${r.cases}`);
  });
  test('says why when a login is refused, or the namespace is wrong', async () => {
    await assert.rejects(run('', (s) => s.replace('auth: { user: alice-$run }', 'auth: {}')), /client "alice" was refused: who are you\?/);
    await assert.rejects(run('', (s) => s.replace('namespace: /shop', 'namespace: /shoop')), /Invalid namespace/);
  });
  test('without "protocol", it says what is missing', async () => {
    const cwd = here, port = await freePort();
    const p = spawn(process.execPath, [join(here, 'socketio-server.mjs')], { env: { ...process.env, PORT: String(port) } });
    const config = parseConfig(`target: ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket\ntimeout_ms: 300\nclients: { a: { hello: [{ type: login }], ready: { type: welcome } }, b: {} }`, cwd);
    const engine = new Engine(config, { permission: { allowHosts: [], authorized: false }, seed: 1, repeat: 1, log: () => {} });
    try {
      for (let i = 0; i < 100; i++) { try { await engine.start(); break; } catch { await new Promise((r) => setTimeout(r, 50)); } }
      await assert.rejects(engine.run(), /This is a Socket\.IO server/);
    } finally { p.kill(); }
  });
});

test('settings that make no sense together are refused', () => {
  const base = CONFIG(1);
  for (const [from, to, why] of [
    ['protocol: socket.io', 'protocol: socketio', /websocket or socket\.io/], ['protocol: socket.io\n', '', /namespace needs/],
    ['namespace: /shop', 'namespace: shop', /start with \//], ['send: [gold, $ack]', 'send: { type: gold }', /list that starts with the event name/],
    ['[buy, { item: potion, id: $uuid }, $ack]', '[buy, $ack, 1]', /only at the end/],
  ]) assert.throws(() => parseConfig(base.replace(from, to), here), why);
});

test('broken frames go to the namespace under test', () => {
  const at = (ns) => new Map(rawSocketIo(ns).map((m) => [m.note, m.text]));
  assert.equal(at('/').get('an event without a name'), '42[]');
  assert.equal(at('/shop').get('an event without a name'), '42/shop,[]');
  assert.deepEqual(decode(at('/shop').get('an answer nobody asked for'), '/shop'), { kind: 'answer', id: 999999, data: ['x'] });
  assert.equal(decode(at('/shop').get('a binary event without its data'), '/shop').kind, 'event');
  assert.equal(at('/shop').get('a namespace that does not exist'), '42/nowhere,["x"]');
});

test('reads and writes frames', () => {
  assert.equal(encode(['a', { b: 1 }, '$ack'], '/', 7), '427["a",{"b":1}]');
  assert.equal(encode(['a'], '/x', 7), '42/x,["a"]');
  assert.deepEqual(decode('42/x,12["a",1]', '/x'), { kind: 'event', id: 12, data: ['a', 1] });
  assert.deepEqual(decode('4312["ok"]', '/'), { kind: 'answer', id: 12, data: ['ok'] });
  assert.deepEqual(decode('44{"message":"no"}', '/'), { kind: 'refused', reason: 'no' });
  assert.deepEqual(decode('451-["a",{"_placeholder":true,"num":0}]', '/').kind, 'event');
  for (const odd of ['42/x,["a"]', '42{}', '42["a"', '', '9', '4']) assert.equal(decode(odd, '/').kind, 'other', odd);
  assert.equal(decode('40{"sid":"x"}', '/').kind, 'joined');
  assert.equal(decode('40/x,{"sid":"x"}', '/x').kind, 'joined');
});

test('records a real Socket.IO client and describes its events without the values', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'sockwreck-')), port = await freePort(), proxy = await freePort();
  const server = spawn(process.execPath, [join(here, 'socketio-server.mjs')], { env: { ...process.env, PORT: String(port) } });
  const cli = join(here, '../dist/cli.js');
  const p = spawn(process.execPath, [cli, 'record', `ws://127.0.0.1:${port}/`, '--port', String(proxy)], { cwd });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  while (!err.includes('Ctrl+C')) await once(p.stderr, 'data');
  const socket = io(`http://127.0.0.1:${proxy}/shop`, { transports: ['websocket'], auth: { user: 'my-name' }, reconnectionDelay: 50 });
  try {
    await new Promise((ok) => socket.once('connect', ok));
    assert.deepEqual(await socket.emitWithAck('buy', { item: 'potion', id: 'my-secret' }), { ok: true });
    socket.emit('dm', { to: 'x', text: 'my-secret' });
    assert.deepEqual(await socket.emitWithAck('gold'), { gold: 90 });
  } finally { socket.close(); p.kill('SIGINT'); await once(p, 'close'); server.kill(); }
  const inferred = spawn(process.execPath, [cli, 'infer', 'traffic.jsonl'], { cwd });
  assert.equal((await once(inferred, 'close'))[0], 0);
  const text = readFileSync(join(cwd, 'messages.schema.json'), 'utf8');
  assert.doesNotMatch(text, /my-/);
  assert.deepEqual(readMessages(JSON.parse(text)).map((m) => m.sample), [['buy', { item: 'x', id: 'x' }, '$ack'], ['dm', { to: 'x', text: 'x' }], ['gold', '$ack']]);
});
