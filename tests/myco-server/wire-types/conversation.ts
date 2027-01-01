/**
 * What the session page reads of a session, its turns and their parts matches what the server answers.
 *
 * The dashboard declares these in `features/sessions/wire.ts`, as it does the shapes `sessions.ts` beside this holds.
 * The assertions are types: `npm run typecheck:tests` fails when a shape drifts.
 */
import type * as Ui from '../../../packages/myco-server/ui/src/features/sessions/wire.ts';
import type { sessions_getSession as getSession } from '../../../packages/myco-server/src/read/catalog/sessions.ts';
import type { listSessionTurns } from '../../../packages/myco-server/src/read/document-catalog.ts';
import type { documentPromptTools, documentTurnDetail } from '../../../packages/myco-server/src/content/session-turns.ts';
import type { RawResourceReader } from '../../../packages/myco-server/src/core/raw-resources.ts';
import type { listSessionArtifacts } from '../../../packages/myco-server/src/read/session-artifacts.ts';
import type { sessionCommits } from '../../../packages/myco-server/src/read/session-commits.ts';
import type { sessionFiles } from '../../../packages/myco-server/src/read/session-files.ts';

/** What a read answers once it found its session. */
type Answer<Read extends (...args: never[]) => unknown> = Exclude<Awaited<ReturnType<Read>>, null | 'stale' | Response>;

// Each is an assignment, so a shape that drifts names its field.
declare const session: Answer<typeof getSession>;
declare const turn: Answer<typeof listSessionTurns>['rows'][number];
declare const detail: Answer<typeof documentTurnDetail>;
declare const tools: Answer<typeof documentPromptTools>;
declare const files: Answer<typeof sessionFiles>;
declare const commits: Answer<typeof sessionCommits>;
declare const artifact: Answer<typeof listSessionArtifacts>['rows'][number];
declare const transcript: Answer<typeof RawResourceReader.transcriptPage>['transcripts'][number];

export const READS = () => [
  session satisfies Ui.SessionRow,
  turn satisfies Ui.TurnRow,
  detail satisfies Ui.TurnDetail,
  tools satisfies Ui.DocumentPage<Ui.ToolCallRow>,
  files satisfies Ui.SessionFilesPage,
  commits satisfies Ui.SessionCommits,
  artifact satisfies Ui.SessionArtifact,
  transcript satisfies Ui.TranscriptRecord,
];
