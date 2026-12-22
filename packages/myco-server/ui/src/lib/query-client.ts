import { focusManager, MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';
import { ApiError, isServerUpdating, SignedOutError } from './api';
import { MOVING_MS } from './live';

/** The query key the auth gate reads; every other query's 401 hands the view back to it. */
export const ME_KEY = ['me'] as const;
/** The heartbeat's key, whose answer carries the scope the server read it with. */
export const WORK_NOW_KEY = 'work-now';

/** What `/auth/me` says of who is asking. */
interface Viewer { sub: string; owner: boolean; member: { id: string; role: string } | null; viewerScope?: string | null }
/** Whom the server answers as: an answer read as one of these is never shown to another. */
export const viewerOf = ({ sub, owner, member, viewerScope }: Viewer): string => JSON.stringify([sub, owner, member?.id, member?.role, viewerScope]);

/**
 * The one query client the dashboard runs on. A session that ends while the
 * dashboard is open surfaces as a 401 on some later read; re-asking `/auth/me`
 * hands the whole view back to the gate — and `/auth/me`'s own 401 asks nothing
 * again, or a signed-out visitor's browser would ask forever. A 403 that says the viewer is no administrator asks it
 * too, on a read or a change: their role may have changed. So does a heartbeat read with another
 * scope than `/auth/me` last gave, and one refused right after one that was answered: the viewer joined or left a
 * Project. Once it answers for another viewer, whatever was read for the one before is gone.
 */
/**
 * A 4xx is the server's answer to the request as made — a missing session, a
 * refused write, a signed-out visitor — and is a state to render, never a
 * request to ask again. A 5xx or a connection that never answered is asked
 * twice more while the tab is in view. A retry waits for the tab to be in view,
 * so one asked from a hidden tab would hold its page on the loading state for
 * as long as the tab stays hidden: there the failure is rendered at once, and
 * the refetch a returning tab makes asks again. A server that says it is
 * updating is asked until it answers, and a hidden tab waits: its reads keep
 * what they held, and none of them fails.
 */
export function shouldRetry(count: number, error: unknown): boolean {
  if (isServerUpdating(error)) return true;
  if (error instanceof ApiError && error.status < 500) return false;
  if (!focusManager.isFocused()) return false;
  return count < 2;
}

/** How long before a failed read is asked again: an update at a steady pace, anything else after a growing wait. */
const retryWait = (count: number, error: unknown): number => (isServerUpdating(error) ? MOVING_MS : Math.min(1_000 * 2 ** count, 30_000));

export function createQueryClient(overrides: { retryDelay?: number } = {}): QueryClient {
  let viewer: string | null = null;
  let scope: string | null | undefined;
  /** The heartbeats whose last answer was no refusal, by their query. */
  const beating = new Set<string>();
  const askAgain = (error: unknown) => {
    if (error instanceof SignedOutError || (error instanceof ApiError && error.code === 'not_admin')) void client.invalidateQueries({ queryKey: ME_KEY });
  };
  // A change an update refused starts the heartbeat's read, which meets the update too and says so for the whole page.
  const refused = (error: unknown) => {
    if (isServerUpdating(error)) void client.invalidateQueries({ queryKey: [WORK_NOW_KEY] });
    else askAgain(error);
  };
  const client: QueryClient = new QueryClient({
    mutationCache: new MutationCache({ onError: refused }),
    queryCache: new QueryCache({
      onSuccess: (data, query) => {
        if (query.queryKey[0] === WORK_NOW_KEY) {
          beating.add(query.queryHash);
          const read = (data as { viewerScope?: string }).viewerScope;
          if (viewer !== null && read !== undefined && read !== scope) void client.invalidateQueries({ queryKey: ME_KEY });
        }
        if (query.queryKey[0] !== ME_KEY[0]) return;
        const before = viewer;
        viewer = viewerOf(data as Viewer);
        scope = (data as Viewer).viewerScope;
        if (before !== null && before !== viewer) client.removeQueries({ predicate: ({ queryKey }) => queryKey[0] !== ME_KEY[0] });
      },
      onError: (error, query) => {
        const left = error instanceof ApiError && error.status >= 400 && error.status < 500 && beating.delete(query.queryHash);
        if (left) void client.invalidateQueries({ queryKey: ME_KEY });
        else if (query.queryKey[0] !== ME_KEY[0]) askAgain(error);
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: shouldRetry,
        retryDelay: overrides.retryDelay ?? retryWait,
      },
    },
  });
  return client;
}
