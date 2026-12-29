/**
 * `AdapterRunner` base class and `HarnessAdapter` interface, kept in a pure leaf module so
 * concrete runner implementations (`AgyRunner`) can extend `AdapterRunner` while `adapter.ts`
 * imports every runner kind for `buildMultiRunner` without circular ESM evaluation.
 * See specs/worker-runners "Runner descriptor registry and harness adapter".
 */
import type { Launch } from '../state/store.js';
import type { RunnerKind } from './registry.js';
import type { Liveness, RunnerFailure, SpawnResult, Usage } from './runner.js';
import { SubprocessRunner, type SubprocessRunnerOptions } from './subprocess.js';

export interface HarnessSpawnPreparation {
  env: Record<string, string>;
  shimAnnounces?: boolean;
}

export interface HarnessAdapter {
  readonly kind: RunnerKind;
  prepare(launch: Launch, env: Record<string, string>): Promise<HarnessSpawnPreparation>;
  compose?(launch: Launch): string;
  readUsage?(launch: Launch): Promise<Usage | undefined>;
  readFailure?(launch: Launch): Promise<RunnerFailure | undefined>;
  cleanup?(launch: Launch): Promise<void>;
}

/** Generic `SubprocessRunner` driven by a `HarnessAdapter`. */
export class AdapterRunner extends SubprocessRunner {
  constructor(
    readonly adapter: HarnessAdapter,
    opts: Omit<SubprocessRunnerOptions, 'compose' | 'command'> & { command?: string | (() => string) },
  ) {
    super({
      ...opts,
      command: opts.command ?? '',
      ...(adapter.compose ? { compose: (launch) => adapter.compose!(launch) } : {}),
    });
  }

  async spawn(launch: Launch, env: Record<string, string>, admit?: () => boolean): Promise<SpawnResult> {
    const prep = await this.adapter.prepare(launch, env);
    try {
      const res = await super.spawn(launch, prep.env, admit);
      return { ...res, ...(prep.shimAnnounces !== undefined ? { shimAnnounces: prep.shimAnnounces } : {}) };
    } catch (err) {
      await this.adapter.cleanup?.(launch);
      throw err;
    }
  }

  override async liveness(launch: Launch): Promise<Liveness> {
    const state = await super.liveness(launch);
    if (state === 'dead') await this.adapter.cleanup?.(launch);
    return state;
  }

  override async reap(launch: Launch): Promise<void> {
    try {
      await super.reap(launch);
    } finally {
      await this.adapter.cleanup?.(launch);
    }
  }

  override async reapAll(launches: readonly Launch[]): Promise<void> {
    try {
      await super.reapAll(launches);
    } finally {
      await Promise.all(launches.map((l) => this.adapter.cleanup?.(l)));
    }
  }

  async readUsage(launch: Launch): Promise<Usage | undefined> {
    return this.adapter.readUsage?.(launch);
  }

  async readFailure(launch: Launch): Promise<RunnerFailure | undefined> {
    return this.adapter.readFailure?.(launch);
  }
}
