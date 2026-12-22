import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import { UsageError, type Config } from './types.js';

export const portOpen = (url: URL): Promise<boolean> =>
  new Promise((done) => {
    const port = Number(url.port || (url.protocol === 'wss:' ? 443 : 80));
    const s = connect({ port, host: url.hostname.replace(/^\[|\]$/g, '') });
    const end = (ok: boolean) => { s.destroy(); done(ok); };
    s.setTimeout(1000, () => end(false));
    s.once('connect', () => end(true));
    s.once('error', () => end(false));
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Starts, watches and restarts the server under test, when the config has a command for it. */
export class ServerProcess {
  private child?: ChildProcess;
  private output = '';
  restarts = 0;

  constructor(private readonly config: Config, private readonly url: URL) {}

  get managed(): boolean { return !!this.config.server; }
  get exited(): boolean { return this.managed && (!this.child || this.child.exitCode !== null || this.child.signalCode !== null); }
  get exitText(): string { return this.child?.signalCode ? `signal ${this.child.signalCode}` : `exit code ${this.child?.exitCode}`; }

  mark(): number { return this.output.length; }
  since(mark: number): string { return this.output.slice(mark); }

  async start(): Promise<void> {
    const cfg = this.config.server!;
    // Without this check we could end up attacking whatever already runs there.
    if (await portOpen(this.url)) throw new UsageError(`something is already listening on ${this.url.host}. Stop it, or remove "server" from the config to test it as it is.`);
    const child = spawn(cfg.command, {
      cwd: this.config.dir, shell: true, detached: process.platform !== 'win32',
      env: { ...process.env, PORT: this.url.port || '80' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    const keep = (d: Buffer) => { this.output += d.toString(); };
    child.stdout!.on('data', keep);
    child.stderr!.on('data', keep);
    const deadline = Date.now() + cfg.readyTimeoutMs;
    while (!(await portOpen(this.url))) {
      if (this.exited) throw new UsageError(`the server stopped while starting (${this.exitText}):\n${this.output.slice(-1500)}`);
      if (Date.now() > deadline) { await this.stop(); throw new UsageError(`the server did not open ${this.url.host} within ${cfg.readyTimeoutMs} ms:\n${this.output.slice(-1500)}`); }
      await sleep(15);
    }
  }

  async restart(): Promise<void> { await this.stop(); this.restarts++; await this.start(); }

  async stop(): Promise<void> {
    const c = this.child;
    if (!c?.pid) return;
    this.signal(c.pid, 'SIGTERM');
    const wait = async (ms: number) => {
      const end = Date.now() + ms;
      while (Date.now() < end && (!this.exited || (await portOpen(this.url)))) await sleep(15);
    };
    await wait(2000);
    if (!this.exited || (await portOpen(this.url))) { this.signal(c.pid, 'SIGKILL'); await wait(2000); }
  }

  /** The command runs in a shell, so signal the whole group it started, and only that. */
  private signal(pid: number, sig: NodeJS.Signals): void {
    if (process.platform === 'win32') { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); return; }
    try { process.kill(-pid, sig); } catch { /* already gone */ }
  }
}
