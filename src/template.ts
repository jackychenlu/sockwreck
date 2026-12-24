import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { Json } from './types.js';

// $run            a new string for every try, for fresh accounts
// $uuid $int      an id for one logical operation; copies of it share the id
// $canary         a secret marker the private check looks for
// "$uuid#op2" is the same thing, bound to one operation. Only case files use it.
const TOKEN = /\$(run|uuid|int|canary)(?:#([\w-]+))?/g;

const map = (v: Json, f: (s: string) => Json): Json => {
  if (typeof v === 'string') return f(v);
  if (Array.isArray(v)) return v.map((x) => map(x, f));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, map(x, f)]));
  return v;
};

/** Ties the ids in a message to one logical operation. */
export const bind = (v: Json, op: string): Json =>
  map(v, (s) => s.replace(TOKEN, (all, kind, tag) => (tag || kind === 'run' ? all : `$${kind}#${op}`)));

export const hasId = (v: Json): boolean => /\$(uuid|int)\b/.test(JSON.stringify(v));
export const hasCanary = (v: Json): boolean => /\$canary\b/.test(JSON.stringify(v));

/** The values one try uses. Replaying a case makes a new set. */
export class Values {
  private readonly made = new Map<string, string>();
  readonly run = randomBytes(4).toString('hex');

  private get(kind: string, tag = ''): string {
    if (kind === 'run') return this.run;
    const key = `${kind}#${tag}`;
    let v = this.made.get(key);
    if (v === undefined) {
      v = kind === 'uuid' ? randomUUID() : kind === 'int' ? String(randomInt(1, 2 ** 31)) : `swk${randomBytes(8).toString('hex')}`;
      this.made.set(key, v);
    }
    return v;
  }

  fill(v: Json): Json {
    return map(v, (s) => {
      const whole = /^\$int(?:#([\w-]+))?$/.exec(s);
      if (whole) return Number(this.get('int', whole[1]));
      return s.replace(TOKEN, (_, kind, tag) => this.get(kind, tag));
    });
  }

  fillString(s: string): string {
    return String(this.fill(s));
  }

  canaries(): string[] {
    return [...this.made].filter(([k]) => k.startsWith('canary#')).map(([, v]) => v);
  }
}

/** True when every field in "want" is in "got" with the same value. */
export function matches(got: unknown, want: Json): boolean {
  if (Array.isArray(want)) return Array.isArray(got) && want.length === got.length && want.every((w, i) => matches(got[i], w));
  if (want && typeof want === 'object') {
    return !!got && typeof got === 'object' && Object.entries(want).every(([k, w]) => Object.hasOwn(got, k) && matches((got as Record<string, unknown>)[k], w));
  }
  return got === want;
}

/** Like matches, but a list may be longer than what was asked for. */
export const matchesStart = (got: unknown, want: Json): boolean =>
  Array.isArray(want) ? Array.isArray(got) && want.every((w, i) => matches(got[i], w)) : matches(got, want);

export function pointer(v: unknown, path: string): unknown {
  let cur = v;
  for (const part of path.split('/').slice(1)) {
    if (cur === null || typeof cur !== 'object') return undefined;
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    cur = Object.hasOwn(cur, key) ? (cur as Record<string, unknown>)[key] : undefined;
  }
  return cur;
}
