import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse } from 'yaml';
import { MAX_BURST } from './safety.js';
import { hasCanary } from './template.js';
import { UsageError, type ClientConfig, type Config, type Flow, type Json, type OnceCheck, type PrivateCheck, type Probe } from './types.js';

type Raw = Record<string, any>;

const fail = (where: string, why: string): never => {
  throw new UsageError(`config: ${where} ${why}`);
};

/** Rejects unknown keys, so a typo cannot silently switch a check off. */
function object(v: unknown, where: string, keys: string[], required: string[] = []): Raw {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return fail(where, 'must be a mapping');
  for (const k of Object.keys(v)) if (!keys.includes(k)) fail(`${where}.${k}`, `is not a known setting (known: ${keys.join(', ')})`);
  for (const k of required) if ((v as Raw)[k] === undefined) fail(`${where}.${k}`, 'is missing');
  return v as Raw;
}
const list = (v: unknown, where: string): any[] => (v === undefined ? [] : Array.isArray(v) ? v : fail(where, 'must be a list'));
const text = (v: unknown, where: string): string => (typeof v === 'string' && v ? v : fail(where, 'must be text'));
const number = (v: unknown, where: string, min: number, max = Infinity): number =>
  typeof v === 'number' && v >= min && v <= max ? v : fail(where, `must be a number from ${min}${max === Infinity ? ' up' : ` to ${max}`}`);

function probe(v: unknown, where: string, needsValue: boolean): Probe {
  const o = object(v, where, ['send', 'reply', 'value'], needsValue ? ['send', 'reply', 'value'] : ['send', 'reply']);
  if (o.value !== undefined && !String(o.value).startsWith('/')) fail(`${where}.value`, 'must be a JSON pointer such as /amount');
  return { send: o.send as Json, reply: o.reply as Json, value: o.value };
}

export function parseConfig(source: string, dir: string): Config {
  let doc: unknown;
  try {
    doc = parse(source);
  } catch (e) {
    throw new UsageError(`config is not valid YAML or JSON: ${(e as Error).message}`);
  }
  const root = object(doc, 'file', ['target', 'server', 'schema', 'clients', 'checks', 'flows', 'settle_ms', 'timeout_ms', 'burst'], ['target', 'clients']);

  const clients: Record<string, ClientConfig> = {};
  for (const [name, v] of Object.entries(object(root.clients, 'clients', Object.keys(root.clients ?? {})))) {
    const c = object(v ?? {}, `clients.${name}`, ['query', 'headers', 'protocols', 'hello', 'ready']);
    clients[name] = { query: c.query, headers: c.headers, protocols: c.protocols, hello: list(c.hello, `clients.${name}.hello`), ready: c.ready };
  }
  if (!Object.keys(clients).length) fail('clients', 'needs at least one client');
  const client = (v: unknown, where: string): string => {
    const name = text(v, where);
    return clients[name] ? name : fail(where, `names "${name}", which is not in clients`);
  };

  const checks = object(root.checks ?? {}, 'checks', ['alive', 'once', 'private']);
  const alive = checks.alive === undefined ? {} : object(checks.alive, 'checks.alive', ['probe']);

  const once = list(checks.once, 'checks.once').map((v, i): OnceCheck => {
    const w = `checks.once[${i}]`;
    const o = object(v, w, ['name', 'client', 'message', 'done', 'probe', 'min', 'max'], ['client', 'message', 'probe']);
    return {
      name: o.name ?? `once #${i + 1}`, client: client(o.client, `${w}.client`), message: o.message, done: o.done,
      probe: probe(o.probe, `${w}.probe`, true) as OnceCheck['probe'],
      min: o.min === undefined ? undefined : number(o.min, `${w}.min`, -Infinity),
      max: o.max === undefined ? undefined : number(o.max, `${w}.max`, -Infinity),
    };
  });

  const priv = list(checks.private, 'checks.private').map((v, i): PrivateCheck => {
    const w = `checks.private[${i}]`;
    const o = object(v, w, ['name', 'client', 'message', 'recipient', 'allowed'], ['client', 'message', 'recipient']);
    if (!hasCanary(o.message)) fail(`${w}.message`, 'must contain $canary, the marker the check looks for');
    const from = client(o.client, `${w}.client`);
    const to = client(o.recipient, `${w}.recipient`);
    const allowed = [...new Set([from, to, ...list(o.allowed, `${w}.allowed`).map((a) => client(a, `${w}.allowed`))])];
    if (Object.keys(clients).every((c) => allowed.includes(c))) fail(w, 'needs one more client in clients that must not see the message');
    return { name: o.name ?? `private #${i + 1}`, client: from, message: o.message, recipient: to, allowed };
  });

  const flows = list(root.flows, 'flows').map((v, i): Flow => {
    const o = object(v, `flows[${i}]`, ['client', 'messages'], ['client', 'messages']);
    return { client: client(o.client, `flows[${i}].client`), messages: list(o.messages, `flows[${i}].messages`) };
  });

  let server: Config['server'];
  if (root.server !== undefined) {
    const s = object(root.server, 'server', ['command', 'ready_timeout_ms'], ['command']);
    server = { command: text(s.command, 'server.command'), readyTimeoutMs: number(s.ready_timeout_ms ?? 15000, 'server.ready_timeout_ms', 100) };
  }

  return {
    dir, target: text(root.target, 'target'), server, clients, flows,
    schema: root.schema === undefined ? undefined : resolve(dir, text(root.schema, 'schema')),
    checks: { aliveProbe: alive.probe === undefined ? undefined : probe(alive.probe, 'checks.alive.probe', false), once, private: priv },
    settleMs: number(root.settle_ms ?? 80, 'settle_ms', 0, 60000),
    timeoutMs: number(root.timeout_ms ?? 3000, 'timeout_ms', 50, 600000),
    burst: number(root.burst ?? 5, 'burst', 2, MAX_BURST),
  };
}

export function loadConfig(file: string): Config {
  let source: string;
  try {
    source = readFileSync(file, 'utf8');
  } catch {
    throw new UsageError(`cannot read config ${file}. Run "sockwreck init" to make one.`);
  }
  return parseConfig(source, dirname(resolve(file)));
}
