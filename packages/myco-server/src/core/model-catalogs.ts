/** A runner’s latest model listing for each harness it offers. */
import { isReportOrder } from '@goondocks/myco-shared/report-order';
import type { RelationalStore } from './adapters.js';
import { MODEL_CATALOG_FRESH_MS, parseModelCatalog, PROFILE_HARNESSES, type ModelCatalog } from '@goondocks/myco-shared/execution-profile';
import { availableCatalogBodies, catalogObservedOrder, pruneCatalogs, putModelCatalog, type AvailableCatalogRow } from '../db/runners/catalogs.js';

/** A catalog belongs to a registered runner. */
export type CatalogOwner = { kind: 'runner'; runnerId: string };

/** A stored catalog, with when the Deployment received it. */
export interface StoredModelCatalog extends ModelCatalog {
  receivedAt: number;
}

/** The oldest instant a catalog may have been received at and still count, at `now`. */
const freshSince = (now: number): number => now - MODEL_CATALOG_FRESH_MS;

/** Each model the catalog lists a resolution for, and the model it resolves to. */
const resolutionsOf = (catalog: ModelCatalog): Record<string, string> =>
  Object.fromEntries(catalog.models.flatMap((model) => (model.resolvesTo === undefined ? [] : [[model.id, model.resolvesTo]])));

/** Store the latest catalog a runner reported for this harness. */
export async function recordModelCatalog(
  db: RelationalStore, report: { owner: CatalogOwner; catalog: ModelCatalog; now: number },
): Promise<{ recorded: boolean; observedOrder: number | null }> {
  const { catalog, owner } = report;
  const key = owner.runnerId;
  const recorded = isReportOrder(catalog.observedOrder) ? await putModelCatalog(db, key, { harness: catalog.harness, catalog: JSON.stringify(catalog),
    resolutions: JSON.stringify(resolutionsOf(catalog)), fetchedAt: catalog.fetchedAt, now: report.now, observedOrder: catalog.observedOrder, source: catalog.source.command }) : false;
  return { recorded, observedOrder: await catalogObservedOrder(db, key, catalog.harness) };
}

/** A stored row as a catalog, or null where it no longer reads as one; a reader states that it does not know rather than guess. */
function catalogOf(row: AvailableCatalogRow): StoredModelCatalog | null {
  let parsed: unknown;
  try { parsed = JSON.parse(String(row.catalog)); } catch { return null; }
  const catalog = parseModelCatalog(parsed);
  if (catalog === null || catalog.harness !== String(row.harness)) return null;
  return { ...catalog, receivedAt: Number(row.received_at) };
}

/** Catalogs count while their runner reports the harness signed in, or has yet to report its offers. */
async function availableCatalogRows(db: RelationalStore, now: number, scope?: { owner: CatalogOwner; harness: string }): Promise<AvailableCatalogRow[]> {
  const bodies = await availableCatalogBodies(db, freshSince(now), scope === undefined ? undefined : {
    runnerId: scope.owner.runnerId, harness: scope.harness,
  });
  return bodies.filter((row) => {
    if (row.runner_offers === null) return true;
    try {
      const offers: unknown = JSON.parse(row.runner_offers);
      return Array.isArray(offers) && offers.some((offer) => offer?.id === row.harness && offer?.authenticated === true);
    } catch { return false; }
  });
}

/** Every available catalog received within the freshness window at `now`, newest first. Unreadable catalogs are left out. */
export async function readModelCatalogs(db: RelationalStore, now: number): Promise<StoredModelCatalog[]> {
  return (await availableCatalogRows(db, now)).flatMap((row) => { const catalog = catalogOf(row); return catalog === null ? [] : [catalog]; });
}

/**
 * Each runner's agents and the models a fresh, complete list made with the runner's own sign-in names for each, by
 * runner id: what an agent's default model is checked against. A cut-off or unreadable list is left out, so it never
 * counts as a list without the model.
 */
export async function runnerModelLists(db: RelationalStore, now: number, runnerId?: string): Promise<Map<string, Record<string, string[]>>> {
  const rows = runnerId === undefined ? await availableCatalogBodies(db, freshSince(now))
    : (await Promise.all(Object.keys(PROFILE_HARNESSES).map(harness => availableCatalogBodies(db, freshSince(now), { runnerId, harness })))).flat();
  const lists = new Map<string, Record<string, string[]>>();
  for (const row of rows) {
    const catalog = catalogOf(row);
    if (catalog === null || catalog.truncated === true || catalog.signIn !== 'worker-login') continue;
    const byAgent = lists.get(row.runner_id) ?? {};
    if (byAgent[catalog.harness] !== undefined) continue;
    byAgent[catalog.harness] = catalog.models.flatMap(model => model.resolvesTo === undefined ? [model.id] : [model.id, model.resolvesTo]);
    lists.set(row.runner_id, byAgent);
  }
  return lists;
}

/**
 * What the claiming machine's fresh catalog of `harness` lists `model` as resolving to, or undefined where it lists no
 * resolution for it, or the machine has no fresh, available catalog of the harness.
 */
export async function catalogResolution(db: RelationalStore, owner: CatalogOwner, harness: string, model: string, now: number): Promise<string | undefined> {
  const [row] = await availableCatalogRows(db, now, { owner, harness });
  if (row == null) return undefined;
  let resolutions: unknown;
  try { resolutions = JSON.parse(row.resolutions); } catch { return undefined; }
  if (resolutions === null || typeof resolutions !== 'object' || !Object.hasOwn(resolutions, model)) return undefined;
  const resolved: unknown = (resolutions as Record<string, unknown>)[model];
  return typeof resolved === 'string' && resolved !== '' ? resolved : undefined;
}

/** Forget catalogs received before the freshness window at `now`, at most `batch` rows per call. */
export const pruneModelCatalogs = (db: RelationalStore, now: number, batch: number): Promise<number> => pruneCatalogs(db, freshSince(now), batch);
