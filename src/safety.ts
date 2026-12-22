import { UsageError } from './types.js';

export interface Permission { allowHosts: string[]; authorized: boolean }

export function isLoopback(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/**
 * Only this machine by default. Another host needs both flags on the command
 * line. A config or a case file can never grant it, because those get shared.
 */
export function checkTarget(target: string, p: Permission): URL {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    throw new UsageError(`target is not a URL: ${target}`);
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new UsageError(`target must start with ws:// or wss://, got ${target}`);
  if (isLoopback(url.hostname)) return url;
  const host = url.hostname.toLowerCase();
  if (!p.allowHosts.map((h) => h.toLowerCase()).includes(host) || !p.authorized) {
    throw new UsageError(
      `${host} is not this machine, so sockwreck will not touch it.\n` +
        `sockwreck sends broken data and can crash a server or change its data. If you own ${host}, or\n` +
        `have permission to test it, say so on the command line:\n` +
        `  --allow-host ${host} --i-have-permission`,
    );
  }
  return url;
}

export const MAX_BURST = 100;
