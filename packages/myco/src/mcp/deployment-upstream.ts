import { memberServerDialUrl } from '@myco/member/server-url.js';
/**
 * The Deployment as an MCP upstream: where the member's tool calls go when
 * the command declares a credential source.
 *
 * `myco mcp --credential registry|env` and `myco tool … --credential …` reach
 * the Deployment's `/mcp` over the member credential — the same record the
 * hooks capture with — and never the local daemon. The source is declared on
 * the command line, as it is for every member hook (`member/credential.ts`),
 * so a settings block cannot redirect a bridge that was installed for the
 * registry. Nothing here refreshes a credential: the hooks' refresh path is
 * the one writer of the registry entry, and a bridge that meets a stale token
 * re-reads the entry the next time it rebuilds its upstream.
 */
import { memberHomeFor } from '../member/home-for-folder.js';
import { maskedMcpRequests } from './client-call.js';
import { StreamableHTTPClientTransport, type FetchLike } from '@modelcontextprotocol/client';
import { deploymentScopedHeaders, memberHeaders, type CredentialSource } from '../member/constants.js';
import { deploymentUrl } from '../member/registry.js';
import { soleDeploymentMembership } from '../member/token-pairing.js';
import { parseCredentialFlag, resolveCredential, type CredentialOptions, type CredentialRecord } from '../member/credential.js';
import { CREDENTIAL_FLAG, CREDENTIAL_SOURCES } from '../member/constants.js';

export const MCP_PATH = '/mcp';
export const HEALTH_PATH = '/health';

/** The headers every request to the Deployment carries: the credential, the member protocol, and the Project it acts on. */
export function deploymentHeaders(record: Pick<CredentialRecord, 'token' | 'projectId'>): Record<string, string> {
  return memberHeaders(record);
}

export interface DeploymentUpstream {
  mycoHome: string;
  mcpUrl: URL;
  healthUrl: URL;
  headers: Record<string, string>;
  /** Where the credential came from, for the bridge's own log line. */
  source: CredentialSource;
  projectId?: string;
  serverUrl: string;
}

/** The Deployment upstream for the declared source, or null (with the member's stderr diagnostic) when no credential resolves. */
export function resolveDeploymentUpstream(
  source: CredentialSource,
  opts: CredentialOptions = {},
): DeploymentUpstream | null {
  const mycoHome = opts.mycoHome ?? memberHomeFor(opts.cwd ?? process.cwd(), opts.env).home;
  const record = resolveCredential(source, { ...opts, mycoHome });
  return record === null ? null : upstreamOf(record, source, mycoHome);
}

/** The Deployment upstream a resolved credential record names. */
export function upstreamOf(record: CredentialRecord, source: CredentialSource, mycoHome: string): DeploymentUpstream {
  return upstreamWithHeaders(record.serverUrl, deploymentHeaders(record), source, mycoHome, record.projectId);
}

/** A context-free client can reach only the sole readable Deployment, carrying no Project header. */
export function soleDeploymentUpstream(mycoHome: string): DeploymentUpstream | null {
  const membership = soleDeploymentMembership(mycoHome);
  if (membership === null) return null;
  return upstreamWithHeaders(membership.serverUrl, deploymentScopedHeaders(membership), 'registry', mycoHome);
}

function upstreamWithHeaders(serverUrl: string, headers: Record<string, string>, source: CredentialSource, mycoHome: string, projectId?: string): DeploymentUpstream {
  const base = deploymentUrl(serverUrl);
  return {
    serverUrl: base, projectId, source, headers, mycoHome,
    mcpUrl: new URL(memberServerDialUrl(`${base}${MCP_PATH}`)),
    healthUrl: new URL(memberServerDialUrl(`${base}${HEALTH_PATH}`)),
  };
}

/** A resumed connection to the same Deployment: the hint and protocol version the previous transport held. */
export interface DeploymentResume {
  sessionId: string;
  protocolVersion?: string;
}

/** A fresh client transport to the Deployment's `/mcp`, carrying the member headers on every request, over `fetchImpl` when one is given. */
export function deploymentTransport(
  upstream: DeploymentUpstream,
  extraHeaders: Record<string, string> = {},
  fetchImpl?: FetchLike,
  resume?: DeploymentResume,
): StreamableHTTPClientTransport {
  const requests = maskedMcpRequests({ ...upstream.headers, ...extraHeaders }, upstream.mycoHome, fetchImpl);
  return new StreamableHTTPClientTransport(upstream.mcpUrl, resume === undefined ? requests : { ...requests, sessionId: resume.sessionId, ...(resume.protocolVersion === undefined ? {} : { protocolVersion: resume.protocolVersion }) });
}

/** True when the Deployment answers its health route. */
export async function probeDeploymentHealth(healthUrl: URL): Promise<boolean> {
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(5_000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** The credential flag and its value removed from an argument list; the flag names the Deployment path and is no argument of the verb. */
export function withoutCredentialFlag(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === CREDENTIAL_FLAG) { i++; continue; }
    if (arg.startsWith(`${CREDENTIAL_FLAG}=`)) continue;
    out.push(arg);
  }
  return out;
}

/** True when the command line carries the credential flag at all, whatever its value. */
export const credentialFlagPresent = (argv: readonly string[]): boolean => argv.some((arg) => arg === CREDENTIAL_FLAG || arg.startsWith(`${CREDENTIAL_FLAG}=`));

/**
 * The credential source a command line declares: a known source; null when
 * the flag is absent; a thrown error when the flag is present with an invalid source.
 */
export function declaredCredentialSource(argv: readonly string[]): CredentialSource | null {
  const source = parseCredentialFlag(argv);
  if (source === null && credentialFlagPresent(argv)) {
    throw new Error(`${CREDENTIAL_FLAG} must be one of ${CREDENTIAL_SOURCES.join('|')}`);
  }
  return source;
}

/** Bridge and Deployment liveness: how often the bridge asks the Deployment for its health while idle. Every probe is a metered request to a remote. */
export const DEPLOYMENT_HEARTBEAT_INTERVAL_MS = 60_000;
/** How many rebuild attempts the bridge makes against a Deployment that stopped answering before it answers the agent's waiting request with an error and keeps serving. */
export const DEPLOYMENT_SELF_HEAL_MAX_ATTEMPTS = 8;
