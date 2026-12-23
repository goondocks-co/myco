import type { CatalogModel } from '@goondocks/myco-shared/execution-profile';
import { harnessLabel } from '../../../lib/harness';
import type { SettingsModelCatalog } from '../settings/wire';
import { capital } from './words';

/** The models the runners listed for `harness`, each once, or none where none has listed them. */
export function listedModels(catalogs: readonly SettingsModelCatalog[] | undefined, harness: string): CatalogModel[] {
  const byId = new Map<string, CatalogModel>();
  for (const catalog of catalogs ?? []) if (catalog.harness === harness) for (const model of catalog.models) if (!byId.has(model.id)) byId.set(model.id, model);
  return [...byId.values()];
}

/**
 * A model as its option reads. An alias the agent resolves names the alias and what it runs now, since what it
 * resolves to moves; any other model reads as the name the agent gives it, with its id where the two differ.
 */
export function modelWords(model: CatalogModel, harness: string): string {
  const named = model.resolvesTo !== undefined ? `${model.id}: newest ${capital(model.id)} (now ${model.label})`
    : model.label === model.id ? model.id : `${model.label} (${model.id})`;
  return model.isDefault === true ? `${named}, ${harnessLabel(harness)}’s default` : named;
}
