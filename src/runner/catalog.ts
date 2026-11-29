/**
 * Catalog refresh as an explicit, versioned operator operation (task 2.5; design §4 "Catalog refresh is an explicit
 * operator activity whose output becomes versioned configuration"; specs/model-selection "Catalog evidence and route
 * accounting").
 *
 * The operator supplies a dated catalog snapshot they fetched themselves (normalized to the shape below). `refreshCatalog`
 * compares it with a bundled matrix revision and returns a new, named, digested revision proposal for review. It is
 * pure: it never fetches, never mutates the bundled matrix, and nothing in preview, claims, or the resolver reads its
 * output. Adopting changed data means a reviewed new matrix revision bundled with a release; a refresh alone never
 * changes what a claim binds.
 */
import { z } from 'zod';
import { CODING_V1, CODING_V1_EFFORT_CLASSES, CODING_V1_OPEN_WEIGHT, EFFORT_CLASSES, codingV1Digest, type EffortClass } from './coding-v1.js';
import { SAFE_ID_PATTERN, canonicalJson, contentDigest, gatewayAuthorOf, isMutableModelId, isRouteModelId, type ParseResult } from './equivalence.js';

/** One catalog model as the operator normalized it from the gateway's listing. */
const catalogModelSchema = z
  .object({
    /** The gateway's API ID (`deepseek/deepseek-v4.1-flash-1017`), without the OpenCode `openrouter/` prefix. */
    id: z.string().min(1),
    /** Whether the listing declares tool calling. */
    tools: z.boolean(),
    /**
     * The advertised reasoning-effort selectors: a list of levels; `null` for gateway-wide acceptance (not proof of
     * native per-level behavior); omitted when the listing advertises no selector.
     */
    efforts: z.array(z.string().min(1)).nullable().optional(),
  })
  .strict();

export const catalogSnapshotSchema = z
  .object({
    source: z.literal('openrouter'),
    /** When the operator fetched it; refresh evidence is always dated. */
    fetchedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'a date as YYYY-MM-DD' }),
    models: z.array(catalogModelSchema),
  })
  .strict();
export type CatalogSnapshot = z.infer<typeof catalogSnapshotSchema>;

/** What the snapshot says about one bundled candidate. */
export type CandidateStatus = 'unchanged' | 'controls-changed' | 'tools-changed' | 'missing';

/** The observed effort class: a bundled class with exactly these levels, or why none applies. */
export type ObservedControl = EffortClass | 'gateway-wide' | 'unclassified';

export interface CandidateReport {
  selector: string;
  apiId: string;
  bundledClass: EffortClass;
  status: CandidateStatus[];
  observedClass?: ObservedControl;
  tools?: boolean;
}

/** A proposed revision for review: dated, named, digested, and never in force by itself. */
export interface CatalogRevision {
  revision: string;
  basedOn: string;
  basedOnDigest: string;
  source: 'openrouter';
  fetchedAt: string;
  candidates: CandidateReport[];
  /** Listed models the matrix does not name: candidates for review, never added automatically. */
  unreviewed: string[];
  /** Whether any bundled candidate changed; an unchanged refresh still needs no new revision to stay in force. */
  changed: boolean;
  digest: string;
}

function classOf(efforts: string[] | null | undefined): ObservedControl {
  if (efforts === null) return 'gateway-wide';
  if (efforts === undefined || efforts.length === 0) return 'E';
  const want = [...new Set(efforts)].sort();
  for (const c of EFFORT_CLASSES) {
    const control = CODING_V1_EFFORT_CLASSES[c].control;
    if (control.kind === 'levels' && canonicalJson([...control.levels].sort()) === canonicalJson(want)) return c;
  }
  return 'unclassified';
}

/** The bundled revisions a refresh compares against. A refresh never reuses one of these names. */
const BASES: ReadonlyMap<string, { candidates: typeof CODING_V1_OPEN_WEIGHT; digest: () => string }> = new Map([[CODING_V1, { candidates: CODING_V1_OPEN_WEIGHT, digest: codingV1Digest }]]);

/**
 * Compare an operator-supplied snapshot with a bundled revision and propose a new named revision. All or nothing:
 * an unknown base, a reused or unsafe revision name, an unsafe or mutable catalog ID, or a duplicate ID refuses it.
 */
export function refreshCatalog(input: { snapshot: unknown; revision: string; basedOn?: string }): ParseResult<CatalogRevision> {
  const issues: { path: string; message: string }[] = [];
  const basedOn = input.basedOn ?? CODING_V1;
  const base = BASES.get(basedOn);
  if (!base) issues.push({ path: 'basedOn', message: `unknown bundled matrix revision ${JSON.stringify(basedOn)}` });
  if (!SAFE_ID_PATTERN.test(input.revision)) issues.push({ path: 'revision', message: 'a revision name of letters, digits, dots, colons, underscores, and hyphens' });
  else if (BASES.has(input.revision)) issues.push({ path: 'revision', message: `${input.revision} is a bundled revision; a refresh proposes a new name and never rewrites it` });
  const parsed = catalogSnapshotSchema.safeParse(input.snapshot);
  if (!parsed.success) for (const e of parsed.error.issues) issues.push({ path: ['snapshot', ...e.path].join('.'), message: e.message });
  if (issues.length > 0 || !parsed.success || !base) return { ok: false, issues };

  const byId = new Map<string, CatalogSnapshot['models'][number]>();
  parsed.data.models.forEach((m, i) => {
    const selector = `openrouter/${m.id}`;
    // Catalog values become data only; an unsafe ID is refused rather than ever reaching a command line.
    if (!isRouteModelId(selector) || gatewayAuthorOf(selector) === undefined) issues.push({ path: `snapshot.models.${i}.id`, message: `${JSON.stringify(m.id)} is not a safe author/model catalog ID` });
    else if (isMutableModelId(selector)) issues.push({ path: `snapshot.models.${i}.id`, message: `${m.id} is a mutable routing alias, not a model identity` });
    if (byId.has(m.id)) issues.push({ path: `snapshot.models.${i}.id`, message: `duplicate catalog ID ${m.id}` });
    byId.set(m.id, m);
  });
  if (issues.length > 0) return { ok: false, issues };

  const named = new Set<string>();
  const candidates: CandidateReport[] = base.candidates.map((c) => {
    named.add(c.apiId);
    const m = byId.get(c.apiId);
    if (!m) return { selector: c.selector, apiId: c.apiId, bundledClass: c.effortClass, status: ['missing'] };
    const observedClass = classOf(m.efforts);
    const status: CandidateStatus[] = [];
    if (observedClass !== c.effortClass) status.push('controls-changed');
    if (!m.tools) status.push('tools-changed');
    return { selector: c.selector, apiId: c.apiId, bundledClass: c.effortClass, status: status.length > 0 ? status : ['unchanged'], observedClass, tools: m.tools };
  });
  const unreviewed = [...byId.keys()].filter((id) => !named.has(id)).sort();
  const body = {
    revision: input.revision,
    basedOn,
    basedOnDigest: base.digest(),
    source: parsed.data.source,
    fetchedAt: parsed.data.fetchedAt,
    candidates,
    unreviewed,
    changed: candidates.some((c) => !c.status.includes('unchanged')),
  };
  return { ok: true, value: { ...body, digest: contentDigest(body) } };
}
