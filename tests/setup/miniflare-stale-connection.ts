type ProxyFetch = (input: RequestInfo | URL, init?: RequestInit & { session?: Bun.FetchSession }) => Promise<Response>;
type WorkerOptions = { eval?: boolean } & Record<string, unknown>;
type WorkerConstructor = new (script: unknown, options?: WorkerOptions) => object;

/** Source text found only in Miniflare's synchronous bridge script. */
const BRIDGE_SCRIPT_MARKER = 'actualRequire("undici")';
const PROXY_POOL_LIFETIME_MS = 4_000;

/**
 * Keeps proxy requests off connections workerd may have closed; failed writes are never replayed.
 * Each thread retires its pool before workerd's five-second idle close.
 */
function isolateProxyConnections(undici: { fetch: ProxyFetch }, lifetimeMs: number): () => void {
  const previous = undici.fetch;
  const original = Symbol.for('myco.test.platform-proxy.fetch');
  const send = (undici as typeof undici & { [original]?: ProxyFetch })[original] ?? previous;
  Object.assign(undici, { [original]: send });
  const session = new Bun.FetchSession();
  let openedAt = performance.now();
  undici.fetch = (input, init) => {
    const url = new URL(typeof input === 'object' && 'url' in input ? input.url : String(input));
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || url.pathname !== '/cdn-cgi/local/platform-proxy') return send(input, init);
    // A proxy GET collects a promise started on the synchronous bridge. While workerd runs
    // that query, the waiting connection can reach its idle close before workerd accepts the GET.
    if (input instanceof Request && input.headers.get('MF-Op') === 'GET') return send(input, { ...init, keepalive: false });
    const now = performance.now();
    if (now - openedAt >= lifetimeMs) {
      session.close();
      openedAt = now;
    }
    return send(input, { ...init, session });
  };
  return () => { undici.fetch = previous; session.close(); };
}

/** Pool direct platform-proxy calls in the test process and in Miniflare’s synchronous bridge. */
export function installLocalProxyConnections(lifetimeMs = PROXY_POOL_LIFETIME_MS): () => void {
  const restoreFetch = isolateProxyConnections(require('undici'), lifetimeMs);
  const threads = require('node:worker_threads') as { Worker: WorkerConstructor };
  const OriginalWorker = threads.Worker;
  threads.Worker = class extends OriginalWorker {
    constructor(script: unknown, options?: WorkerOptions) {
      const bridge = options?.eval === true && typeof script === 'string' && script.includes(BRIDGE_SCRIPT_MARKER);
      super(bridge ? `(${isolateProxyConnections.toString()})(require("undici"),${lifetimeMs});\n${script}` : script, options);
    }
  };
  return () => { threads.Worker = OriginalWorker; restoreFetch(); };
}
