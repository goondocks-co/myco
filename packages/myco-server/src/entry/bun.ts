/**
 * The self-hosted entry point: wiring only.
 *
 * It assembles a `ServerEnv` from the storage an operator mounted and hands every
 * request to the same shared handler the hosted entry point uses. Every behavior
 * lives in the core; nothing here decides anything.
 *
 * It does not apply migrations. A deployment is migrated by its own lifecycle
 * command, and this refuses to serve an unmigrated volume rather than answering
 * requests against one.
 */
import { DIRECT_TITLE_BUDGET_MS, DIRECT_TITLE_SETTLEMENT_MS } from '../core/completion/provider.js';
import type { Database } from 'bun:sqlite';
import { createServer, type ServerDeps } from '../pipeline.js';
import { assertPeoplePlaced, assertSchemaCurrent, openDatabase } from '../platform/bun/database.js';
import { sweepPartialObjects } from '../platform/bun/blobs.js';
import { serverEnvFromBunConfig, type BunServerConfig, type BunServerEnv } from '../platform/bun/env.js';
import { startBunWake } from '../platform/bun/wake.js';
import { withStaticAssets, withStaticMap, type StaticAssets } from '../platform/bun/static.js';
import { socketSourceOf, trustedProxySourceOf, type AddressableServer, type TrustedProxyConfig } from '../platform/bun/source.js';
import {
  LOOPBACK_V4,
  LOOPBACK_V6,
  assertBothLoopbackFamiliesBound,
  assertLoopbackLiteral,
  loopbackHostAdmission,
} from '../platform/bun/loopback.js';

export interface BunServerOptions extends Omit<BunServerConfig, 'sqlite'>, TrustedProxyConfig {
  /** Path to the SQLite database on the mounted volume. */
  databasePath: string;
  port?: number;
  /**
   * Where the client address comes from. `socket` for a deployment reached
   * directly, which no caller can forge; `proxy` for one behind a reverse proxy,
   * which additionally requires the operator to declare the trusted header. A
   * deployment that declares neither establishes no identity and serves nothing
   * but health, rather than metering traffic by a value a caller chose.
   */
  sourceFrom?: 'socket' | 'proxy';
  /**
   * Which #909 transport this deployment serves.
   *
   * `loopback` is C-local: both loopback literals bound, plus a Host allowlist.
   * A loopback socket answers a request carrying any Host, which a page on this
   * machine uses to steer a browser at the deployment.
   *
   * `proxy` is C-remote: still loopback-bound, keeping the proxy-to-backend leg
   * off the network. The Host is the deployment's public authority, owned by
   * the operator's proxy.
   */
  transport?: 'loopback' | 'proxy';
  /**
   * Which addresses to bind.
   *
   * `loopback` (the default) binds both loopback literals or refuses, which is
   * the host-process shape. `all` binds every address in the current network
   * namespace, which is the container shape: published ports reach the
   * namespace's `eth0`, never its loopback, so a container binding loopback
   * answers nothing. `all` relies on the namespace plus loopback-qualified
   * publishing for the same restriction.
   */
  bind?: 'loopback' | 'all';
  /** Directory holding the dashboard's static build. Absent, the deployment serves no dashboard and answers every unowned path as the server does. */
  uiDir?: string;
  /**
   * The dashboard's static build as bytes the deployment already holds, for one
   * that carries the shell rather than mounting it. Takes precedence over
   * `uiDir`; a deployment supplies one or neither.
   */
  uiAssets?: StaticAssets;
  /** Whether the process runs the wake loop. A test or a parity target that drives the tick by route passes false. */
  wakeLoop?: boolean;
  /** The origin for a listener whose port is chosen at bind, resolved once the socket is bound; a test double for `origin`. */
  originOf?: (port: number) => string;
  /** Outbound OAuth requests; defaults to the runtime's fetch. */
  fetchImpl?: ServerDeps['fetchImpl'];
}

export interface BunHandler {
  fetch(request: Request): Promise<Response>;
  /** Private dispatch retains authentication with a process-owned source identity. */
  handleInProcess(request: Request): Promise<Response>;
  /** The assembled environment this handler answers against, for a caller that acts on the Deployment beside serving it. */
  env: BunServerEnv;
  /** Binds the listening server, which is what can report a socket address. */
  bind(server: AddressableServer): void;
  /** Stops the wake loop and waits for a tick in flight, then for work deferred past an answer, then closes the store. */
  close(): Promise<void>;
}

/** The request handler for a self-hosted deployment, without binding a socket, so a test drives it exactly as the hosted entry point is driven. */
export async function createBunHandler(options: BunServerOptions): Promise<BunHandler> {
  const sqlite: Database = openDatabase(options.databasePath, options.native);
  try {
    await assertSchemaCurrent(sqlite);
    await assertPeoplePlaced(sqlite);
  } catch (err) {
    sqlite.close();
    throw err;
  }
  await sweepPartialObjects(options.blobDir);
  const env = serverEnvFromBunConfig({ ...options, sqlite });
  const loop = options.wakeLoop === false ? null : startBunWake(env);
  let bound: AddressableServer | null = null;
  const sourceOf = options.sourceFrom === 'socket' ? socketSourceOf(() => bound) : trustedProxySourceOf(options);
  const server = createServer({ now: () => Date.now(), sourceOf, fetchImpl: options.fetchImpl ?? fetch });
  const inProcessRequests = new Set<Promise<Response>>();
  const internal = createServer({ now: () => Date.now(), sourceOf: () => 'in-process', fetchImpl: options.fetchImpl ?? fetch });
  const core = (request: Request) => server.handleRequest(request, env);
  return {
    env,
    handleInProcess: async (request) => {
      request.signal.throwIfAborted();
      const stopped = Promise.withResolvers<Response>();
      const onAbort = () => stopped.reject(request.signal.reason);
      request.signal.addEventListener('abort', onAbort, { once: true });
      const work = internal.handleRequest(request, env);
      inProcessRequests.add(work);
      void work.then(() => inProcessRequests.delete(work), () => inProcessRequests.delete(work));
      try { return await Promise.race([work, stopped.promise]); }
      finally { request.signal.removeEventListener('abort', onAbort); }
    },
    fetch: options.uiAssets !== undefined ? withStaticMap(options.uiAssets, core)
      : options.uiDir === undefined ? core : withStaticAssets(options.uiDir, core),
    bind: (listening: AddressableServer) => { bound = listening; if (options.originOf !== undefined && typeof listening.port === 'number') env.origin = options.originOf(listening.port); },
    close: async () => {
      try {
        await loop?.stop();
        const settled = await Promise.allSettled(inProcessRequests);
        await env.settle();
        const errors = settled.filter(result => result.status === 'rejected').map(result => result.reason);
        if (errors.length > 0) throw new AggregateError(errors, 'in-process requests failed during shutdown');
      } finally { sqlite.close(); }
    },
  };
}

export async function serve(options: BunServerOptions): Promise<{ port: number; stop(): Promise<void>; env: BunServerEnv; handleInProcess: BunHandler['handleInProcess'] }> {
  const loopbackOnly = (options.transport ?? 'loopback') === 'loopback';
  const allowsHost = loopbackOnly ? loopbackHostAdmission(options.bind === 'all' ? options.origin : undefined) : null;
  const handler = await createBunHandler(options);

  // Resolved after the first bind. Port 0 asks the kernel to choose, and the
  // second family lands on the SAME port: two families on two ports is not one
  // deployment. An origin with no configured authority uses the bound port.
  let servingPort = options.port ?? 8787;

  // The runtime's own fallback page embeds the thrown message and surrounding
  // source. Nothing this server answers may disclose either, so the fallback is
  // turned off and replaced with the same bodiless refusal the core would give.
  const fetchImpl = loopbackOnly
    ? (request: Request): Response | Promise<Response> => (
      allowsHost!(request.headers.get('host'), servingPort)
        ? handler.fetch(request)
        // Bodiless. A distinguishing message tells a prober which Host values
        // this deployment answers.
        : new Response(null, { status: 421 })
    )
    : handler.fetch;

  const listen = (hostname: string, port: number) => {
    assertLoopbackLiteral(hostname);
    return Bun.serve({ hostname, port, development: false, idleTimeout: (DIRECT_TITLE_BUDGET_MS + DIRECT_TITLE_SETTLEMENT_MS) / 1000, error: () => new Response(null, { status: 503 }), fetch: fetchImpl });
  };

  // Both families or none: a half-bound loopback surface leaves the other
  // family free for another process to claim (#835). Anything already bound is
  // torn down, leaving no listener behind a refusal.
  const servers: ReturnType<typeof Bun.serve>[] = [];
  const boundFamilies: string[] = [];
  try {
    if ((options.bind ?? 'loopback') === 'all') {
      const server = Bun.serve({
        hostname: '::', port: servingPort, development: false,
        idleTimeout: (DIRECT_TITLE_BUDGET_MS + DIRECT_TITLE_SETTLEMENT_MS) / 1000,
        error: () => new Response(null, { status: 503 }),
        fetch: fetchImpl,
      });
      servingPort = Number(server.port);
      servers.push(server);
    } else {
      for (const family of [LOOPBACK_V4, LOOPBACK_V6]) {
        const server = listen(family, servingPort);
        servingPort = Number(server.port);
        servers.push(server);
        boundFamilies.push(family);
      }
      assertBothLoopbackFamiliesBound(boundFamilies);
    }
  } catch (err) {
    const stopped = await Promise.allSettled(servers.map(server => server.stop()));
    const failures = stopped.filter(result => result.status === 'rejected').map(result => result.reason);
    try { await handler.close(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError([err, ...failures], 'Server bind and cleanup failed');
    throw err;
  }

  handler.bind(servers[0]!);
  return {
    port: servingPort,
    env: handler.env,
    handleInProcess: handler.handleInProcess,
    /**
     * Drain, then close.
     *
     * `Bun.serve().stop()` stops accepting and resolves once in-flight requests
     * finish. The database handle closes after that resolves. Closing it first
     * leaves a request mid-query against a closed connection, answering 500 to
     * a caller the orchestrator asked to let finish.
     */
    stop: async () => {
      await Promise.all(servers.map((server) => server.stop()));
      await handler.close();
    },
  };
}
