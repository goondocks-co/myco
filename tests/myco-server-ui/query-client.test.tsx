import { describe, expect, it } from 'bun:test';
import { ApiError, refusedWords, SignedOutError } from '../../packages/myco-server/ui/src/lib/api';
import { shouldRetry } from '../../packages/myco-server/ui/src/lib/query-client';

describe('dashboard query retry', () => {

  it('says in words what became of a refused change, the server\'s own sentence only where it wrote one for a person', () => {
    const said = (status: number, body: unknown = null, read = false) => refusedWords(new ApiError(status, body, null, read));
    expect(said(400, { error: 'bad_request', reason: 'prose for an operator' })).toBe('The server did not accept that. Nothing was changed.');
    expect(said(409)).toBe('Something changed meanwhile, so nothing was saved. Reload the page and try again.');
    expect(said(503)).toBe('The server had a problem, and the change may not have been saved. Check before you try again.');
    expect(said(409, { error: 'github_access', reason: 'GitHub refused access to that repository.' })).toBe('GitHub refused access to that repository.');
    expect(said(503, null, true)).not.toContain('change');
  });

  it('never asks again after a 4xx — a missing session, a refusal, a signed-out visitor', () => {
    expect(shouldRetry(0, new ApiError(404, { error: 'not_found' }))).toBe(false);
    expect(shouldRetry(0, new ApiError(403, null))).toBe(false);
    expect(shouldRetry(0, new SignedOutError())).toBe(false);
  });
});
