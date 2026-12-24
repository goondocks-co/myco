import { useState } from 'react';
import type { AgentsList, Login } from '@goondocks/myco-shared/agents-list';
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import { harnessesReading, type SecretSlotName } from '@goondocks/myco-shared/secret-slots';
import { Button } from '../../../design';
import { harnessLabel } from '../../../lib/harness';
import { listed, whenWithTime } from '../../today/words';
import { AgentDialog, type AgentTask } from '../agents/AgentDialog';
import { useListChanges } from '../agents/use-list-changes';
import { capital, endWords, entriesOf, loginIsTheProblem, PAYS_WORDS } from '../agents/words';
import { ConnectionRow } from './ConnectionRow';
import type { SecretRow } from './wire';

/** Whether an agent on some list uses a login; one that none does is a stored key, with its row among the keys. */
const doesAgentWork = (login: Login): boolean => login.usedBy.entries.length > 0;

/** Whether a stored key is the login of an agent, and so has its row already: for the same provider, with the same first and last characters. */
export function loginHolds(logins: readonly Login[], secret: SecretRow): boolean {
  const providers = [secret.name, ...harnessesReading(secret.name as SecretSlotName).map((agent) => HARNESS_CREDENTIALS[agent]?.provider)];
  return secret.maskedValue !== null && logins.some((login) => doesAgentWork(login) && providers.includes(login.provider) && login.masked === secret.maskedValue);
}

/** Every place a login is used: an agent, on the server's list or on one runner's own. */
function usesOf(list: AgentsList, login: Login) {
  const scopes: Array<string | null> = [null, ...Object.keys(list.ownLists)];
  const uses = scopes.flatMap((scope) => entriesOf(list, scope).filter((entry) => entry.loginId === login.id)
    .map((entry) => ({ scope, entry, on: scope === null ? null : list.runners.find((runner) => runner.id === scope)?.name ?? 'a runner' })));
  // One agent on one list is one use, however often the list names it with this login.
  return uses.filter((use, index) => uses.findIndex((other) => other.scope === use.scope && other.entry.agent === use.entry.agent) === index);
}

/** One row per agent's login: its name, what uses it, who pays, when it last worked or why it can't, and a way to replace it. */
export function LoginRows({ list }: { list: AgentsList }) {
  const changes = useListChanges();
  const [task, setTask] = useState<AgentTask | null>(null);
  const now = Date.now();
  return (
    <>
      {list.logins.filter(doesAgentWork).map((login) => {
        const uses = usesOf(list, login);
        const used = [...uses.map(({ entry, on }) => `${harnessLabel(entry.agent)}${on === null ? '' : ` on ${on}`}`), ...login.usedBy.other.map((use) => use.charAt(0).toLowerCase() + use.slice(1))];
        const standings = list.runners.flatMap((runner) => runner.standings).filter((standing) => uses.some(({ entry }) => entry.id === standing.entryId));
        const failed = standings.find((standing) => standing.state === 'cannot' && standing.problem !== null && loginIsTheProblem(standing));
        const problem = !login.readable ? 'This server can no longer open it. Give it a new one.' : failed?.problem?.words ?? null;
        const ends = endWords(login, now);
        return (
          <ConnectionRow
            key={login.id}
            kind="login"
            label={login.name}
            use={`Used by ${listed(used)}. ${capital(PAYS_WORDS[login.pays])}. ${login.lastWorkedAt === null ? 'Not tried yet.' : `Last worked ${whenWithTime(login.lastWorkedAt, now)}.`}`}
            status={problem !== null ? { words: 'Can’t be used', tone: 'bad' } : login.lastWorkedAt === null ? { words: 'Not tried yet', tone: 'neutral' } : { words: 'Working', tone: 'ok' }}
            note={<>
              {login.masked !== null && <p className="t-mono">{login.masked}</p>}
              {problem !== null && <p className="t-small text-bad">{problem}</p>}
              {ends !== null && <p className="t-small text-warn">{ends}</p>}
            </>}
            actions={uses.map(({ scope, entry, on }) => (
                <Button key={`${scope} ${entry.id}`} size="sm" aria-label={`Replace ${login.name} for ${harnessLabel(entry.agent)}${on === null ? '' : ` on ${on}`}`} onClick={() => setTask({ mode: 'login', scope, entry, everywhere: true })}>
                  {uses.length === 1 ? 'Replace' : `Replace for ${harnessLabel(entry.agent)}${on === null ? '' : ` on ${on}`}`}
                </Button>
              ))}
          />
        );
      })}
      {changes.error !== null && task === null && <p role="alert" className="px-s4 py-s3 t-small text-bad">{changes.error}</p>}
      {task !== null && <AgentDialog task={task} list={list} works changes={changes} onClose={() => setTask(null)} />}
      {changes.shown}
    </>
  );
}
