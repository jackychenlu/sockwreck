export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type JsonObject = { [k: string]: Json };

export interface Probe { send: Json; reply: Json; value?: string }

export interface ClientConfig {
  query?: Record<string, string>;
  headers?: Record<string, string>;
  protocols?: string[];
  /** Socket.IO only: what io(url, { auth }) would send. */
  auth?: Json;
  hello: Json[];
  ready?: Json;
}

export interface OnceCheck {
  name: string; client: string; message: Json; done?: Json;
  probe: Probe & { value: string }; min?: number; max?: number;
}
export interface PrivateCheck { name: string; client: string; message: Json; recipient: string; allowed: string[] }
export interface Flow { client: string; messages: Json[] }

export interface Config {
  dir: string;
  target: string;
  /** Set for a Socket.IO server. Messages are then lists: [event, ...arguments]. */
  socketio?: { namespace: string };
  server?: { command: string; readyTimeoutMs: number };
  schema?: string;
  clients: Record<string, ClientConfig>;
  checks: { aliveProbe?: Probe; once: OnceCheck[]; private: PrivateCheck[] };
  flows: Flow[];
  settleMs: number;
  timeoutMs: number;
  burst: number;
}

/** One action in a case. Steps with no wait between them run in the same tick. */
export type Step =
  | { do: 'connect'; as: string; client: string; hello: boolean }
  | { do: 'send'; as: string; data: Json; op?: string }
  | { do: 'raw'; as: string; text?: string; base64?: string; note: string }
  | { do: 'drop'; as: string }
  | { do: 'wait'; ms: number }
  | { do: 'settle' };

export type Attack = 'malformed' | 'burst' | 'reorder' | 'drop' | 'multi' | 'baseline';

export interface Case {
  title: string;
  attack: Attack;
  steps: Step[];
  /** Check the once rule. "sanity" only looks for a wrong sign, a broken value and min/max. */
  once?: { check: OnceCheck; effect: number; mode: 'exact' | 'sanity' };
  private?: { check: PrivateCheck };
}

export type Rule = 'alive' | 'once' | 'private';
export interface Violation { rule: Rule; summary: string; signature: string }

export interface Finding {
  violation: Violation;
  attack: Attack;
  title: string;
  steps: Step[];
  originalSteps: number;
  shrunk: boolean;
  reproduced: { hits: number; tries: number };
  alsoSeenIn: number;
  transcript: string[];
  serverOutput?: string;
  case: Case;
}

/** A problem with the setup or the config, not with the server under test. */
export class UsageError extends Error {}
