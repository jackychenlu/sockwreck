import type { Message } from './schema.js';
import { prefix } from './socketio.js';
import { bind, hasId, matches } from './template.js';
import type { Case, Config, Json, JsonObject, OnceCheck, PrivateCheck, Step } from './types.js';
import { label } from './attempt.js';

export type Random = () => number;
/** mulberry32: small seeded generator, so a seed always gives the same cases. */
export const seeded = (seed: number): Random => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const shuffle = <T>(xs: T[], r: Random): T[] => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j]!, a[i]!]; }
  return a;
};

const on = (as: string, client = as.split('#')[0]!, hello = true): Step => ({ do: 'connect', as, client, hello });
const send = (as: string, data: Json, op?: string): Step => ({ do: 'send', as, data: bind(data, op ?? 'x'), ...(op ? { op } : {}) });

export const onceBaseline = (check: OnceCheck): Case => ({
  title: `${check.name}: once, normally`, attack: 'baseline',
  steps: [on(check.client), send(check.client, check.message, 'op1')], once: { check, effect: 0, mode: 'sanity' },
});
export const privateBaseline = (check: PrivateCheck, config: Config): Case => ({
  title: `${check.name}: normally`, attack: 'baseline',
  steps: [...Object.keys(config.clients).map((c) => on(c)), send(check.client, check.message, 'op1')], private: { check },
});
export const aliveBaseline = (config: Config): Case => ({ title: 'connect', attack: 'baseline', steps: Object.keys(config.clients).slice(0, -1).map((c) => on(c)) });

export function onceCases(check: OnceCheck, effect: number, config: Config): Case[] {
  const a = check.client, one = `${a}#1`, two = `${a}#2`;
  const out: Case[] = [];
  const add = (attack: Case['attack'], title: string, steps: Step[], mode: 'exact' | 'sanity' = 'exact') =>
    out.push({ title: `${check.name}: ${title}`, attack, steps, once: { check, effect, mode } });
  const m = check.message;
  const many = Array.from({ length: config.burst }, (_, i) => `op${i + 1}`);

  if (hasId(m)) {
    add('burst', `same request ${config.burst} times at once`, [on(one, a), ...many.map(() => send(one, m, 'op1'))]);
    add('multi', 'same request from two connections at once', [on(one, a), on(two, a), send(one, m, 'op1'), send(two, m, 'op1')]);
    for (const ms of [0, 3, 15]) {
      add('drop', `connection lost ${ms} ms after sending, then sent again`, [on(one, a), send(one, m, 'op1'), ...(ms ? [{ do: 'wait', ms } as Step] : []), { do: 'drop', as: one }, on(two, a), send(two, m, 'op1')]);
    }
    const hello = config.clients[a]!.hello;
    if (hello.length) add('reorder', 'sent before login, then again after it', [on(one, a, false), send(one, m, 'op1'), ...hello.map((h) => send(one, h)), { do: 'settle' }, send(one, m, 'op1')]);
  } else {
    add('drop', 'connection lost right after sending', [on(one, a), send(one, m, 'op1'), { do: 'drop', as: one }]);
  }
  add('burst', `${config.burst} different requests at once`, [on(one, a), ...many.map((op) => send(one, m, op))]);
  add('multi', 'two different requests from two connections at once', [on(one, a), on(two, a), send(one, m, 'op1'), send(two, m, 'op2')]);

  for (const { note, data } of mutate(m).filter((x) => x.kind === 'number')) add('malformed', note, [on(one, a), { do: 'send', as: one, data: bind(data!, 'op1'), op: 'op1' }], 'sanity');
  return out;
}

export function privateCases(check: PrivateCheck, config: Config): Case[] {
  const from = check.client, to = check.recipient;
  const outsiders = Object.keys(config.clients).filter((c) => !check.allowed.includes(c));
  const eve = outsiders[0]!;
  const rest = Object.keys(config.clients).filter((c) => c !== to).map((c) => on(c));
  const all = [on(to), ...rest];
  const dm = (op = 'op1') => send(from, check.message, op);
  const noise = config.checks.aliveProbe ? [send(eve, config.checks.aliveProbe.send)] : [];
  const out: Case[] = [];
  const add = (attack: Case['attack'], title: string, steps: Step[]) => out.push({ title: `${check.name}: ${title}`, attack, steps, private: { check } });

  add('drop', 'recipient lost its connection a moment ago', [...all, { do: 'drop', as: to }, { do: 'wait', ms: 25 }, dm()]);
  add('drop', 'recipient loses its connection at that moment', [...all, dm(), { do: 'drop', as: to }]);
  add('drop', 'recipient never came online', [...rest, dm()]);
  add('drop', 'recipient leaves, an outsider takes the free slot', [on(to), on(from), { do: 'drop', as: to }, on(eve), dm()]);
  add('burst', `${config.burst} messages at once`, [...all, ...Array.from({ length: config.burst }, (_, i) => dm(`op${i + 1}`))]);
  add('multi', 'an outsider is busy at the same moment', [...all, ...noise, dm(), ...noise]);
  add('reorder', 'an outsider connects but has not logged in', [on(to), on(from), on(eve, eve, false), dm()]);
  add('reorder', 'an outsider joins right after', [on(to), on(from), dm(), on(eve)]);
  return out;
}

export interface Mutant { note: string; kind: 'type' | 'missing' | 'number' | 'text' | 'raw'; data?: Json; text?: string; base64?: string }

const kindOf = (v: Json) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/** Breaks one thing at a time in a message that is known to be good. */
export function mutate(message: Json): Mutant[] {
  const out: Mutant[] = [];
  const visit = (v: Json, path: string, put: (x: Json | undefined) => Json): void => {
    if (path) {
      out.push({ note: `${path} missing`, kind: 'missing', data: put(undefined) });
      for (const bad of [null, 12345, true, 'text', [], {}] as Json[]) if (kindOf(bad) !== kindOf(v)) out.push({ note: `${path} is ${JSON.stringify(bad)}`, kind: 'type', data: put(bad) });
      if (typeof v === 'number') for (const n of [-1, 0, 0.5, 1e308, -9007199254740993]) if (n !== v) out.push({ note: `${path} is ${n}`, kind: 'number', data: put(n) });
      if (typeof v === 'string') for (const [n, s] of [['empty', ''], ['10,000 characters', 'A'.repeat(10000)], ['a null byte', '\u0000'], ['"__proto__"', '__proto__'], ['half an emoji', '\ud83d']] as const) out.push({ note: `${path} is ${n}`, kind: 'text', data: put(s) });
    }
    if (path.split('.').length > 4) return;
    if (Array.isArray(v)) v.slice(0, 2).forEach((x, i) => visit(x, `${path}[${i}]`, (y) => put(y === undefined ? v.filter((_, j) => j !== i) : v.map((z, j) => (j === i ? y : z)))));
    else if (v && typeof v === 'object') for (const k of Object.keys(v)) visit(v[k]!, path ? `${path}.${k}` : k, (y) => { const c: JsonObject = { ...v }; if (y === undefined) delete c[k]; else c[k] = y; return put(c); });
  };
  visit(message, '', (x) => x ?? null);
  return out;
}

export const RAW: Mutant[] = [
  { note: 'empty text', kind: 'raw', text: '' },
  { note: 'cut-off JSON', kind: 'raw', text: '{"type":' },
  { note: 'JSON null', kind: 'raw', text: 'null' },
  { note: 'a bare number', kind: 'raw', text: '1' },
  { note: 'a bare string', kind: 'raw', text: '"x"' },
  { note: 'an empty list', kind: 'raw', text: '[]' },
  { note: 'an empty object', kind: 'raw', text: '{}' },
  { note: 'a __proto__ key', kind: 'raw', text: '{"__proto__":{"admin":true},"type":"__proto__"}' },
  { note: '5,000 nested lists', kind: 'raw', text: '['.repeat(5000) + ']'.repeat(5000) },
  { note: 'binary data', kind: 'raw', base64: '/wD+gICA' },
];

/** The same idea one layer lower: frames that no Socket.IO client would send, to the namespace under test. */
export const rawSocketIo = (namespace: string): Mutant[] => {
  const ns = prefix(namespace);
  return [
    { note: 'empty text', kind: 'raw', text: '' },
    { note: 'an unknown packet type', kind: 'raw', text: '9' },
    { note: 'an event without a name', kind: 'raw', text: `42${ns}[]` },
    { note: 'an event that is an object', kind: 'raw', text: `42${ns}{"type":"x"}` },
    { note: 'a cut-off event', kind: 'raw', text: `42${ns}["x"` },
    { note: 'an event named "disconnect"', kind: 'raw', text: `42${ns}["disconnect"]` },
    { note: 'an event with a number for a name', kind: 'raw', text: `42${ns}[1]` },
    { note: 'a __proto__ key', kind: 'raw', text: `42${ns}["__proto__",{"__proto__":{"admin":true}}]` },
    { note: 'an answer nobody asked for', kind: 'raw', text: `43${ns}999999["x"]` },
    { note: 'a namespace that does not exist', kind: 'raw', text: '42/nowhere,["x"]' },
    { note: 'a binary event without its data', kind: 'raw', text: `451-${ns}["x",{"_placeholder":true,"num":7}]` },
    { note: '5,000 nested lists', kind: 'raw', text: `42${ns}["x",${'['.repeat(5000)}${']'.repeat(5000)}]` },
    { note: 'binary data', kind: 'raw', base64: '/wD+gICA' },
  ];
};

/** Every message we know. A message from the config wins over one made up from the schema. */
export function knownMessages(config: Config, schema: Message[]): { name: string; client: string; message: Json }[] {
  const first = Object.keys(config.clients)[0]!;
  const real: { client: string; message: Json }[] = [
    ...config.checks.once.flatMap((c) => [{ client: c.client, message: c.message }, { client: c.client, message: c.probe.send }]),
    ...config.checks.private.map((c) => ({ client: c.client, message: c.message })),
    ...config.flows.flatMap((f) => f.messages.map((message) => ({ client: f.client, message }))),
    ...(config.checks.aliveProbe ? [{ client: first, message: config.checks.aliveProbe.send }] : []),
    ...Object.entries(config.clients).flatMap(([client, c]) => c.hello.map((message) => ({ client, message }))),
  ];
  const out = new Map<string, { name: string; client: string; message: Json }>();
  for (const s of schema) {
    if (Array.isArray(s.sample)) {
      const hit = real.find((r) => label(r.message) === label(s.sample));
      out.set(label(s.sample), { name: s.name, client: hit?.client ?? first, message: hit?.message ?? s.sample });
      continue;
    }
    const consts = Object.fromEntries(Object.entries<any>(s.schema.properties ?? {}).filter(([, p]) => p?.const !== undefined).map(([k, p]) => [k, p.const])) as JsonObject;
    const hit = Object.keys(consts).length ? real.find((r) => matches(r.message, consts)) : undefined;
    const message = hit && s.sample && typeof s.sample === 'object' && !Array.isArray(s.sample) ? { ...s.sample, ...(hit.message as JsonObject) } : s.sample;
    out.set(label(message), { name: s.name, client: hit?.client ?? first, message });
  }
  for (const r of real) if (!out.has(label(r.message))) out.set(label(r.message), { name: label(r.message), ...r });
  return [...out.values()];
}

/** Cases that only ask "is the server still fine?". Malformed messages are sent in batches. */
export function aliveCases(config: Config, schema: Message[], batch: number, random: Random): Case[] {
  const out: Case[] = [];
  const known = knownMessages(config, schema);
  const client = known[0]?.client ?? Object.keys(config.clients)[0]!;
  const batches = (name: string, who: string, mutants: Mutant[]) => {
    for (let i = 0; i < mutants.length; i += batch) {
      const steps = mutants.slice(i, i + batch).flatMap((m, j): Step[] => {
        const as = `${who}#${j + 1}`;
        return [on(as, who), m.data !== undefined ? { do: 'send', as, data: bind(m.data, `m${j}`) } : { do: 'raw', as, note: m.note, text: m.text, base64: m.base64 }];
      });
      out.push({ title: batch === 1 ? `${name}: ${mutants[i]!.note}` : `${name}: broken messages ${i + 1} to ${Math.min(i + batch, mutants.length)}`, attack: 'malformed', steps });
    }
  };
  batches('any message', client, config.socketio ? rawSocketIo(config.socketio.namespace) : RAW);
  for (const k of known) batches(k.name, k.client, mutate(k.message));

  for (const k of known) {
    out.push({ title: `${k.name}: ${config.burst} times at once`, attack: 'burst', steps: [on(k.client), ...Array.from({ length: config.burst }, (_, i) => send(k.client, k.message, `op${i}`))] });
    out.push({ title: `${k.name}: connection lost right after sending`, attack: 'drop', steps: [on(k.client), send(k.client, k.message), { do: 'drop', as: k.client }] });
    out.push({ title: `${k.name}: sent before login`, attack: 'reorder', steps: [on(k.client, k.client, false), send(k.client, k.message)] });
    out.push({ title: `${k.name}: from two connections at once`, attack: 'multi', steps: [on(`${k.client}#1`), on(`${k.client}#2`), send(`${k.client}#1`, k.message, 'op1'), send(`${k.client}#2`, k.message, 'op2')] });
  }
  for (const [i, f] of config.flows.entries()) {
    const c = f.client;
    const name = `flow ${i + 1}`;
    const add = (title: string, messages: Json[], hello = true) => out.push({ title: `${name}: ${title}`, attack: 'reorder', steps: [on(c, c, hello), ...messages.map((m) => send(c, m))] });
    f.messages.forEach((m, j) => { if (f.messages.length > 1) add(`without ${label(m)}`, f.messages.filter((_, x) => x !== j)); });
    add('backwards', [...f.messages].reverse());
    add('every message twice', f.messages.flatMap((m) => [m, m]));
    for (let s = 1; s <= 5; s++) add(`shuffled, try ${s}`, shuffle([...config.clients[c]!.hello, ...f.messages, ...f.messages], random), false);
  }
  return out;
}
