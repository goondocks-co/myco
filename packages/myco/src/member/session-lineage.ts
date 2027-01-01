import { isExchange, STARTED_WITH } from '@goondocks/myco-shared/activity/exchange';
import { MAX_ID_CHARS } from '@goondocks/myco-shared/member-protocol';
import { deploymentsDir, startedMembersPath } from './registry.js';
import { ensureMemberDir, readPrivateJson, writePrivateFileAtomic } from './store.js';

/** OpenTelemetry's environment-variable carrier for W3C Baggage. */
export const BAGGAGE_ENV = 'BAGGAGE';
/** The conversation id a launcher places in its child's baggage. */
export const LAUNCH_PARENT_BAGGAGE_KEY = 'gen_ai.conversation.id';

/** W3C list-member grammar: token keys, ASCII baggage octets and optional properties. */
const BAGGAGE_MEMBER = /^[ \t]*([!#$%&'*+.^_`|~0-9A-Za-z-]+)[ \t]*=[ \t]*([\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*)[ \t]*(?:;[ \t]*[!#$%&'*+.^_`|~0-9A-Za-z-]+[ \t]*(?:=[ \t]*[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*[ \t]*)?)*$/;

/** A session id as a launcher can name one: no whitespace or control characters. */
const SESSION_ID_SHAPE = /^[^\s\p{Cc}]+$/u;

/** The members of valid baggage named in `wanted`, decoded. Malformed baggage, or one member with two values, names nothing. */
function baggageMembers(env: NodeJS.ProcessEnv, wanted: readonly string[]): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  const baggage = env[BAGGAGE_ENV];
  if (baggage === undefined || baggage === '') return found;
  const nothing = new Map<string, string>();
  for (const member of baggage.split(',')) {
    const match = BAGGAGE_MEMBER.exec(member);
    if (match === null) return nothing;
    const name = match[1]!;
    if (!wanted.includes(name)) continue;
    let value: string;
    try { value = decodeURIComponent(match[2]!); }
    catch { return nothing; }
    if (found.has(name) && found.get(name) !== value) return nothing;
    found.set(name, value);
  }
  return found;
}

/** The launching conversation named in the baggage, within the wire bound and distinct from this session. */
export function launchParentSession(sessionId: string, env: NodeJS.ProcessEnv): string | undefined {
  const named = baggageMembers(env, [LAUNCH_PARENT_BAGGAGE_KEY]).get(LAUNCH_PARENT_BAGGAGE_KEY);
  if (named === undefined || named.length > MAX_ID_CHARS || !SESSION_ID_SHAPE.test(named) || named === sessionId) return undefined;
  return named;
}

/** The members the Deployment's plugins name: one list for every folder on this machine, also one that is in no Project yet. */
export function startedMembers(serverUrl: string, mycoHome: string): string[] {
  const read = readPrivateJson<unknown>(startedMembersPath(serverUrl, mycoHome));
  return read.ok && Array.isArray(read.value) ? read.value : [];
}

/** Keep the members a Deployment's answer names. An answer that says nothing of them leaves the list as it is, and one that can not be kept costs the rest of it nothing. */
export function keepStartedMembers(serverUrl: string, named: unknown, mycoHome: string): void {
  if (!Array.isArray(named) || String(named) === String(startedMembers(serverUrl, mycoHome))) return;
  try {
    ensureMemberDir(deploymentsDir(mycoHome), mycoHome);
    writePrivateFileAtomic(startedMembersPath(serverUrl, mycoHome), `${JSON.stringify(named)}\n`);
  } catch (error) { process.stderr.write(`[myco] ${error}\n`); }
}

/** The work a tool started this session with, each as `<member>=<value>`: of the members the Deployment's plugins name. Nothing else of the baggage leaves the machine. */
export function startedWith(env: NodeJS.ProcessEnv, members: readonly string[]): string[] | undefined {
  const work = [...baggageMembers(env, members)].filter(([, value]) => isExchange(value)).map(([member, value]) => `${member}=${value}`);
  return work.length === 0 ? undefined : work.slice(0, STARTED_WITH.maxItems);
}
