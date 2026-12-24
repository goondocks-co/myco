/** The one list of who does Myco's work, and the tests of its logins, for an administrator's own sign-in. */
import { LOGIN_KINDS, type AgentTest, type SaveAgents, type StartTest } from '@goondocks/myco-shared/agents-list';
import { agentsListContract } from '@goondocks/myco-shared/agents-list-contract';
import { administerAgents } from '../auth/operation-handler.js';
import { record } from '../core/deployment-settings.js';
import { MAX_ENTRIES } from '../core/agents-save.js';
import { notFound, ok } from './scope.js';

const MAX_LOGIN_CHARS = 4096;
const ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const isId = (value: unknown): value is string => typeof value === 'string' && ID_SHAPE.test(value);

const STATUS: Readonly<Record<string, number>> = { malformed: 400, revision_required: 428, login_not_for_agent: 400, unknown_runner: 404, unknown_login: 404 };
/** Nothing was changed: the code, why, and what to do next. */
const refused = ({ refused: reason, ...rest }: { refused: string; detail: string }): Response => Response.json({ applied: false, reason, ...rest }, { status: STATUS[reason] ?? 409 });
const malformed = (detail: string): Response => refused({ refused: 'malformed', detail });

const unknownFields = (fields: Readonly<Record<string, unknown>>, known: readonly string[]): string | null => {
  const extra = Object.keys(fields).filter(field => !known.includes(field));
  return extra.length === 0 ? null : `unknown field ${extra[0]!.slice(0, 64)}; expected ${known.join(', ')}`;
};

/** `GET /api/agents`: the list, its logins, and how each entry stands on each runner. */
export const handleAgentsList = administerAgents('agents', () => undefined, list => Response.json(list, { headers: { 'cache-control': 'no-store' } }), agentsListContract.answer);

type AskedEntry = NonNullable<SaveAgents['entries']>[number];
function askedEntry(value: unknown): AskedEntry | string {
  const entry = record(value);
  if (entry === null) return 'each entry is an object';
  const extra = unknownFields(entry, ['id', 'testId', 'agent', 'models', 'efforts']);
  if (extra !== null) return extra;
  if (!isId(entry.agent)) return 'each entry names its agent';
  if ((entry.id !== undefined && !isId(entry.id)) || (entry.testId !== undefined && !isId(entry.testId))) return 'an entry’s id and testId are the ids GET /api/agents and POST /api/agents/tests answered';
  if ((entry.models !== undefined && record(entry.models) === null) || (entry.efforts !== undefined && record(entry.efforts) === null)) return 'models and efforts are objects by size of work: low, default and high';
  return entry as unknown as AskedEntry;
}

/** `PUT /api/agents`: the server's whole list, or one runner's own, against the revision it was made from. */
export const handleSaveAgents = administerAgents('saveAgents', ({ form, fields }) => {
  if (form !== 'object') return malformed('Send the fields as one object');
  const extra = unknownFields(fields, ['revision', 'runnerId', 'entries', 'acceptBilled']);
  if (extra !== null) return malformed(extra);
  const { revision, runnerId, entries, acceptBilled } = fields;
  if (revision === undefined) return refused({ refused: 'revision_required', detail: 'Every change carries the revision it was made on. Read it from GET /api/agents, then send it as revision' });
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return malformed('revision is the whole number GET /api/agents answered');
  if (runnerId !== undefined && !isId(runnerId)) return malformed('runnerId names a runner');
  if (acceptBilled !== undefined && !(Array.isArray(acceptBilled) && acceptBilled.length <= MAX_ENTRIES && acceptBilled.every(isId))) return malformed('acceptBilled is a list of login ids');
  if (entries !== null && !(Array.isArray(entries) && entries.length <= MAX_ENTRIES)) return malformed(`entries is a list of at most ${MAX_ENTRIES}, or null to give a runner the server’s list`);
  const asked = entries === null ? null : entries.map(askedEntry);
  const wrong = asked?.find(entry => typeof entry === 'string');
  if (wrong !== undefined) return malformed(wrong as string);
  return { revision, entries: asked as AskedEntry[] | null, ...(runnerId === undefined ? {} : { runnerId }), ...(acceptBilled === undefined ? {} : { acceptBilled: acceptBilled as string[] }) };
}, saved => 'refused' in saved ? refused(saved) : ok({ applied: true, revision: saved.revision }));

/** The login a test names: one this server has, or a new one, whose value is read here and answered nowhere. */
function askedLogin(value: unknown): StartTest['login'] | string {
  const login = record(value);
  if (login === null) return 'login is an object: an id, or a kind and a name';
  if ('id' in login) return isId(login.id) && Object.keys(login).length === 1 ? { id: login.id } : 'a login named by id carries its id alone';
  const kind = LOGIN_KINDS.find(known => known === login.kind);
  if (kind === undefined || typeof login.name !== 'string' || Object.keys(login).some(field => !['kind', 'name', 'value'].includes(field))) return `a new login carries a kind of ${LOGIN_KINDS.join(', ')}, a name, and for a token or a key its value`;
  if (login.value === undefined) return { kind, name: login.name };
  if (typeof login.value !== 'string' || login.value.length > MAX_LOGIN_CHARS) return `value is text of at most ${MAX_LOGIN_CHARS} characters`;
  return { kind, name: login.name, value: login.value };
}

/** `POST /api/agents/tests`: try an agent with a login on a runner before anything is saved. */
export const handleStartAgentTest = administerAgents('startAgentTest', ({ form, fields }) => {
  if (form !== 'object') return malformed('Send the fields as one object');
  const extra = unknownFields(fields, ['agent', 'login', 'runnerId']);
  if (extra !== null) return malformed(extra);
  if (!isId(fields.agent)) return malformed('agent names the agent to test');
  if (fields.runnerId !== undefined && !isId(fields.runnerId)) return malformed('runnerId names a runner');
  const login = askedLogin(fields.login);
  return typeof login === 'string' ? malformed(login) : { agent: fields.agent, login, ...(fields.runnerId === undefined ? {} : { runnerId: fields.runnerId }) };
}, started => 'refused' in started ? refused(started) : ok(started));

const testNamed = ({ params }: { params: Record<string, string> }) => ({ id: params.testId ?? '' });
const testAnswer = (test: AgentTest | null): Response => test === null ? notFound() : Response.json(test, { headers: { 'cache-control': 'no-store' } });
/** `GET /api/agents/tests/{testId}`: how a test goes. */
export const handleAgentTest = administerAgents('agentTest', testNamed, testAnswer);

/** `DELETE /api/agents/tests/{testId}`: cancel a test that still goes, and answer how it ended. */
export const handleCancelAgentTest = administerAgents('cancelAgentTest', testNamed, testAnswer);
