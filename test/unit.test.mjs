import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mutate, seeded } from '../dist/attacks.js';
import { parseConfig } from '../dist/config.js';
import { shape } from '../dist/record.js';
import { checkTarget, isLoopback } from '../dist/safety.js';
import { readMessages } from '../dist/schema.js';
import { bind, hasId, matches, pointer, Values } from '../dist/template.js';

const no = { allowHosts: [], authorized: false };

test('only this machine is allowed by default', () => {
  for (const h of ['localhost', '127.0.0.1', '127.8.8.8', '[::1]']) assert.ok(isLoopback(h), h);
  for (const h of ['example.com', '10.0.0.5', '192.168.1.2', '0.0.0.0', 'localhost.example.com', '127.0.0.1.example.com', '[::2]']) assert.ok(!isLoopback(h), h);
  assert.ok(checkTarget('ws://localhost:1/', no));
  assert.throws(() => checkTarget('http://localhost/', no), /ws:\/\//);
  assert.throws(() => checkTarget('nonsense', no), /not a URL/);
});

test('another host needs both the exact name and the statement', () => {
  const url = 'wss://staging.example.com/ws';
  assert.throws(() => checkTarget(url, no), /--i-have-permission/);
  assert.throws(() => checkTarget(url, { allowHosts: ['staging.example.com'], authorized: false }));
  assert.throws(() => checkTarget(url, { allowHosts: [], authorized: true }));
  assert.throws(() => checkTarget(url, { allowHosts: ['example.com'], authorized: true }));
  assert.ok(checkTarget(url, { allowHosts: ['Staging.example.com'], authorized: true }));
});

test('ids are shared inside one operation and differ between operations and tries', () => {
  const v = new Values();
  const m = { id: '$uuid', n: '$int', who: 'a-$run' };
  const a = v.fill(bind(m, 'op1')), again = v.fill(bind(m, 'op1')), b = v.fill(bind(m, 'op2'));
  assert.deepEqual(a, again);
  assert.notEqual(a.id, b.id);
  assert.equal(typeof a.n, 'number');
  assert.equal(a.who, b.who);
  assert.notEqual(new Values().fill(bind(m, 'op1')).id, a.id);
  assert.ok(hasId(m) && !hasId({ x: '$run' }));
});

test('matching and pointers do not follow inherited properties', () => {
  assert.ok(matches({ a: 1, b: { c: 2, d: 3 } }, { b: { c: 2 } }));
  assert.ok(!matches({ a: 1 }, { a: '1' }));
  assert.ok(!matches({}, { toString: {} }));
  assert.equal(pointer({ a: { 'x/y': 5 } }, '/a/x~1y'), 5);
  assert.equal(pointer({}, '/constructor'), undefined);
});

test('config typos are errors, not silently ignored checks', () => {
  const base = 'target: ws://localhost:1\nclients: { a: {}, b: {}, c: {} }\n';
  assert.equal(parseConfig(base, '.').burst, 5);
  assert.throws(() => parseConfig(`${base}check: {}`, '.'), /check is not a known setting/);
  assert.throws(() => parseConfig(`${base}checks: { once: [{ client: zed, message: {}, probe: { send: {}, reply: {}, value: /x } }] }`, '.'), /zed/);
  assert.throws(() => parseConfig(`${base}checks: { private: [{ client: a, recipient: b, message: { t: hi } }] }`, '.'), /\$canary/);
  assert.throws(() => parseConfig('target: ws://localhost:1\nclients: { a: {}, b: {} }\nchecks: { private: [{ client: a, recipient: b, message: { t: $canary } }] }', '.'), /one more client/);
  assert.throws(() => parseConfig(`${base}burst: 5000`, '.'), /burst/);
});

test('reads client messages from AsyncAPI 2, AsyncAPI 3 and JSON Schema', () => {
  const payload = { type: 'object', properties: { type: { const: 'buy' }, n: { type: 'integer', minimum: 3 }, id: { type: 'string', format: 'uuid' } } };
  const want = [{ name: 'buy', sample: { type: 'buy', n: 3, id: '$uuid' } }];
  const seen = (doc) => readMessages(doc).map(({ name, sample }) => ({ name, sample }));
  const components = { messages: { buy: { payload }, sold: { payload: {} } } };
  const ref = (n) => ({ $ref: `#/components/messages/${n}` });
  assert.deepEqual(seen({ asyncapi: '2.6.0', channels: { '/': { publish: { message: { oneOf: [ref('buy')] } }, subscribe: { message: ref('sold') } } }, components }), want);
  assert.deepEqual(seen({
    asyncapi: '3.0.0', components, channels: { c: { messages: { buy: ref('buy'), sold: ref('sold') } } },
    operations: { in: { action: 'receive', channel: { $ref: '#/channels/c' }, messages: [{ $ref: '#/channels/c/messages/buy' }] }, out: { action: 'send', channel: { $ref: '#/channels/c' } } },
  }), want);
  assert.deepEqual(seen({ oneOf: [{ $ref: '#/$defs/buy' }], $defs: { buy: payload } }), want);
  assert.throws(() => readMessages({ oneOf: [{ $ref: 'other.json' }] }), /another file/);
});

test('a recursive schema ends', () => {
  const [m] = readMessages({ $defs: { node: { type: 'object', properties: { child: { $ref: '#/$defs/node' } } } } });
  assert.ok(m.sample.child);
});

test('each mutant changes the message, and the original stays as it was', () => {
  const m = { type: 'buy', n: 1, list: [{ x: 'y' }] };
  const copy = structuredClone(m);
  const all = mutate(m);
  assert.deepEqual(m, copy);
  for (const x of all) assert.notDeepEqual(x.data, m, x.note);
  assert.ok(all.some((x) => x.data.n === -1));
  assert.ok(all.some((x) => x.data.list?.[0]?.x === null));
});

test('the same seed gives the same numbers', () => {
  const [a, b, c] = [seeded(7), seeded(7), seeded(8)].map((r) => [r(), r(), r()]);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test('an inferred shape holds no recorded values', () => {
  const s = shape([{ user: 'secret-name', n: 1 }, { user: 'other', n: 1.5, note: null }]);
  assert.deepEqual(s.required, ['user', 'n']);
  assert.equal(s.properties.n.type, 'number');
  assert.ok(!JSON.stringify(s).includes('secret'));
});
