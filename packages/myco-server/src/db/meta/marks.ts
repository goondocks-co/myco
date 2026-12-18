import type { RelationalStore } from '../../core/adapters.js';
import { read, readSet } from '../index.js';
import type { AdmittedProjects } from '../../read/scope.js';
import { latestLiveCapture } from '../capture/live.js';

const revisions = read<[], { kind: string; revision: number }>({ name: 'meta.changeMarks', sql: 'SELECT kind,revision FROM change_marks' });

/** What moved since the last answer. The newest live capture is one in the admitted Projects; the revisions are the server's. */
export async function todayMarks(db: RelationalStore, admitted: AdmittedProjects): Promise<string[]> {
  const [marks, sessions] = await readSet(db, revisions.bind(), latestLiveCapture(admitted));
  const byKind = new Map(marks.map(row => [row.kind, String(row.revision)]));
  return [byKind.get('runs')!, `${sessions[0]?.at ?? ''}|${byKind.get('sessions')!}`, byKind.get('curation')!, byKind.get('plans')!, byKind.get('attention') ?? '', byKind.get('learning') ?? ''];
}
