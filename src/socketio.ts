import type { Json } from './types.js';

// Socket.IO 3 and 4 put two layers around a message. "42" is an event, "43" the
// answer to one, and "2" a heartbeat. Here an event is written as the list that
// emit() takes: [buy, { item: potion }]. With $ack at the end it asks for an
// answer, which comes back as [$ack, buy, ...answer].
export const ACK = '$ack';

export type Packet =
  | { kind: 'open' | 'ping' | 'joined' | 'left' | 'other' }
  | { kind: 'refused'; reason: string }
  | { kind: 'event' | 'answer'; id?: number; data: Json[] };

/** Reads one text frame. Anything that is not for this namespace is "other". */
export function decode(text: string, namespace: string): Packet {
  if (text[0] === '0') return { kind: 'open' };
  if (text[0] === '2') return { kind: 'ping' };
  const m = /^4([0-6])(?:\d+-)?(\/[^,]*(?:,|$))?(\d+)?([[{"][^]*)?$/.exec(text);
  if (!m || (m[2]?.replace(/,$/, '') ?? '/') !== namespace) return { kind: 'other' };
  const id = m[3] === undefined ? undefined : Number(m[3]);
  let data: any;
  try { data = m[4] === undefined ? undefined : JSON.parse(m[4]); } catch { return { kind: 'other' }; }
  switch (m[1]) {
    case '0': return { kind: 'joined' };
    case '1': return { kind: 'left' };
    case '4': return { kind: 'refused', reason: typeof data === 'string' ? data : String(data?.message ?? 'no reason given') };
    case '2': case '5': return Array.isArray(data) ? { kind: 'event', id, data } : { kind: 'other' };
    default: return Array.isArray(data) ? { kind: 'answer', id, data } : { kind: 'other' };
  }
}

/** How a frame names its namespace. */
export const prefix = (namespace: string) => (namespace === '/' ? '' : `${namespace},`);
export const join = (namespace: string, auth?: Json): string => `40${prefix(namespace)}${auth === undefined ? '' : JSON.stringify(auth)}`;
export const wantsAnswer = (message: Json): boolean => Array.isArray(message) && message.at(-1) === ACK;
export const encode = (message: Json, namespace: string, id: number): string =>
  `42${prefix(namespace)}${wantsAnswer(message) ? id : ''}${JSON.stringify(wantsAnswer(message) ? (message as Json[]).slice(0, -1) : message)}`;

/** The address a Socket.IO client would open. Accepts the http:// form people know from io(). */
export function address(url: URL): URL {
  const u = new URL(url);
  if (u.pathname === '/') u.pathname = '/socket.io/';
  u.searchParams.set('EIO', '4');
  u.searchParams.set('transport', 'websocket');
  return u;
}
