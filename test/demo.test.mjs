// Turns on one bug at a time. The tool has to report that bug and nothing else.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseConfig } from '../dist/config.js';
import { Engine } from '../dist/engine.js';

const demo = fileURLToPath(new URL('../demo', import.meta.url));
const freePort = () => new Promise((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

async function run(bugs, seed = 1) {
  const config = parseConfig(readFileSync(join(demo, 'sockwreck.yaml'), 'utf8'), demo);
  config.target = `ws://127.0.0.1:${await freePort()}`;
  config.server.command = `"${process.execPath}" server.mjs --bugs ${bugs}`;
  const engine = new Engine(config, { permission: { allowHosts: [], authorized: false }, seed, repeat: 3, log: () => {} });
  try { await engine.start(); return await engine.run(); } finally { await engine.stop(); }
}

const EXPECT = {
  'double-charge': [/^once:repeated:buy$/, 3],
  overspend: [/^once:below-min:buy$/, 3],
  negative: [/^once:wrong-way:buy$/, 2],
  leak: [/^private:direct message$/, 5],
  crash: [/^alive:at .*server\.mjs/, 2],
  'crash-order': [/^alive:at .*server\.mjs/, 2],
};

describe('demo server', { concurrency: 8 }, () => {
  for (const [bug, [signature, maxSteps]] of Object.entries(EXPECT)) {
    test(`finds ${bug} and nothing else`, async () => {
      const r = await run(bug);
      assert.deepEqual(r.findings.map((f) => signature.test(f.violation.signature)), [true], JSON.stringify(r.findings.map((f) => f.violation)));
      const [f] = r.findings;
      assert.ok(f.steps.length <= maxSteps, `script has ${f.steps.length} steps`);
      assert.ok(f.reproduced.hits >= 4, `came back ${f.reproduced.hits} of 5`);
      assert.deepEqual(r.unverified, []);
    });
  }
  for (const seed of [1, 2]) {
    test(`passes the fixed server, seed ${seed}`, async () => {
      const r = await run('none', seed);
      assert.deepEqual([r.findings, r.unverified, r.stoppedEarly], [[], [], undefined]);
      assert.deepEqual(Object.keys(r.attacks).sort(), ['baseline', 'burst', 'drop', 'malformed', 'multi', 'reorder']);
    });
  }
});
