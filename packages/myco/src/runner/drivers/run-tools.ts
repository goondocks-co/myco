/**
 * The tools the run's own server serves this run, read from the server itself.
 *
 * A harness names a tool of the run's server in its own way, and a name alone
 * cannot tell the run's server from another server with a similar name. The
 * run's credential lists exactly the tools the run is allowed, so a driver that
 * has to recognise the run's tools by name compares against this list.
 */
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { maskedMcpRequests, withMcpClient } from '../../mcp/client-call.js';

/** Where the run's server is, and the headers that carry the run's credential. */
export interface RunServer {
  mycoHome?: string;
  url: string;
  headers: Record<string, string>;
}

/** The names of the tools the run's server serves, or why they could not be read. */
export type RunTools = { ok: true; names: ReadonlySet<string> } | { ok: false; reason: string };

/**
 * Every tool the run's server lists for the run's credential; the client reads
 * every page. The listing stops when `signal` aborts, and is answered as a
 * failure then.
 */
export async function listRunTools(server: RunServer, signal: AbortSignal): Promise<RunTools> {
  const transport = new StreamableHTTPClientTransport(new URL(server.url), maskedMcpRequests(server.headers, server.mycoHome));
  const listed = await withMcpClient(transport, async (client, options) => new Set((await client.listTools(undefined, options)).tools.map((tool) => tool.name)), { signal });
  return listed.ok ? { ok: true, names: listed.value } : { ok: false, reason: `${listed.error.code}: ${listed.error.message}` };
}
