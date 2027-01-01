import { expect, it } from 'bun:test';
import { readClaimedRun } from '@goondocks/myco-shared/claimed-run';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';

const handed = { projectId: 'proj_1', id: 'run_1', attemptId: 'attempt_1', task: 'title-summary', instruction: 'do it', instructions: null, harness: 'codex',
  runToken: MYCO_TOKENS.run.format('t'.repeat(43)), credentialEnv: {}, timeoutSeconds: 60 };

it('reads a claimed run a newer server adds to, and names the field it cannot read', () => {
  expect(readClaimedRun({ ...handed, later: true })).toMatchObject({ run: handed });
  for (const field of ['projectId', 'id', 'attemptId', 'task', 'instruction', 'harness', 'runToken', 'credentialEnv', 'timeoutSeconds']) {
    expect(readClaimedRun({ ...handed, [field]: undefined })).toEqual({ unreadable: field });
  }
  // The job itself refuses a login it can't read, so no other login ever stands in for it.
  expect(readClaimedRun({ ...handed, login: { id: 'one', kind: 'later' } })).toMatchObject({ run: { login: 'unreadable' } });
});
