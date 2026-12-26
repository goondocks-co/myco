import { describe, expect, it } from 'bun:test';
import { ApiError, refusedWords, SignedOutError } from '../../packages/myco-server/ui/src/lib/api';
import { shouldRetry } from '../../packages/myco-server/ui/src/lib/query-client';

describe('dashboard query retry', () => {
  it('keeps the status, the server\'s error code and the body, and never carries the server\'s sentence as its message', () => {
    const body = { error: 'bad_request', reason: 'The backup exceeds the supported size.' };
    const error = new ApiError(400, body);
    expect({ message: error.message, code: error.code, status: error.status }).toEqual({ message: 'server answered 400', code: 'bad_request', status: 400 });
    expect(error.body).toBe(body);
    expect(new ApiError(409, { message: 'Update the Deployment first.' }).message).toBe('server answered 409');
    for (const raw of [null, '<html>proxy error</html>', { error: 123 }, { error: ' ' }]) {
      expect({ message: new ApiError(503, raw).message, code: new ApiError(503, raw).code }).toEqual({ message: 'server answered 503', code: undefined });
    }
  });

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

  it('asks twice more after a 5xx or a connection that never answered', () => {
    expect(shouldRetry(0, new ApiError(503, null))).toBe(true);
    expect(shouldRetry(1, new ApiError(503, null))).toBe(true);
    expect(shouldRetry(2, new ApiError(503, null))).toBe(false);
    expect(shouldRetry(0, new TypeError('Failed to fetch'))).toBe(true);
    expect(shouldRetry(2, new TypeError('Failed to fetch'))).toBe(false);
  });
});
