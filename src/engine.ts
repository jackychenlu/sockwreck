import { aliveBaseline, aliveCases, onceBaseline, onceCases, privateBaseline, privateCases, seeded } from './attacks.js';
import { Attempt, type Result, type Tuning } from './attempt.js';
import { checkTarget, type Permission } from './safety.js';
import { loadMessages, type Message } from './schema.js';
import { portOpen, ServerProcess } from './server-process.js';
import { address } from './socketio.js';
import { shrink } from './shrink.js';
import { type Attack, type Case, type Config, type Finding, UsageError } from './types.js';

export interface Options { permission: Permission; seed: number; repeat: number; only?: Attack[]; log: (line: string) => void }
export interface Report {
  target: string; seed: number; cases: number; attempts: number; seconds: number;
  attacks: Partial<Record<Attack, number>>;
  findings: Finding[];
  /** Checks that could not be judged. A run with these is not a pass. */
  unverified: string[];
  stoppedEarly?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RACY: Attack[] = ['burst', 'multi', 'drop'];
const CONFIRM = 5;

export class Engine {
  readonly url: URL;
  readonly server: ServerProcess;
  private readonly tuning: Tuning;
  private attempts = 0;
  private dirty = false;

  constructor(private readonly config: Config, private readonly opts: Options) {
    this.url = checkTarget(config.socketio ? config.target.replace(/^http/, 'ws') : config.target, opts.permission);
    if (config.socketio) this.url = address(this.url);
    this.server = new ServerProcess(config, this.url);
    this.tuning = { settleMs: config.settleMs, watchBystander: true };
  }

  async start(): Promise<void> {
    if (this.server.managed) await this.server.start();
    else if (!(await portOpen(this.url))) throw new UsageError(`nothing is listening on ${this.url.host}. Start your server first, or add "server.command" to the config.`);
  }
  stop(): Promise<void> { return this.server.stop(); }

  /** Runs a case once, on a server that is known to be up. */
  async attempt(c: Case): Promise<Result> {
    if (this.server.managed) { if (this.dirty || this.server.exited) await this.server.restart(); }
    else if (this.dirty) await this.waitForRecovery();
    this.dirty = false;
    this.attempts++;
    const r = await new Attempt(this.config, this.url, this.server, this.tuning).run(c);
    if (r.violation?.rule === 'alive') this.dirty = true;
    return r;
  }

  private async waitForRecovery(): Promise<void> {
    for (let i = 0; i < 40; i++) { if (await portOpen(this.url)) return; await sleep(250); }
    throw new ServerGone();
  }

  async run(): Promise<Report> {
    const began = performance.now();
    const report: Report = { target: this.url.href, seed: this.opts.seed, cases: 0, attempts: 0, seconds: 0, attacks: {}, findings: [], unverified: [] };
    const messages: Message[] = this.config.schema ? loadMessages(this.config.schema) : [];
    // A schema for Socket.IO usually describes the data only. The message's name is then the event.
    if (this.config.socketio) for (const m of messages) if (!Array.isArray(m.sample)) m.sample = [m.name, m.sample];
    try {
      const cases = await this.plan(messages, report);
      this.opts.log(`${cases.length} cases, seed ${this.opts.seed}`);
      for (const c of cases) {
        report.cases++;
        report.attacks[c.attack] = (report.attacks[c.attack] ?? 0) + 1;
        await this.examine(c, report);
      }
    } catch (e) {
      if (!(e instanceof ServerGone)) throw e;
      report.stoppedEarly = 'The server went down and did not come back within 10 seconds, so the rest was not tested. Add "server.command" to the config and sockwreck will restart it.';
    }
    report.attempts = this.attempts;
    report.seconds = Math.round((performance.now() - began) / 100) / 10;
    return report;
  }

  /** Learns what normal looks like, so the config does not have to spell it out. */
  private async plan(messages: Message[], report: Report): Promise<Case[]> {
    const { checks } = this.config;
    const first = await this.attempt(aliveBaseline(this.config));
    if (first.violation && !first.bystanderDropped) throw new UsageError(`the server fails before any attack: ${first.violation.summary}`);
    if (first.bystanderDropped) this.tuning.watchBystander = false;

    const out: Case[] = [];
    for (const check of checks.once) {
      const r = await this.attempt(onceBaseline(check));
      if (r.violation) throw new UsageError(`check "${check.name}" already fails with one normal request: ${r.violation.summary}`);
      if (!r.moved) { report.unverified.push(`"${check.name}": one normal request did not change ${check.probe.value}, so repeats cannot be counted.`); continue; }
      if (check.done !== undefined && r.latencyMs === undefined) { report.unverified.push(`"${check.name}": no reply matched "done", so it was not tested.`); continue; }
      // Slow servers need a longer quiet period before we look at the result.
      this.tuning.settleMs = Math.max(this.tuning.settleMs, Math.ceil((r.latencyMs ?? 0) * 3 + 30));
      out.push(...onceCases(check, r.moved, this.config));
    }
    for (const check of checks.private) {
      const r = await this.attempt(privateBaseline(check, this.config));
      if (!r.delivered && !r.violation) { report.unverified.push(`"${check.name}": the recipient never got the message in a normal run, so a leak cannot be judged.`); continue; }
      out.push(privateBaseline(check, this.config), ...privateCases(check, this.config));
    }
    out.push(...aliveCases(this.config, messages, this.server.managed ? 12 : 1, seeded(this.opts.seed)));
    return this.opts.only ? out.filter((c) => this.opts.only!.includes(c.attack)) : out;
  }

  private async examine(c: Case, report: Report): Promise<void> {
    let current = c;
    for (let round = 0; round < 5; round++) {
      const tries = RACY.includes(c.attack) ? this.opts.repeat : 1;
      let hit: Result | undefined;
      for (let i = 0; i < tries && !hit; i++) { const r = await this.attempt(current); if (r.violation) hit = r; }
      if (!hit) return;

      const v = hit.violation!;
      const known = report.findings.find((f) => f.violation.signature === v.signature);
      const canShrink = this.server.managed || v.rule !== 'alive';
      if (known && c.attack !== 'malformed') { known.alsoSeenIn++; return; }
      const small = canShrink ? await shrink(current, v, (x) => this.attempt(x), tries) : current;

      if (known) known.alsoSeenIn++;
      else {
        const f = await this.confirm(c, small, hit, canShrink);
        report.findings.push(f);
        this.opts.log(`FOUND  ${f.violation.summary}`);
      }
      // One batch can hold several different bugs. Take this one out and look again.
      if (c.attack !== 'malformed' || c.once || !canShrink) return;
      const culprits = new Set(small.steps.flatMap((s) => ('as' in s ? [s.as] : [])));
      const rest = current.steps.filter((s) => !('as' in s) || !culprits.has(s.as));
      if (!rest.length || rest.length === current.steps.length) return;
      current = { ...c, steps: rest };
    }
  }

  private async confirm(original: Case, small: Case, hit: Result, canRepeat: boolean): Promise<Finding> {
    let shown = hit, hits = 0;
    const tries = canRepeat ? CONFIRM : 0;
    for (let i = 0; i < tries; i++) {
      const r = await this.attempt(small);
      if (r.violation?.signature === hit.violation!.signature) { hits++; shown = r; }
    }
    return {
      violation: shown.violation!, attack: original.attack, title: original.title, steps: small.steps, case: small,
      originalSteps: original.steps.length, shrunk: small.steps.length < original.steps.length || small !== original,
      reproduced: { hits, tries }, alsoSeenIn: 0, transcript: shown.transcript,
      serverOutput: shown.violation!.rule === 'alive' ? shown.serverOutput : undefined,
    };
  }
}

class ServerGone extends Error {}
