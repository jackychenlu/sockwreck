import WebSocket from 'ws';
import type { ServerProcess } from './server-process.js';
import { ACK, decode, encode, join, wantsAnswer } from './socketio.js';
import { matches, matchesStart, pointer, Values } from './template.js';
import { type Case, type Config, type Json, type Step, UsageError, type Violation } from './types.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const clip = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n)}… (${s.length} chars)` : s);

interface Frame { text: string; json: unknown; /** The operation this answers, when Socket.IO says so. */ op?: string }
interface Conn {
  as: string; client: string | null; ws: WebSocket; frames: Frame[]; dropped: boolean;
  /** Socket.IO: events that asked for an answer, by their number. */
  asked: Map<number, { event: Json; op?: string }>;
}

export interface Result {
  violation?: Violation;
  transcript: string[];
  serverOutput?: string;
  /** How much the probed value moved. Only set when the case has a once check. */
  moved?: number;
  /** Time from the first operation to its "done" reply. */
  latencyMs?: number;
  /** Private check: did the recipient get the marker? */
  delivered?: boolean;
  bystanderDropped: boolean;
}

export interface Tuning { settleMs: number; watchBystander: boolean }

export const label = (m: Json): string => {
  if (Array.isArray(m) && typeof m[0] === 'string') return clip(m[0], 30);
  if (m && typeof m === 'object' && !Array.isArray(m)) for (const k of ['type', 'event', 'action', 'op', 'kind', 'cmd', 'method', 'name']) if (typeof m[k] === 'string') return m[k] as string;
  return clip(JSON.stringify(m), 30);
};

/** Runs one case once, against fresh ids and fresh accounts, and judges the result. */
export class Attempt {
  private readonly values = new Values();
  private readonly conns: Conn[] = [];
  private readonly log: string[] = [];
  private readonly started = performance.now();
  private lastFrame = performance.now();
  private finished = false;
  private readonly sentOps = new Map<string, number>();
  private readonly ackedOps = new Map<string, number>();

  constructor(private readonly config: Config, private readonly url: URL, private readonly server: ServerProcess, private readonly tuning: Tuning) {}

  async run(c: Case): Promise<Result> {
    const mark = this.server.mark();
    const result: Result = { transcript: this.log, bystanderDropped: false };
    try {
      // A client that takes no part. If the attack cuts it off, that is a bug too.
      // It must not stand in for the recipient, or the recipient is never offline.
      const used = new Set([c.private?.check.recipient, ...c.steps.flatMap((s) => (s.do === 'connect' ? [s.client] : [])), c.once?.check.client]);
      const spare = Object.keys(this.config.clients).find((n) => !used.has(n));
      const bystander = await this.open('bystander', spare ?? null, !!spare, false);
      const before = c.once && (await this.probeValue(c.once.check));
      if (before !== undefined) this.note(`value at ${c.once!.check.probe.value} is ${JSON.stringify(before)}`);

      const dead = await this.play(c);
      let latency: number | undefined;
      if (!dead && c.attack === 'baseline' && c.once) latency = await this.waitForEffect(c.once.check, before);
      if (!dead) await this.settle();
      const alive = dead ?? (await this.checkAlive(c, bystander, result));
      if (alive) {
        await sleep(30); // let the last error lines arrive
        result.serverOutput = this.server.since(mark).slice(-4000);
        result.violation = this.crashed(alive, result.serverOutput, c);
        return result;
      }
      if (c.once) {
        const after = await this.probeValue(c.once.check);
        this.note(`value at ${c.once.check.probe.value} is ${JSON.stringify(after)}`);
        if (typeof before === 'number' && typeof after === 'number') result.moved = after - before;
        result.violation = this.checkOnce(c.once, before, after);
      }
      if (!result.violation && c.private) result.violation = this.checkPrivate(c.private.check, result);
      result.latencyMs = latency;
      return result;
    } finally {
      this.finished = true;
      for (const x of this.conns) x.ws.terminate();
    }
  }

  // --- actions ---

  private note(s: string): void { this.log.push(`${(performance.now() - this.started).toFixed(0).padStart(5)} ms  ${s}`); }

  private async open(as: string, client: string | null, hello: boolean, show = true): Promise<Conn> {
    const cfg = client ? this.config.clients[client]! : { hello: [] };
    const url = new URL(this.url);
    for (const [k, v] of Object.entries(cfg.query ?? {})) url.searchParams.set(k, this.values.fillString(v));
    const headers = Object.fromEntries(Object.entries(cfg.headers ?? {}).map(([k, v]) => [k, this.values.fillString(v)]));
    const ws = new WebSocket(url, cfg.protocols ?? [], { headers, perMessageDeflate: false, followRedirects: false, handshakeTimeout: this.config.timeoutMs });
    const conn: Conn = { as, client, ws, frames: [], dropped: false, asked: new Map() };
    const joined = this.config.socketio && this.join(conn, cfg.auth);
    this.conns.push(conn);
    ws.on('message', (raw) => {
      const frame = this.read(conn, raw.toString());
      if (!frame) return;
      conn.frames.push(frame);
      this.lastFrame = performance.now();
      if (show) this.note(`${as} <- ${clip(this.config.socketio && frame.json !== undefined ? JSON.stringify(frame.json) : frame.text)}`);
    });
    await new Promise<void>((ok, bad) => { ws.once('open', ok); ws.once('error', bad); });
    ws.on('error', () => {});
    const refused = await joined;
    // The bystander may have no account, and then being turned away is fine.
    if (refused !== undefined && client !== null) throw ws.readyState === WebSocket.OPEN ? new UsageError(`client "${client}" was refused: ${refused}`) : new Error(refused);
    if (show) {
      ws.on('close', (code) => { if (!conn.dropped && ws.readyState === WebSocket.CLOSED && !this.finished) this.note(`${as} was disconnected by the server (code ${code})`); });
      this.note(`${as} connects${hello && cfg.hello.length ? ' and logs in' : ''}`);
    }
    if (hello && cfg.hello.length) {
      for (const m of cfg.hello) this.send(conn, m);
      if (cfg.ready !== undefined) {
        if (!(await this.waitFor(conn, this.values.fill(cfg.ready), 0))) {
          throw ws.readyState === WebSocket.OPEN || !this.server.exited
            ? new UsageError(`client "${client}" never got its "ready" reply ${JSON.stringify(cfg.ready)}. It got: ${clip(conn.frames.map((f) => f.text).join(' ') || 'nothing')}${conn.frames[0]?.text.startsWith('0{"sid"') && !this.config.socketio ? '\nThis is a Socket.IO server. Add "protocol: socket.io" to the config.' : ''}`)
            : new Error('server exited');
        }
      } else await sleep(this.tuning.settleMs);
    }
    return conn;
  }

  /** Writes a message the way this server expects it. Returns what to show in the script. */
  private send(conn: Conn, message: Json, op?: string): string {
    const data = this.values.fill(message);
    if (!this.config.socketio) { const text = JSON.stringify(data); conn.ws.send(text); return text; }
    const id = conn.asked.size;
    if (wantsAnswer(data)) conn.asked.set(id, { event: (data as Json[])[0]!, op });
    conn.ws.send(encode(data, this.config.socketio.namespace, id));
    return JSON.stringify(data);
  }

  /** Turns a text frame into something to look at, or into nothing for the plumbing of Socket.IO. */
  private read(conn: Conn, text: string): Frame | undefined {
    if (!this.config.socketio) {
      let json: unknown;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { text, json };
    }
    const p = decode(text, this.config.socketio.namespace);
    if (p.kind === 'ping') { conn.ws.send('3'); return undefined; }
    if (p.kind === 'left') { conn.ws.terminate(); return undefined; }
    if (p.kind === 'event') return { text, json: p.data };
    if (p.kind === 'answer') { const asked = conn.asked.get(p.id ?? -1); return { text, json: [ACK, asked?.event ?? null, ...p.data], op: asked?.op }; }
    return p.kind === 'other' ? { text, json: undefined } : undefined;
  }

  /** Joins the namespace. Resolves to the reason when the server says no. */
  private join(conn: Conn, auth?: Json): Promise<string | undefined> {
    const { namespace } = this.config.socketio!;
    return new Promise((done) => {
      const end = (reason?: string) => { clearTimeout(timer); conn.ws.off('message', look); conn.ws.off('close', gone); done(reason); };
      const gone = () => end('the server closed the connection');
      const look = (raw: WebSocket.RawData) => {
        const p = decode(raw.toString(), namespace);
        if (p.kind === 'open') conn.ws.send(join(namespace, auth === undefined ? undefined : this.values.fill(auth)));
        if (p.kind === 'joined') end();
        if (p.kind === 'refused') end(p.reason);
      };
      const timer = setTimeout(() => end(`no answer within ${this.config.timeoutMs} ms. Is this a Socket.IO server, version 3 or newer?`), this.config.timeoutMs);
      conn.ws.on('message', look);
      conn.ws.on('close', gone);
    });
  }

  /** Is this the reply we wait for? In Socket.IO the last arguments may be left out. */
  private is(got: unknown, want: Json): boolean { return this.config.socketio ? matchesStart(got, want) : matches(got, want); }

  private async waitFor(conn: Conn, want: Json, from: number): Promise<unknown> {
    const end = performance.now() + this.config.timeoutMs;
    while (performance.now() < end) {
      const hit = conn.frames.slice(from).find((f) => this.is(f.json, want));
      if (hit) return hit.json;
      if (conn.ws.readyState !== WebSocket.OPEN) return undefined;
      await sleep(1);
    }
    return undefined;
  }

  private async settle(): Promise<void> {
    const start = performance.now();
    this.lastFrame = Math.max(this.lastFrame, start);
    while (!this.server.exited && performance.now() - this.lastFrame < this.tuning.settleMs && performance.now() - start < this.tuning.settleMs * 10 + 1000) await sleep(2);
  }

  /** Returns a reason when the server could not be reached part way through. */
  private async play(c: Case): Promise<string | undefined> {
    const by = new Map<string, Conn>();
    const done = c.once?.check.done;
    for (const s of c.steps as Step[]) {
      if (s.do === 'wait') { await sleep(s.ms); continue; }
      if (s.do === 'settle') { await this.settle(); continue; }
      if (s.do === 'connect') {
        try {
          const conn = await this.open(s.as, s.client, s.hello);
          by.set(s.as, conn);
          if (done !== undefined) conn.ws.on('message', () => this.collectAcks(conn, done));
        } catch (e) {
          if (e instanceof UsageError && c.attack === 'baseline') throw e;
          return `${s.as} could not connect any more (${(e as Error).message.split('\n')[0]})`;
        }
        continue;
      }
      const conn = by.get(s.as);
      if (!conn || conn.ws.readyState !== WebSocket.OPEN) continue; // the shrinker may remove a connect
      if (s.do === 'drop') {
        // Wait until the bytes are handed over, or we would only test a lost message.
        while (conn.ws.bufferedAmount > 0) await sleep(1);
        conn.dropped = true;
        conn.ws.terminate();
        this.note(`${s.as} loses its connection`);
      } else if (s.do === 'raw') {
        conn.ws.send(s.text ?? Buffer.from(s.base64 ?? '', 'base64'));
        this.note(`${s.as} -> ${s.note}: ${clip(s.text ?? `<binary ${s.base64}>`)}`);
      } else {
        const text = this.send(conn, s.data, s.op);
        if (s.op && !this.sentOps.has(s.op)) this.sentOps.set(s.op, performance.now());
        this.note(`${s.as} -> ${clip(text)}`);
      }
    }
    return undefined;
  }

  /**
   * Only for the normal run: waits as long as it takes for the operation to
   * finish, so that later runs know how patient to be with a slow server.
   */
  private async waitForEffect(check: NonNullable<Case['once']>['check'], before: unknown): Promise<number | undefined> {
    const start = [...this.sentOps.values()][0]!;
    while (performance.now() - start < this.config.timeoutMs) {
      if (check.done !== undefined ? this.ackedOps.size : (await this.probeValue(check)) !== before) return performance.now() - start;
      await sleep(2);
    }
    return undefined;
  }

  private collectAcks(conn: Conn, done: Json): void {
    const last = conn.frames.at(-1);
    for (const op of this.sentOps.keys()) {
      if (this.ackedOps.has(op) || (last?.op !== undefined && last.op !== op)) continue;
      const want = this.values.fill(JSON.parse(JSON.stringify(done).replace(/\$(uuid|int)\b(?!#)/g, `$$$1#${op}`)));
      if (this.is(last?.json, want)) this.ackedOps.set(op, performance.now());
    }
  }

  private async probeValue(check: NonNullable<Case['once']>['check']): Promise<unknown> {
    const conn = await this.open('probe', check.client, true, false);
    const from = conn.frames.length;
    this.send(conn, check.probe.send);
    const got = await this.waitFor(conn, this.values.fill(check.probe.reply), from);
    conn.ws.terminate();
    if (got === undefined) throw new UsageError(`check "${check.name}": the probe got no reply matching ${JSON.stringify(check.probe.reply)}`);
    return pointer(got, check.probe.value);
  }

  // --- the three rules ---

  private async checkAlive(c: Case, bystander: Conn, result: Result): Promise<string | undefined> {
    if (this.server.exited) return `the server process stopped (${this.server.exitText})`;
    const probe = this.config.checks.aliveProbe;
    try {
      // Log in as the client the case used, since that account may be the broken one.
      const name = c.once?.check.client ?? c.steps.find((s) => s.do === 'connect')?.client ?? Object.keys(this.config.clients)[0]!;
      const fresh = await this.open('checker', name, true, false);
      if (probe) {
        const from = fresh.frames.length;
        this.send(fresh, probe.send);
        if ((await this.waitFor(fresh, this.values.fill(probe.reply), from)) === undefined) return 'a new client connects but gets no answer';
      } else {
        const pong = await new Promise<boolean>((ok) => {
          const t = setTimeout(() => ok(false), this.config.timeoutMs);
          fresh.ws.once('pong', () => { clearTimeout(t); ok(true); });
          fresh.ws.ping();
        });
        if (!pong) return 'a new client connects but gets no answer to a ping frame';
      }
      fresh.ws.terminate();
    } catch (e) {
      return this.server.exited ? `the server process stopped (${this.server.exitText})` : `a new client cannot connect or log in (${(e as Error).message.split('\n')[0]})`;
    }
    result.bystanderDropped = bystander.ws.readyState !== WebSocket.OPEN;
    if (result.bystanderDropped && this.tuning.watchBystander) return 'another client that did nothing was disconnected';
    return undefined;
  }

  private crashed(reason: string, output: string, c: Case): Violation {
    const error = output.split('\n').map((l) => l.trim()).find((l) => /\w*(Error|Exception)\b.*:|^panic:|Traceback/.test(l));
    // The same line of code failing in different ways is one bug, so go by the place when there is one.
    const place = output.split('\n').map((l) => l.trim()).find((l) => /^at .*:\d+\)?$/.test(l) && !/node:|node_modules/.test(l)) ?? output.match(/File "[^"]+", line \d+/g)?.at(-1);
    const last = [...c.steps].reverse().find((s) => s.do === 'send' || s.do === 'raw');
    const what = last?.do === 'send' ? label(last.data) : last?.do === 'raw' ? last.note : c.title;
    this.note(`!! ${reason}`);
    return { rule: 'alive', summary: error ? `${reason}: ${clip(error, 160)}` : reason, signature: `alive:${place ? place : error ? error.replace(/\d+/g, 'N') : `${reason.replace(/\d+/g, 'N')}:${what}`}` };
  }

  private checkOnce(o: NonNullable<Case['once']>, before: unknown, after: unknown): Violation | undefined {
    const { check, effect, mode } = o;
    const make = (kind: string, summary: string): Violation => {
      this.note(`!! ${summary}`);
      return { rule: 'once', summary, signature: `once:${kind}:${label(check.message)}` };
    };
    if (typeof before !== 'number' || typeof after !== 'number' || !Number.isFinite(after)) {
      return typeof before === 'number' ? make('broken-value', `the value was ${before} and is now ${JSON.stringify(after) ?? 'missing'}, which is not a number`) : undefined;
    }
    if (effect) {
      const count = (after - before) / effect;
      const whole = Math.abs(count - Math.round(count)) < 1e-6;
      const asked = this.sentOps.size;
      const acked = this.ackedOps.size;
      const went = `the value went from ${before} to ${after}`;
      if (count < -1e-6) return make('wrong-way', `${went}, the opposite of what this operation does`);
      if (mode === 'exact') {
        if (!whole) return make('odd-amount', `${went}, which is not a multiple of ${effect}`);
        const n = Math.round(count);
        if (n > asked) return make('repeated', `asked for ${asked}, but it took effect ${n} times: ${went}`);
        if (n < acked) return make('lost', `the server confirmed ${acked}, but only ${n} took effect: ${went}`);
      }
    }
    if (check.min !== undefined && after < check.min) return make('below-min', `the value fell to ${after}, below the limit of ${check.min}`);
    if (check.max !== undefined && after > check.max) return make('above-max', `the value rose to ${after}, above the limit of ${check.max}`);
    return undefined;
  }

  private checkPrivate(check: NonNullable<Case['private']>['check'], result: Result): Violation | undefined {
    const markers = this.values.canaries();
    const saw = (x: Conn) => x.frames.some((f) => markers.some((m) => f.text.includes(m)));
    result.delivered = this.conns.some((x) => x.client === check.recipient && saw(x));
    // The bystander may be a connection that never logged in. It must not see it either.
    const leak = this.conns.find((x) => (x.client === null || !check.allowed.includes(x.client)) && saw(x));
    if (!leak) return undefined;
    const who = leak.client === null ? 'a connection that never logged in' : leak.client;
    if (leak.as === 'bystander') this.note(`${who} (took no part) <- ${clip(leak.frames.find((f) => markers.some((m) => f.text.includes(m)))!.text)}`);
    const summary = `${who} received a message meant only for ${check.recipient}`;
    this.note(`!! ${summary}`);
    return { rule: 'private', summary, signature: `private:${check.name}` };
  }
}
