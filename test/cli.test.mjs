import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'dist/cli.js');
const dir = () => mkdtempSync(join(tmpdir(), 'sockwreck-'));
const freePort = () => new Promise((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

async function sockwreck(args, cwd) {
  const p = spawn(process.execPath, [cli, ...args], { cwd });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  const [code] = await once(p, 'close');
  return { code, out };
}
async function shop(bugs, port) {
  const p = spawn(process.execPath, [join(root, 'demo/server.mjs'), '--bugs', bugs], { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'ignore'] });
  await once(p.stdout, 'data');
  return p;
}
/** The demo config without "server", so the tool cannot start or restart anything. */
function config(cwd, port, change = (s) => s) {
  const text = readFileSync(join(root, 'demo/sockwreck.yaml'), 'utf8').replace(/^server:\n.*\n/m, '').replace(/^schema:.*\n/m, '').replace('4100', port);
  writeFileSync(join(cwd, 'sockwreck.yaml'), change(text));
}

describe('command line', { concurrency: 4 }, () => {
  test('will not touch another host, also not through the config or a replay', async () => {
    const cwd = dir();
    config(cwd, 1, (s) => s.replace(/ws:.*/, 'ws://example.com/'));
    writeFileSync(join(cwd, 'case.json'), JSON.stringify({ sockwreck: 1, case: { steps: [] } }));
    for (const args of [['run'], ['replay', 'case.json'], ['record', 'ws://example.com/'], ['run', '--allow-host', 'example.com'], ['run', '--i-have-permission']]) {
      const r = await sockwreck(args, cwd);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.out, /not this machine/);
    }
  });

  test('a saved case fails on the broken server and passes on the fixed one', async () => {
    const cwd = dir(), port = await freePort();
    config(cwd, port);
    const broken = await shop('double-charge', port);
    const found = await sockwreck(['run', '--only', 'burst'], cwd);
    assert.equal(found.code, 1, found.out);
    assert.match(found.out, /took effect 2 times/);
    assert.equal((await sockwreck(['replay', 'sockwreck-report/case-1.json'], cwd)).code, 1);
    broken.kill();
    await once(broken, 'close');
    const fixed = await shop('none', port);
    const again = await sockwreck(['replay', 'sockwreck-report/case-1.json'], cwd);
    fixed.kill();
    assert.equal(again.code, 0, again.out);
  });

  test('says so when the server dies and it cannot restart it', async () => {
    const cwd = dir(), port = await freePort();
    config(cwd, port);
    const p = await shop('crash-order', port);
    const r = await sockwreck(['run', '--only', 'reorder'], cwd);
    p.kill();
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /STOPPED EARLY/);
    assert.match(r.out, /not replayed/);
  });

  test('a check that cannot be judged is not a pass', async () => {
    const cwd = dir(), port = await freePort();
    config(cwd, port, (s) => s.replaceAll('item: potion', 'item: nothing').replaceAll('item: sword', 'item: nothing'));
    const p = await shop('none', port);
    const r = await sockwreck(['run', '--only', 'burst'], cwd);
    p.kill();
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /NOT CHECKED/);
  });

  test('will not start a server on a port that is taken', async () => {
    const cwd = dir(), port = await freePort();
    config(cwd, port, (s) => `${s}\nserver: { command: node nothing.js }\n`);
    const p = await shop('none', port);
    const r = await sockwreck(['run'], cwd);
    p.kill();
    assert.equal(r.code, 2);
    assert.match(r.out, /already listening/);
  });

  test('sees a server that hangs instead of crashing', async () => {
    const cwd = dir(), port = await freePort();
    writeFileSync(join(cwd, 'hang.mjs'), `import { WebSocketServer } from ${JSON.stringify(new URL('../node_modules/ws/wrapper.mjs', import.meta.url).href)};
new WebSocketServer({ host: '127.0.0.1', port: process.env.PORT }).on('connection', (s) => s.on('message', (d) => { if (String(d) === '[]') for (;;); s.send('{}'); }));`);
    writeFileSync(join(cwd, 'sockwreck.yaml'), `target: ws://127.0.0.1:${port}\ntimeout_ms: 400\nserver: { command: node hang.mjs }\nclients: { a: {}, b: {} }\n`);
    const r = await sockwreck(['run', '--only', 'malformed'], cwd);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /an empty list: \[\]/);
    assert.match(r.out, /1 problem found/);
  });

  test('sees two confirmed purchases that were charged once', async () => {
    const cwd = dir(), port = await freePort();
    // Reads the balance, waits, then writes back an old value.
    writeFileSync(join(cwd, 'lost.mjs'), `import { WebSocketServer } from ${JSON.stringify(new URL('../node_modules/ws/wrapper.mjs', import.meta.url).href)};
const gold = {};
new WebSocketServer({ host: '127.0.0.1', port: process.env.PORT }).on('connection', (s, req) => { const me = req.url; gold[me] ??= 100; s.on('message', async (d) => {
  let m; try { m = JSON.parse(d); } catch { return; }
  if (m?.op === 'gold') s.send(JSON.stringify({ op: 'gold', n: gold[me] }));
  if (m?.op === 'pay') { const had = gold[me]; await new Promise((r) => setTimeout(r, 5)); gold[me] = had - 1; s.send(JSON.stringify({ op: 'paid', id: m.id })); }
}); });`);
    writeFileSync(join(cwd, 'sockwreck.yaml'), `target: ws://127.0.0.1:${port}\nserver: { command: node lost.mjs }\nclients: { a: { query: { me: a-$run } }, b: {} }
checks: { once: [{ client: a, message: { op: pay, id: $int }, done: { op: paid, id: $int }, probe: { send: { op: gold }, reply: { op: gold }, value: /n } }] }\n`);
    const r = await sockwreck(['run', '--only', 'multi'], cwd);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /the server confirmed 2, but only 1 took effect/);
  });

  test('stops the server it started when interrupted', async () => {
    const cwd = dir(), port = await freePort();
    config(cwd, port, (s) => `${s}\nserver: { command: "node ${join(root, 'demo/server.mjs')} --bugs none" }\n`);
    const p = spawn(process.execPath, [cli, 'run'], { cwd });
    await once(p.stderr, 'data');
    p.kill('SIGINT');
    await once(p, 'close');
    const c = new WebSocket(`ws://127.0.0.1:${port}/`);
    const [e] = await once(c, 'error');
    assert.equal(e.code, 'ECONNREFUSED');
  });

  test('record passes traffic through, and infer describes it without the values', async () => {
    const cwd = dir();
    const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    upstream.on('connection', (s, req) => { s.send(JSON.stringify({ path: req.url })); s.on('message', (d) => s.send(d.toString())); });
    await once(upstream, 'listening');
    const port = await freePort();
    const p = spawn(process.execPath, [cli, 'record', `ws://127.0.0.1:${upstream.address().port}/chat`, '--port', String(port)], { cwd });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    while (!err.includes('Ctrl+C')) await once(p.stderr, 'data');
    const c = new WebSocket(`ws://127.0.0.1:${port}/`);
    const got = [];
    c.on('message', (d) => got.push(d.toString()));
    await once(c, 'open');
    c.send('{"type":"say","text":"my secret","n":1}');
    c.send('{"type":"leave"}');
    while (got.length < 3) await once(c, 'message');
    assert.deepEqual(got, ['{"path":"/chat"}', '{"type":"say","text":"my secret","n":1}', '{"type":"leave"}']);
    c.terminate();
    p.kill('SIGINT');
    await once(p, 'close');
    upstream.close();
    if (process.platform !== 'win32') assert.equal(statSync(join(cwd, 'traffic.jsonl')).mode & 0o777, 0o600);
    assert.equal((await sockwreck(['infer', 'traffic.jsonl'], cwd)).code, 0);
    const schema = JSON.parse(readFileSync(join(cwd, 'messages.schema.json'), 'utf8'));
    assert.deepEqual(schema.oneOf.map((m) => m.title), ['say', 'leave']);
    assert.ok(!JSON.stringify(schema).includes('secret'));
  });

  test('init writes a config that parses, and never overwrites one', async () => {
    const cwd = dir();
    assert.equal((await sockwreck(['init'], cwd)).code, 0);
    assert.equal((await sockwreck(['init'], cwd)).code, 2);
    const r = await sockwreck(['run', '--target', `ws://127.0.0.1:${await freePort()}`], cwd);
    assert.match(r.out, /nothing is listening/);
  });
});
