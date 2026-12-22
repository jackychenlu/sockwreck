import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Report } from './engine.js';
import { type Case, type Finding, type Step, UsageError } from './types.js';

const RULES = { once: 'takes effect once', private: 'stays private', alive: 'server stays up' } as const;
const size = (n: number) => `${n} step${n === 1 ? '' : 's'}`;
const repro = (f: Finding) => (f.reproduced.tries ? `came back in ${f.reproduced.hits} of ${f.reproduced.tries} tries` : 'seen once; not replayed, because sockwreck cannot restart this server');

export function toText(r: Report, files: string[]): string {
  const out: string[] = [''];
  r.findings.forEach((f, i) => {
    out.push(`${i + 1}. [${RULES[f.violation.rule]}] ${f.violation.summary}`);
    out.push(`   Attack: ${f.attack} (${f.title})`);
    out.push(`   Shortest script: ${size(f.steps.length)}${f.steps.length < f.originalSteps ? `, down from ${f.originalSteps}` : ''}. It ${repro(f)}.${f.alsoSeenIn ? ` ${f.alsoSeenIn} other case${f.alsoSeenIn > 1 ? 's' : ''} hit it too.` : ''}`);
    out.push(...f.transcript.map((l) => `     ${l}`));
    if (files[i]) out.push(`   Replay: sockwreck replay ${files[i]}`);
    out.push('');
  });
  for (const u of r.unverified) out.push(`NOT CHECKED  ${u}`);
  if (r.stoppedEarly) out.push(`STOPPED EARLY  ${r.stoppedEarly}`);
  const bugs = r.findings.length;
  out.push(`${bugs ? `${bugs} problem${bugs > 1 ? 's' : ''} found` : r.unverified.length || r.stoppedEarly ? 'No problem found, but not everything was checked' : 'No problem found'} in ${r.cases} cases (${r.attempts} runs, ${r.seconds} s, seed ${r.seed}).`);
  if (!bugs) out.push('That means these cases did not break it. It does not prove there are no bugs.');
  return out.join('\n');
}

function toMarkdown(r: Report): string {
  const out = ['# sockwreck report', '', `Target \`${r.target}\`, seed ${r.seed}, ${r.cases} cases, ${r.attempts} runs, ${r.seconds} s.`, ''];
  if (!r.findings.length) out.push('No problem found in these cases.', '');
  r.findings.forEach((f, i) => {
    out.push(`## ${i + 1}. ${f.violation.summary}`, '', `- Rule: ${RULES[f.violation.rule]}`, `- Attack: ${f.attack}, ${f.title}`, `- Script: ${size(f.steps.length)}, ${repro(f)}`, '', '````text', ...f.transcript, '````', '');
    if (f.serverOutput?.trim()) out.push('Server output:', '', '````text', f.serverOutput.trim(), '````', '');
  });
  if (r.unverified.length) out.push('## Not checked', '', ...r.unverified.map((u) => `- ${u}`), '');
  if (r.stoppedEarly) out.push('## Stopped early', '', r.stoppedEarly, '');
  return out.join('\n');
}

export function save(r: Report, dir: string): string[] {
  mkdirSync(dir, { recursive: true });
  const files = r.findings.map((f, i) => {
    const file = join(dir, `case-${i + 1}.json`);
    writeFileSync(file, `${JSON.stringify({ sockwreck: 1, summary: f.violation.summary, signature: f.violation.signature, case: f.case }, null, 2)}\n`);
    return relative(process.cwd(), file) || file;
  });
  writeFileSync(join(dir, 'report.json'), `${JSON.stringify({ ...r, findings: r.findings.map(({ case: _, ...f }) => f) }, null, 2)}\n`);
  writeFileSync(join(dir, 'report.md'), toMarkdown(r));
  return files;
}

export function loadCase(file: string): { summary: string; signature: string; case: Case } {
  let v: any;
  try { v = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new UsageError(`cannot read case ${file}: ${(e as Error).message}`); }
  if (v?.sockwreck !== 1 || !Array.isArray(v.case?.steps)) throw new UsageError(`${file} is not a sockwreck case file`);
  const kinds: Step['do'][] = ['connect', 'send', 'raw', 'drop', 'wait', 'settle'];
  if (!v.case.steps.every((s: any) => kinds.includes(s?.do))) throw new UsageError(`${file} has a step this version does not know`);
  return v;
}
