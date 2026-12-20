/**
 * Database store URL loading, redaction, flush-deadline lease margin, and durability checks.
 * Re-exported by `src/config.ts`. See specs/state-backend.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { renewEveryMsOf } from './brief/compose.js';
import type { Config } from './config.js';

/** A store URL source that cannot be used: two sources at once, or a URL file that cannot be read or is empty. Never carries the URL. */
export class StoreUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreUrlError';
  }
}

/** URL files already read by this process, by path: every startup resolution sees the same URL. */
const urlFileCache = new Map<string, string>();

/** Forget the URL files read so far (tests). */
export function clearStoreUrlFileCache(): void {
  urlFileCache.clear();
}

/** The URL held by a store URL file: its content, trimmed. Read once per process and path; a failed read is not kept. */
export function readStoreUrlFile(file: string, origin: string): string {
  const cached = urlFileCache.get(path.resolve(file));
  if (cached !== undefined) return cached;
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new StoreUrlError(`cannot read the database URL file ${file} (${origin}): ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
  }
  const url = text.trim();
  if (!url) throw new StoreUrlError(`the database URL file ${file} (${origin}) is empty`);
  urlFileCache.set(path.resolve(file), url);
  return url;
}

/**
 * `store.url` when the file leaves it unset. Under `store.kind: postgres`, in this order: the file named by
 * `store.urlFile`, else the file named by `DATABASE_URL_FILE`, else `DATABASE_URL`; `store.url` with
 * `store.urlFile`, or `DATABASE_URL` with `DATABASE_URL_FILE`, is refused. Under `sqlite` the config is returned
 * unchanged: no file is read and `DATABASE_URL` is not a store input (a `store.url` written in the file is kept).
 * See specs/state-backend "Store URL from a file" and "Store selection".
 */
export function withStoreEnv(cfg: Config, env: NodeJS.ProcessEnv = process.env): Config {
  if (cfg.store.url && cfg.store.urlFile) throw new StoreUrlError('store.url and store.urlFile are both set: set one');
  if (cfg.store.url) return cfg;
  if (cfg.store.kind !== 'postgres') return cfg;
  const fromEnv = env['DATABASE_URL']?.trim();
  const fileFromEnv = env['DATABASE_URL_FILE']?.trim();
  if (fromEnv && fileFromEnv && !cfg.store.urlFile) throw new StoreUrlError('DATABASE_URL and DATABASE_URL_FILE are both set: set one');
  let url: string | undefined;
  if (cfg.store.urlFile) url = readStoreUrlFile(cfg.store.urlFile, 'store.urlFile');
  else if (fileFromEnv) url = readStoreUrlFile(fileFromEnv, 'DATABASE_URL_FILE');
  else url = fromEnv || undefined;
  if (!url) return cfg;
  return { ...cfg, store: { ...cfg.store, url } };
}

export type StoreUrlSource = 'file' | 'urlFile' | 'environment';

/** Where `store.url` came from: the config file, a URL file (`store.urlFile` or `DATABASE_URL_FILE`), `DATABASE_URL`, or nowhere. */
export function storeUrlSource(cfg: Config, fileRaw: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv = process.env): StoreUrlSource | undefined {
  if (!cfg.store.url) return undefined;
  const fileStore = fileRaw?.['store'] as { url?: unknown } | undefined;
  if (typeof fileStore?.url === 'string' && fileStore.url) return 'file';
  return cfg.store.kind === 'postgres' && (cfg.store.urlFile || env['DATABASE_URL_FILE']?.trim()) ? 'urlFile' : 'environment';
}

/**
 * A connection URL with its password removed: from the userinfo, from a `password` query parameter, and from a
 * libpq `password=` keyword. Anything that does not parse is cut to its scheme. See specs/state-backend "Database URL redaction".
 */
const URL_SCHEME_RE = new RegExp('^[a-z][a-z0-9+.-]*://', 'i');

export function redactUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const trimmed = url.trim();
  if (!URL_SCHEME_RE.test(trimmed)) {
    return trimmed.replace(/(^|\s)password\s*=\s*('(?:[^'\\]|\\.)*'|\S*)/gi, '$1password=');
  }
  try {
    const u = new URL(trimmed);
    if (u.password) u.password = '';
    for (const k of [...u.searchParams.keys()]) if (k.toLowerCase() === 'password') u.searchParams.delete(k);
    return u.toString();
  } catch {
    return `${trimmed.slice(0, trimmed.indexOf('://') + 3)}<unparseable>`;
  }
}

/** Every form the URL's password may be printed in (raw and percent-decoded), for scrubbing log text. */
export function urlSecrets(url: string | undefined): string[] {
  if (!url) return [];
  const out = new Set<string>();
  try {
    const u = new URL(url.trim());
    if (u.password) {
      out.add(u.password);
      try {
        out.add(decodeURIComponent(u.password));
      } catch (err) {
        void err;
      }
    }
    for (const [k, v] of u.searchParams) if (k.toLowerCase() === 'password' && v) out.add(v);
  } catch {
    const m = /(?:^|\s)password\s*=\s*('(?:[^'\\]|\\.)*'|\S+)/i.exec(url);
    if (m?.[1]) out.add(m[1].replace(/^'|'$/g, ''));
  }
  return [...out].filter((s) => s.length > 0);
}

/**
 * Whether a lease leaves the stated margin above the flush deadline: `leaseTtlMs - 2 * renewEveryMs >= flushDeadlineMs`.
 * See specs/state-backend "Lease margin above the flush deadline".
 */
export function leaseCoversFlushDeadline(leaseTtlMs: number, flushDeadlineMs: number): boolean {
  return leaseTtlMs - 2 * renewEveryMsOf(leaseTtlMs) >= flushDeadlineMs;
}

/** A lease that always leaves the margin: three times the deadline (then a renewal interval is the deadline itself). */
export function minLeaseTtlMs(flushDeadlineMs: number): number {
  return 3 * flushDeadlineMs;
}

/**
 * The startup warning for a Postgres store with `git.pushIntegration` off, or undefined.
 * See specs/state-backend "Postgres store without push integration".
 */
export function storeDurabilityWarning(cfg: Pick<Config, 'store' | 'git'>): string | undefined {
  if (cfg.store.kind !== 'postgres' || cfg.git.pushIntegration) return undefined;
  return 'store.kind is postgres but git.pushIntegration is off: the integration branch and launch branches live only in this clone, so unless the clone is on a persistent volume a restart loses every publication while the store still records those tasks done; set git.pushIntegration: true (and git.originUrl) to make origin the source of truth';
}

/** The store block as printed: the URL without its password. */
export function redactedStore(store: Config['store']): Config['store'] {
  return { ...store, ...(store.url !== undefined ? { url: redactUrl(store.url) } : {}) };
}
