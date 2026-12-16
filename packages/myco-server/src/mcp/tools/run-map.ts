import { runRefusal, REPORT_NEXT } from '../../core/run-tool-contract.js';
/**
 * `myco_run_map`: a map run's prior map and its one write.
 *
 * `get` answers the map the Project holds, the commit this run's checkout is
 * pinned to, and whether that map already reflects this run's input — the
 * Deployment's answer to whether the pass owes anything. `write` stores the
 * artifact against the revision and source the run pinned with its commit
 * (`writeCanopyMap`), so a map written here is the map the close rule reads
 * back (`canopyMapWrittenBy`).
 *
 * Neither op takes a revision or a commit: both are the run's own pins, read
 * off its row, so there is nothing for a caller to get wrong.
 */
import { MapArtifactError, mapReceived } from '@goondocks/myco-shared/canopy';
import type { RunPort } from '../../core/run-tools.js';
import { MAP_WRITE_TOOL } from '../../core/tool-catalogue.js';
import type { ToolInput } from '../validate.js';

/** The refusal for a run whose checkout has not pinned its input. */
export const MAP_SOURCE_UNPINNED = 'this run holds no pinned source; its checkout has not been prepared';

const pinRefusal = (held: 'absent' | 'unpinned', read: boolean) =>
  runRefusal({ what: 'map', read, actual: held === 'absent' ? 'this run is not one this Project holds' : MAP_SOURCE_UNPINNED, next: REPORT_NEXT });

export async function handleRunMapGet(_input: ToolInput, map: RunPort<'readMap'>): Promise<unknown> {
  const pinned = await map.pinned();
  if (typeof pinned === 'string') return pinRefusal(pinned, true);
  const current = await map.current();
  const settings = await map.settings();
  return {
    commit: pinned.commit,
    unchanged: pinned.unchanged(current),
    exclude: [...settings.defaultPatterns, ...settings.userPatterns],
    map:
      current === null
        ? null
        : {
            revision: current.revision,
            commit: current.repository.commit,
            generated_at: current.generatedAt,
            artifact: current.artifact,
          },
  };
}

export async function handleRunMapWrite(input: ToolInput, map: RunPort<'writeMap'>): Promise<unknown> {
  const pinned = await map.pinned();
  if (typeof pinned === 'string') return pinRefusal(pinned, false);
  let artifact: unknown = input.artifact;
  if (typeof artifact === 'string') {
    try {
      artifact = JSON.parse(artifact);
    } catch {
      return runRefusal({
        what: 'map',
        actual: `artifact: expected one valid JSON object; received invalid JSON ${mapReceived(artifact)}`,
        next: { tool: MAP_WRITE_TOOL, op: 'write' },
        repair: 'Supply artifact as a valid map object.',
      });
    }
  }
  try {
    if (!(await pinned.write(artifact)))
      return runRefusal({
        what: 'map',
        actual: (await map.stored())?.own
          ? 'this run already stored 1 map; the limit is 1 map per run'
          : 'a newer map or a changed repository connection replaced this run’s input',
        next: REPORT_NEXT,
      });
  } catch (error) {
    if (error instanceof MapArtifactError)
      return runRefusal({
        what: 'map',
        actual: error.message,
        next: { tool: MAP_WRITE_TOOL, op: 'write' },
        repair: 'Correct the named artifact field and supply artifact again.',
      });
    throw error;
  }
  return { written: true, revision: (await map.stored())?.revision ?? null, commit: pinned.commit };
}
