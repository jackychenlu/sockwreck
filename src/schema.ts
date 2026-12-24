import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { pointer } from './template.js';
import { UsageError, type Json, type JsonObject } from './types.js';

type Schema = Record<string, any>;
export interface Message { name: string; sample: Json; schema: Schema }

/** Reads the messages a client may send, from AsyncAPI 2/3 or plain JSON Schema. */
export function loadMessages(file: string): Message[] {
  let doc: any;
  try {
    doc = parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new UsageError(`cannot read schema ${file}: ${(e as Error).message}`);
  }
  return readMessages(doc, file);
}

export function readMessages(doc: any, file = 'schema'): Message[] {
  if (!doc || typeof doc !== 'object') throw new UsageError(`${file} is empty`);
  const found: [string, Schema][] = [];
  if (doc.asyncapi) {
    const add = (raw: any, name: string): void => {
      const m = deref(raw, doc);
      if (Array.isArray(m?.oneOf)) return m.oneOf.forEach((x: any, i: number) => add(x, refName(x) ?? `${name}-${i + 1}`));
      if (m?.payload) found.push([m.name ?? refName(raw) ?? name, m.payload.schema ?? m.payload]);
    };
    if (String(doc.asyncapi).startsWith('2')) {
      // In AsyncAPI 2, "publish" is what clients send to the described app.
      for (const [name, ch] of Object.entries<any>(doc.channels ?? {})) if (deref(ch, doc).publish?.message) add(deref(ch, doc).publish.message, name);
    } else {
      // In AsyncAPI 3, "receive" is what the described app takes in.
      for (const [name, rawOp] of Object.entries<any>(doc.operations ?? {})) {
        const op = deref(rawOp, doc);
        if (op.action !== 'receive') continue;
        if (op.messages) op.messages.forEach((m: any) => add(m, refName(m) ?? name));
        else for (const [n, m] of Object.entries<any>(deref(op.channel, doc)?.messages ?? {})) add(m, n);
      }
    }
    if (!found.length) throw new UsageError(`${file} has no messages from client to server (AsyncAPI 2 "publish", or 3 "action: receive")`);
  } else {
    const s = deref(doc, doc);
    const options: any[] | undefined = s.oneOf ?? s.anyOf;
    if (options) options.forEach((o, i) => found.push([refName(o) ?? constName(deref(o, doc)) ?? `message-${i + 1}`, o]));
    else if (s.properties || s.type) found.push([s.title ?? constName(s) ?? 'message', s]);
    else for (const [n, d] of Object.entries<any>(s.$defs ?? s.definitions ?? {})) found.push([n, d]);
    if (!found.length) throw new UsageError(`${file} has no message definitions (use oneOf, $defs, or one object schema)`);
  }
  return found.map(([name, raw]) => {
    const schema = expand(raw, doc, 0);
    return { name, schema, sample: sample(schema) };
  });
}

const refName = (v: any): string | undefined => (typeof v?.$ref === 'string' ? v.$ref.split('/').pop() : undefined);
const constName = (s: Schema): string | undefined => [...Object.values<any>(s?.properties ?? {}), ...(s?.prefixItems ?? [])].find((p) => typeof p?.const === 'string')?.const;

function deref(v: any, doc: any): any {
  for (let hops = 0; typeof v?.$ref === 'string'; hops++) {
    if (!v.$ref.startsWith('#/')) throw new UsageError(`$ref "${v.$ref}" points to another file. Only refs inside the schema file work for now.`);
    const next = pointer(doc, decodeURIComponent(v.$ref.slice(1)));
    if (next === undefined || hops > 50) throw new UsageError(`$ref "${v.$ref}" does not resolve`);
    v = next;
  }
  return v;
}

/** Inlines refs and allOf. Cuts off recursive schemas after a few levels. */
function expand(raw: any, doc: any, depth: number): Schema {
  const s = deref(raw, doc);
  if (!s || typeof s !== 'object' || depth > 6) return {};
  let out: Schema = { ...s };
  for (const part of s.allOf ?? []) {
    const p = expand(part, doc, depth + 1);
    out = { ...p, ...out, properties: { ...p.properties, ...out.properties }, required: [...(p.required ?? []), ...(out.required ?? [])] };
  }
  delete out.allOf;
  if (out.properties) out.properties = Object.fromEntries(Object.entries(out.properties).map(([k, v]) => [k, expand(v, doc, depth + 1)]));
  if (out.prefixItems) out.prefixItems = out.prefixItems.map((x: any) => expand(x, doc, depth + 1));
  if (out.items) out.items = expand(out.items, doc, depth + 1);
  const pick = s.oneOf?.[0] ?? s.anyOf?.[0];
  if (pick) out = { ...out, ...expand(pick, doc, depth + 1) };
  return out;
}

export const typeOf = (s: Schema): string | undefined =>
  (Array.isArray(s.type) ? s.type.find((t: string) => t !== 'null') : s.type) ?? (s.properties ? 'object' : s.items || s.prefixItems ? 'array' : undefined);

/** One plausible valid value. Not a validator: "pattern" is not solved, so give an example for those. */
export function sample(s: Schema): Json {
  if (s.const !== undefined) return s.const;
  if (s.examples?.length) return s.examples[0];
  if (s.example !== undefined) return s.example;
  if (s.default !== undefined) return s.default;
  if (s.enum?.length) return s.enum[0];
  switch (typeOf(s)) {
    case 'object': return Object.fromEntries(Object.entries<Schema>(s.properties ?? {}).map(([k, v]) => [k, sample(v)])) as JsonObject;
    case 'array': if (s.prefixItems) return s.prefixItems.map(sample);
      return Array.from({ length: Math.min(s.minItems ?? 1, 10) }, () => sample(s.items ?? {}));
    case 'integer':
    case 'number': return s.minimum ?? (s.exclusiveMinimum !== undefined ? s.exclusiveMinimum + 1 : Math.min(1, s.maximum ?? 1));
    case 'boolean': return true;
    case 'null': return null;
    default:
      if (s.format === 'uuid') return '$uuid';
      if (s.format === 'date-time') return '2026-01-01T00:00:00Z';
      if (s.format === 'email') return 'test@example.com';
      return 'x'.repeat(Math.max(1, Math.min(s.minLength ?? 1, 1000)));
  }
}
