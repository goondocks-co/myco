import { expect } from 'bun:test';

interface Answer { status: number; body: any }

/** Asks for a restore as `post` sends it, and continues an accepted one until its outcome is final, including a wake finishing before the next request. */
export async function settledRestore<T = any>(post: (path: string, body: unknown) => Promise<Answer>, path: string, body: unknown): Promise<{ status: number; body: T }> {
  const answer = await post(path, body);
  if (answer.status === 202) return settledRestore<T>(post, `/api/backups/restores/${answer.body.job.id}/continue`, {});
  if (answer.status === 409 && answer.body.error === 'restore_ended') {
    expect(answer.body.job?.state).toBe('complete');
    return { status: 200, body: { ...answer.body.job.outcome, applied: true } };
  }
  return answer;
}
