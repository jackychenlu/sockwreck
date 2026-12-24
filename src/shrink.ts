import type { Result } from './attempt.js';
import type { Case, Json, JsonObject, Step, Violation } from './types.js';

const MAX_RUNS = 120;

/**
 * Removes steps, then message fields, for as long as the same violation still
 * shows up. A race may need a few tries, so each candidate gets "tries" runs.
 */
export async function shrink(c: Case, v: Violation, attempt: (c: Case) => Promise<Result>, tries: number): Promise<Case> {
  let runs = 0;
  const fails = async (steps: Step[]) => runs++ < MAX_RUNS && (await attempt({ ...c, steps })).violation?.signature === v.signature;
  const still = async (steps: Step[]): Promise<boolean> => {
    // Ask for a second hit, so a shorter script that only fails by luck is not kept.
    for (let i = 0; i < tries; i++) if (await fails(steps)) return fails(steps);
    return false;
  };

  let steps = c.steps;
  // Delta debugging: try to drop big pieces first, then smaller ones.
  for (let size = Math.ceil(steps.length / 2); size >= 1 && steps.length > 1; ) {
    let removed = false;
    for (let at = 0; at < steps.length; ) {
      const fewer = [...steps.slice(0, at), ...steps.slice(at + size)];
      // The wait after a lost connection gives the server time to notice it.
      // Without it the script may still fail now and then, but not reliably.
      const lonelyWait = size === 1 && steps[at]!.do === 'wait' && steps.slice(0, at).some((x) => x.do === 'drop');
      if (!lonelyWait && fewer.length && (await still(fewer))) { steps = fewer; removed = true; } else at += size;
    }
    if (size === 1 && !removed) break;
    size = size === 1 ? 1 : Math.ceil(size / 2);
  }

  // Dropping a request id would turn "charged twice for one request" into two
  // honest requests, so only crashes get their messages trimmed.
  if (v.rule === 'alive') {
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i]!;
      if (s.do !== 'send') continue;
      // In a list such as [buy, { item: potion }] the fields are in the second place.
      const fields = (d: Json): Json => (Array.isArray(d) ? d[1] ?? null : d);
      const start = fields(s.data);
      if (!start || typeof start !== 'object' || Array.isArray(start)) continue;
      for (const key of Object.keys(start)) {
        const now = steps[i] as typeof s;
        const less: JsonObject = { ...(fields(now.data) as JsonObject) };
        delete less[key];
        const data: Json = Array.isArray(now.data) ? now.data.map((x, j) => (j === 1 ? less : x)) : less;
        const next = steps.map((x, j) => (j === i ? { ...now, data } : x));
        if (await still(next)) steps = next;
      }
    }
  }
  return steps === c.steps ? c : { ...c, steps };
}
