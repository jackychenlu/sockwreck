#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig, parseConfig } from './config.js';
import { Engine } from './engine.js';
import { infer, record } from './record.js';
import { loadCase, save, toText } from './report.js';
import { checkTarget, type Permission } from './safety.js';
import { type Attack, UsageError } from './types.js';

const HELP = `sockwreck: break your own WebSocket server before your users do

  sockwreck demo [--fixed]           try it on a bundled server that has bugs
  sockwreck init                     write a starter sockwreck.yaml
  sockwreck run                      attack the server in sockwreck.yaml
  sockwreck replay <case.json>       run one saved case again
  sockwreck record <ws-url>          save real traffic through a local proxy
  sockwreck infer <traffic.jsonl>    turn that traffic into a message schema

Options
  -c, --config <file>     config file (default sockwreck.yaml)
  -o, --out <path>        report folder, or output file for record and infer
      --target <ws-url>   use this address instead of the one in the config
      --only <list>       only these attacks: malformed,burst,reorder,drop,multi
      --seed <n>          choose the shuffles (default 1)
      --repeat <n>        tries for each timing case (default 3)
      --port <n>          port for record (default 4199)
      --allow-host <h>    allow a host that is not this machine
      --i-have-permission you own that host or may test it
  -h, --help  -v, --version

Exit code: 0 nothing found, 1 problems found, 2 could not test everything.
Only test servers you own or have permission to test.`;

const STARTER = `# See the README for every setting.
target: ws://127.0.0.1:8080/

# For a Socket.IO server, add these. Messages are then lists: [buy, { item: potion }].
# protocol: socket.io
# namespace: /

# Optional: AsyncAPI 2/3 or JSON Schema. "sockwreck record" and "infer" can make one.
# schema: ./messages.schema.json

# Optional: lets sockwreck restart the server after a crash.
# This command is run in a shell, so only use config files you trust.
# server:
#   command: npm start

# $run is different on every try. Use it to get a fresh account each time.
clients:
  alice:
    hello: [{ type: login, user: alice-$run }]
    ready: { type: welcome }
  bob:
    hello: [{ type: login, user: bob-$run }]
    ready: { type: welcome }
  eve:
    hello: [{ type: login, user: eve-$run }]
    ready: { type: welcome }

checks:
  alive:
    probe: { send: { type: ping }, reply: { type: pong } }
  # An operation that must count once per $uuid, and where to read the result.
  once:
    - client: alice
      message: { type: buy, item: potion, requestId: $uuid }
      done: { type: bought, requestId: $uuid }
      probe: { send: { type: balance }, reply: { type: balance }, value: /amount }
      min: 0
  # A message only the sender and the recipient may see. $canary marks it.
  private:
    - client: alice
      recipient: bob
      message: { type: dm, to: bob-$run, text: $canary }
`;

const ATTACKS: Attack[] = ['malformed', 'burst', 'reorder', 'drop', 'multi'];
const log = (s: string) => console.error(s);
const whole = (v: string | undefined, name: string, fallback: number, min: number, max: number): number => {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`${name} must be a whole number from ${min} to ${max}`);
  return n;
};
const freePort = (): Promise<number> => new Promise((ok, bad) => {
  const s = createServer();
  s.once('error', bad);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => ok(port)); });
});

async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true,
      options: {
        config: { type: 'string', short: 'c' }, out: { type: 'string', short: 'o' }, target: { type: 'string' }, only: { type: 'string' },
        seed: { type: 'string' }, repeat: { type: 'string' }, port: { type: 'string' }, fixed: { type: 'boolean' },
        'allow-host': { type: 'string', multiple: true }, 'i-have-permission': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (e) {
    throw new UsageError(`${(e as Error).message}\nRun "sockwreck --help".`);
  }
  const { values: o, positionals: [command, arg] } = parsed;
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  if (o.version) { console.log(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version); return 0; }
  if (o.help || !command) { console.log(HELP); return o.help ? 0 : 2; }
  const permission: Permission = { allowHosts: o['allow-host'] ?? [], authorized: !!o['i-have-permission'] };

  if (command === 'init') {
    const file = o.config ?? 'sockwreck.yaml';
    if (existsSync(file)) throw new UsageError(`${file} already exists`);
    writeFileSync(file, STARTER);
    console.log(`Wrote ${file}. Change it to match your messages, then run "sockwreck run".`);
    return 0;
  }

  if (command === 'record') {
    if (!arg) throw new UsageError('usage: sockwreck record <ws-url> [-o traffic.jsonl]');
    const file = o.out ?? 'traffic.jsonl';
    const proxy = await record(checkTarget(arg, permission), whole(o.port, '--port', 4199, 0, 65535), file, (n) => process.stderr.write(`\r${n} messages`));
    log(`Point your client at ws://127.0.0.1:${proxy.port}/ and use your app as usual.\nMessages go to ${file}. It can hold passwords and private text, so do not share or commit it.\nCtrl+C to stop.`);
    await new Promise<void>((r) => { process.once('SIGINT', r); process.once('SIGTERM', r); });
    await proxy.close();
    log(`\nNext: sockwreck infer ${file}`);
    return 0;
  }

  if (command === 'infer') {
    if (!arg) throw new UsageError('usage: sockwreck infer <traffic.jsonl> [-o messages.schema.json]');
    const r = infer(arg);
    const file = o.out ?? 'messages.schema.json';
    if (existsSync(file)) throw new UsageError(`${file} already exists`);
    writeFileSync(file, `${JSON.stringify(r.schema, null, 2)}\n`);
    console.log(`Wrote ${file} with ${r.names.length} message types: ${r.names.join(', ')}.${r.skipped ? ` Skipped ${r.skipped} that were not JSON objects.` : ''}\nIt is a guess from what was recorded. Check it before you rely on it.`);
    return 0;
  }

  if (command !== 'run' && command !== 'demo' && command !== 'replay') throw new UsageError(`unknown command "${command}". Run "sockwreck --help".`);

  let config;
  if (command === 'demo') {
    const dir = join(root, 'demo');
    config = parseConfig(readFileSync(join(dir, 'sockwreck.yaml'), 'utf8'), dir);
    config.target = `ws://127.0.0.1:${await freePort()}`;
    config.server!.command = `"${process.execPath}" server.mjs --bugs ${o.fixed ? 'none' : 'all'}`;
    log(`Demo: a small shop server with ${o.fixed ? 'its bugs fixed' : 'bugs left in on purpose'}.`);
  } else {
    config = loadConfig(o.config ?? 'sockwreck.yaml');
    if (o.target) config.target = o.target;
  }
  const only = o.only?.split(',').map((a) => (ATTACKS.includes(a as Attack) ? (a as Attack) : (() => { throw new UsageError(`unknown attack "${a}". Known: ${ATTACKS.join(', ')}`); })()));
  const engine = new Engine(config, { permission, only, log, seed: whole(o.seed, '--seed', 1, 0, 2 ** 31), repeat: whole(o.repeat, '--repeat', 3, 1, 100) });

  const stop = () => { void engine.stop().finally(() => process.exit(130)); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (command === 'replay') {
      if (!arg) throw new UsageError('usage: sockwreck replay <case.json> [-c sockwreck.yaml]');
      const saved = loadCase(arg);
      await engine.start();
      const tries = whole(o.repeat, '--repeat', 5, 1, 100);
      let hits = 0;
      for (let i = 0; i < tries; i++) {
        const r = await engine.attempt(saved.case);
        if (r.violation) hits++;
        if (r.violation ? hits === 1 : i === tries - 1 && !hits) console.log(r.transcript.join('\n'));
      }
      console.log(hits ? `\nStill broken: failed ${hits} of ${tries} tries.` : `\nDid not fail in ${tries} tries.`);
      return hits ? 1 : 0;
    }
    await engine.start();
    const report = await engine.run();
    const files = save(report, resolve(o.out ?? 'sockwreck-report'));
    console.log(toText(report, command === 'demo' ? [] : files));
    return report.findings.length ? 1 : report.unverified.length || report.stoppedEarly ? 2 : 0;
  } finally {
    await engine.stop();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => { console.error(e instanceof UsageError ? `sockwreck: ${e.message}` : e); process.exit(2); },
);
