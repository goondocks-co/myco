import { useState } from 'react';
import { SECRET_SLOTS } from '@goondocks/myco-shared/secret-slots';
import { ActionLink, Button, Dialog, DialogContent, ErrorState, LoadingState, Select } from '../../../design';
import { useAgentsList } from '../../../hooks/use-agents';
import { useProjects } from '../../../hooks/use-projects';
import { useDecisionModels, useSecrets, useSettings } from '../../../hooks/use-settings';
import { isArchived } from '../../../lib/api';
import { PROJECT_SETTINGS_ANCHORS, PROJECT_SETTINGS_SUFFIX, projectPath } from '../../../routes/nav';
import { AdminSection, RowCard, useAnchorScroll } from '../AdminFrame';
import { CREDENTIALS_ANCHOR } from './Credentials';
import { TELEMETRY_ANCHOR } from './TelemetryKeys';
import { useGitHubAppSetup } from '../../../hooks/use-settings';
import { KeyRows } from './Credentials';
import { GitHubRow } from './GitHubApp';
import { KeyForm } from './KeyDialog';
import { loginHolds, LoginRows } from './LoginRows';
import { TelemetryKeyForm, TelemetryRows, useTelemetryKeys } from './TelemetryKeys';

/** The kinds of connection a person can add, each with only its own fields. */
const KINDS = [
  { id: 'key', label: 'A model key', detail: 'A key for quick jobs, search or decision models. A login for an agent is added on Agents, where it is tested first.' },
  { id: 'launcher', label: 'A launcher that reports activity', detail: 'A tool that starts agents and reports which session started which. Choose how long its key lasts.' },
  { id: 'project', label: 'An agent that reads one project from outside', detail: 'A key for one project, made in that project’s settings.' },
] as const;
type Kind = (typeof KINDS)[number]['id'];

/**
 * Connections: everything Myco holds a credential for. First every login and key: each agent's login with what uses it
 * and when it last worked, and the keys other parts use. Then GitHub and what reports activity, and one way to add another.
 */
export function Connections() {
  const secrets = useSecrets();
  const settings = useSettings();
  const agents = useAgentsList();
  const decisions = useDecisionModels();
  const telemetry = useTelemetryKeys();
  const github = useGitHubAppSetup();
  const [adding, setAdding] = useState(false);
  useAnchorScroll(!agents.isPending && !secrets.isPending && !telemetry.isPending && !github.isPending);
  const uses = { quickJobs: settings.data?.quickJobs ?? null, embedding: settings.data?.embedding ?? null, decisions: decisions.data ?? null };
  return (
    <>
      <AdminSection id={CREDENTIALS_ANCHOR} title="Every login and key" description="The same logins the Agents page uses. Replacing one here changes it there.">
        <RowCard label="Every login and key">
          {agents.isPending ? <LoadingState label="Loading logins" count={2} />
            : agents.isError ? <ErrorState error={agents.error} onRetry={() => void agents.refetch()}><p>The agents’ logins couldn’t be read.</p></ErrorState>
            : <LoginRows list={agents.data} />}
          {secrets.isPending ? <LoadingState label="Loading keys" count={2} />
            : secrets.isError ? <ErrorState error={secrets.error} onRetry={() => void secrets.refetch()} />
            : <KeyRows secrets={secrets.data.secrets.filter((secret) => !loginHolds(agents.data?.logins ?? [], secret))} uses={uses} />}
          {agents.data?.logins.every((login) => login.usedBy.entries.length === 0) && secrets.isSuccess && !secrets.data.secrets.some((secret) => secret.configured) && <p className="px-s4 py-s4 t-small text-muted">No logins yet.</p>}
        </RowCard>
      </AdminSection>
      <AdminSection id="connections" title="What else is connected">
        <RowCard label="What else is connected">
          <GitHubRow />
          <div id={TELEMETRY_ANCHOR} className="scroll-mt-s6" />
          {telemetry.isPending ? <LoadingState label="Loading telemetry keys" />
            : telemetry.isError ? <ErrorState error={telemetry.error} onRetry={() => void telemetry.refetch()} />
            : <TelemetryRows {...telemetry.data} />}
          <div className="flex flex-col gap-s3 px-s4 py-s4 sm:flex-row sm:items-center sm:justify-between sm:gap-s6">
            <p className="max-w-measure t-small text-muted">Add a key for quick jobs, search or decision models, an agent that reads one project from outside, or a launcher that reports activity.</p>
            <Button variant="primary" className="shrink-0" onClick={() => setAdding(true)}>Add a connection</Button>
          </div>
        </RowCard>
        <AddConnection open={adding} onClose={() => setAdding(false)} />
      </AdminSection>
    </>
  );
}

/** "Add a connection": first what kind, then only that kind's fields. */
export function AddConnection({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [kind, setKind] = useState<Kind | null>(null);
  const close = () => { setKind(null); onClose(); };
  const chosen = KINDS.find((k) => k.id === kind);
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <DialogContent title={chosen === undefined ? 'Add a connection' : chosen.label} description={chosen === undefined ? 'What are you connecting?' : chosen.detail}>
        {kind === null && (
          <ul className="flex flex-col gap-s2" aria-label="Kinds of connection">
            {KINDS.map((k) => (
              <li key={k.id}>
                <Button className="h-auto w-full justify-start py-s3 text-left" onClick={() => setKind(k.id)}>
                  <span className="flex flex-col items-start gap-s1">
                    <span className="t-body font-medium text-ink">{k.label}</span>
                    <span className="t-small text-muted whitespace-normal">{k.detail}</span>
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        )}
        {kind === 'key' && <AddKey onDone={close} />}
        {kind === 'launcher' && <TelemetryKeyForm onDone={close} />}
        {kind === 'project' && <ProjectKeys />}
      </DialogContent>
    </Dialog>
  );
}

/** Which account the key is for, then the key. Choosing an account that has a key replaces it. */
function AddKey({ onDone }: { onDone: () => void }) {
  const secrets = useSecrets();
  const [name, setName] = useState<string>('');
  const stored = new Set((secrets.data?.secrets ?? []).filter((secret) => secret.configured).map((secret) => secret.name));
  return (
    <div className="flex flex-col gap-s3">
      <Select
        id="add-key-account"
        label="Whose key"
        value={name}
        placeholder="Choose the account"
        options={SECRET_SLOTS.filter((slot) => slot.alsoUsedFor !== null).map((slot) => ({ value: slot.name, label: stored.has(slot.name) ? `${slot.label} (replaces the stored key)` : slot.label }))}
        onValueChange={setName}
      />
      {name !== '' && <KeyForm key={name} name={name} onDone={onDone} onCancel={onDone} />}
    </div>
  );
}

/** Each live project, leading to its access keys: a project key is made where the project's other settings are. */
function ProjectKeys() {
  const projects = useProjects();
  const live = (projects.data?.projects ?? []).filter((project) => !isArchived(project));
  if (projects.isPending) return <LoadingState label="Loading projects" count={2} />;
  if (projects.isError) return <ErrorState error={projects.error} onRetry={() => void projects.refetch()} />;
  if (live.length === 0) return <p className="t-small text-muted">No project accepts capture yet.</p>;
  return (
    <ul className="flex flex-col divide-y divide-line" aria-label="Projects">
      {live.map((project) => (
        <li key={project.projectId} className="flex items-center justify-between gap-s3 py-s2">
          <span className="t-body text-ink">{project.name}</span>
          <ActionLink to={`${projectPath(project.projectId, PROJECT_SETTINGS_SUFFIX)}#${PROJECT_SETTINGS_ANCHORS.accessKeys}`}>Its access keys →</ActionLink>
        </li>
      ))}
    </ul>
  );
}
