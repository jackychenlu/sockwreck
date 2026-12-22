import { appendFileSync, closeSync, openSync, readFileSync } from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import { UsageError, type Json } from './types.js';

/** Sits between a client and the server and writes down text messages. Listens on this machine only. */
export async function record(target: URL, port: number, file: string, onMessage: (n: number) => void): Promise<{ port: number; close: () => Promise<void> }> {
  // Traffic can hold tokens and private text, so only the owner may read it.
  closeSync(openSync(file, 'a', 0o600));
  let count = 0;
  const wss = new WebSocketServer({ host: '127.0.0.1', port, perMessageDeflate: false, handleProtocols: (p) => [...p][0] ?? false });
  await new Promise<void>((ok, bad) => { wss.once('listening', ok); wss.once('error', bad); });
  wss.on('connection', (down, req) => {
    const at = new URL(req.url ?? '/', target);
    const url = new URL(target);
    if (at.pathname !== '/') url.pathname = at.pathname;
    if (at.search) url.search = at.search;
    const headers: Record<string, string> = {};
    for (const h of ['authorization', 'cookie', 'origin'] as const) if (req.headers[h]) headers[h] = String(req.headers[h]);
    const up = new WebSocket(url, down.protocol ? [down.protocol] : [], { headers, perMessageDeflate: false });
    const early: [Buffer, boolean][] = [];
    const write = (from: 'client' | 'server', data: Buffer, binary: boolean) => {
      if (binary) return;
      appendFileSync(file, `${JSON.stringify({ from, text: data.toString() })}\n`);
      onMessage(++count);
    };
    down.on('message', (d: Buffer, binary) => { write('client', d, binary); up.readyState === WebSocket.OPEN ? up.send(d, { binary }) : early.push([d, binary]); });
    up.on('open', () => early.forEach(([d, binary]) => up.send(d, { binary })));
    up.on('message', (d: Buffer, binary) => { write('server', d, binary); if (down.readyState === WebSocket.OPEN) down.send(d, { binary }); });
    down.on('close', () => up.terminate());
    up.on('close', () => down.terminate());
    up.on('error', () => down.terminate());
    down.on('error', () => up.terminate());
  });
  const address = wss.address() as { port: number };
  return { port: address.port, close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }) };
}

const NAME_KEYS = ['type', 'event', 'action', 'op', 'kind', 'cmd', 'method'];
type Schema = { type?: string | string[]; const?: string; properties?: Record<string, Schema>; required?: string[]; items?: Schema; format?: string };

const kind = (v: Json) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Describes the shape only. Recorded values never end up in the schema. */
export function shape(values: Json[]): Schema {
  let types = [...new Set(values.map(kind))];
  if (types.includes('number')) types = types.filter((t) => t !== 'integer');
  const out: Schema = { type: types.length === 1 ? types[0] : types };
  const objects = values.filter((v): v is Record<string, Json> => kind(v) === 'object');
  if (objects.length) {
    const keys = [...new Set(objects.flatMap(Object.keys))];
    out.properties = Object.fromEntries(keys.map((k) => [k, shape(objects.filter((o) => Object.hasOwn(o, k)).map((o) => o[k]!))]));
    out.required = keys.filter((k) => objects.every((o) => Object.hasOwn(o, k)));
  }
  const items = values.filter(Array.isArray).flat() as Json[];
  if (items.length) out.items = shape(items);
  const strings = values.filter((v) => typeof v === 'string') as string[];
  if (strings.length === values.length && strings.every((s) => UUID.test(s))) out.format = 'uuid';
  return out;
}

export function infer(file: string): { schema: Json; names: string[]; key: string; skipped: number } {
  let lines: string[];
  try { lines = readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { throw new UsageError(`cannot read ${file}`); }
  const messages: Record<string, Json>[] = [];
  let skipped = 0;
  for (const line of lines) {
    try {
      const { from, text } = JSON.parse(line);
      if (from !== 'client') continue;
      const m = JSON.parse(text);
      if (m && typeof m === 'object' && !Array.isArray(m)) messages.push(m); else skipped++;
    } catch { skipped++; }
  }
  if (!messages.length) throw new UsageError(`${file} has no JSON object messages from a client`);
  const key = NAME_KEYS.find((k) => messages.every((m) => typeof m[k] === 'string'));
  if (!key) throw new UsageError(`cannot tell the message types apart: no field out of ${NAME_KEYS.join(', ')} is in every message. Write the schema by hand for this one.`);
  const names = [...new Set(messages.map((m) => m[key] as string))];
  const oneOf = names.map((n) => {
    const s = shape(messages.filter((m) => m[key] === n));
    s.properties![key] = { const: n };
    return { title: n, ...s };
  });
  return { key, names, skipped, schema: { $schema: 'https://json-schema.org/draft/2020-12/schema', oneOf } as unknown as Json };
}
