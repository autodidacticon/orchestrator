/**
 * The `runner.profileEquivalence` configuration key: the policy schema of `equivalence.ts`, plus the check that its
 * matrix names a revision bundled with this release, whose content is resolved and digested here rather than read
 * from a mutable path. One schema for the file, the durable override document, the configuration route, MCP
 * start/configure, and `--set`. See openspec/changes/provider-profile-equivalence design §4 and the model-selection
 * delta "Profile equivalence configuration surfaces".
 *
 * Nothing here enables translation: the default is mode off, and no claim, admission, or spawn path reads the policy
 * yet.
 */
import { z } from 'zod';
import { CODING_V1, buildAliasRegistry, codingV1Digest } from './coding-v1.js';
import { contentDigest, defaultProfileEquivalence, type ProfileEquivalencePolicy, profileEquivalencePolicySchema } from './equivalence.js';

/** The matrix revisions this release bundles, each with the digest of its content. A new revision gets a new name. */
export const BUNDLED_MATRICES: ReadonlyMap<string, () => string> = new Map([[CODING_V1, codingV1Digest]]);

/** The content digest of a bundled matrix revision, or undefined for a name this release does not bundle. */
export function matrixDigestOf(matrix: string): string | undefined {
  return BUNDLED_MATRICES.get(matrix)?.();
}

/** The policy as a configuration value: all or nothing, every refusal naming its field path. */
export const profileEquivalenceConfigSchema = profileEquivalencePolicySchema.superRefine((p, ctx) => {
  if (matrixDigestOf(p.matrix) === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['matrix'], message: `unknown matrix revision ${JSON.stringify(p.matrix)}; this release bundles ${[...BUNDLED_MATRICES.keys()].join(', ')}` });
  }
  // The policy's aliases extend the bundled registry; one that gives a bundled selector a second meaning would leave
  // every source unknown at resolution, so it is refused here, naming the alias (task 1.3 follow-up, task 2.5).
  const registry = buildAliasRegistry(p.aliases);
  if (!registry.ok) {
    for (const i of registry.issues) ctx.addIssue({ code: z.ZodIssueCode.custom, path: i.path.split('.').map((s) => (/^\d+$/.test(s) ? Number(s) : s)), message: i.message });
  }
});

/** The policy digest: `contentDigest` of the defaults-filled policy, as `parseProfileEquivalencePolicy` gives it. */
export function policyDigestOf(policy: ProfileEquivalencePolicy): string {
  return contentDigest(policy);
}

/** The default policy (mode off) and its digest. */
export const DEFAULT_PROFILE_EQUIVALENCE: ProfileEquivalencePolicy = defaultProfileEquivalence();
export const DEFAULT_PROFILE_EQUIVALENCE_DIGEST: string = policyDigestOf(DEFAULT_PROFILE_EQUIVALENCE);
