import { joinMember } from '../clients/identity.ts';
import { event, mcpRefusal, owner, untilPublished } from '../clients/requests.ts';
import { seedCuration } from './curation.ts';
import { observeKnowledge, seedKnowledge, type KnowledgeSeed } from './knowledge.ts';
import { seedLearning } from './learning.ts';
import { observeLineage, seedLineage, type LineageSeed } from './lineage.ts';
import { observeMachines, seedMachines, type MachinesSeed } from './machines.ts';
import { observeRelease, seedRelease, type ReleaseSeed } from './release.ts';
import { pick, type RouteTarget, type SeedTarget } from './requests.ts';
import { observeExport, observeRuns, seedRuns, type RunsSeed } from './runs.ts';
import { observeSessions, seedSessionPack, seedSessions, seedTitleWork, type SessionsSeed } from './sessions.ts';
import { seedTelemetry } from './telemetry.ts';

/**
 * What a Deployment's users write before an upgrade, through the routes and tools they use, and what they read back.
 * A table the upgrade changes must hold rows: when the carry names one this seed leaves empty, add its route here.
 */

interface Seeded { telemetry: { key: string }; link: string; sessions: SessionsSeed; lineage: LineageSeed; knowledge: KnowledgeSeed; machines: MachinesSeed; runs: RunsSeed; release: ReleaseSeed }
export interface SeededDeployment extends Seeded { observed: Record<string, unknown>; exported: unknown }

/** The seeded Deployments, by Deployment id, for the scenario that reads them back after the upgrade. */
const SEEDED = new Map<string, SeededDeployment>();

export function seededDeployment(deploymentId: string): SeededDeployment {
  const seeded = SEEDED.get(deploymentId);
  if (seeded === undefined) throw new Error(`Deployment ${deploymentId} was not seeded before an upgrade; boot it with dedicated.latestSchemaUpgrade`);
  return seeded;
}

export async function seedDeployment(target: SeedTarget): Promise<SeededDeployment> {
  const stamp = Date.now();
  const sessions = await seedSessions(target, stamp);
  const lineage = await seedLineage(target, stamp);
  const knowledge = await seedKnowledge(target, sessions.captured.sessionId, sessions.word, stamp);
  const learned = await seedLearning(target, stamp);
  await seedCuration(target);
  const machines = await seedMachines(target, stamp);
  const runs = await seedRuns(target, stamp, sessions.sibling.sessionId);
  const release = await seedRelease(target, stamp);
  const person = await joinMember(target);
  const issued = await owner(target, `/api/members/${person.id}/link-github`, { method: 'POST', body: '{}' });
  if (issued.status !== 201) throw new Error('Could not issue a pending member link');
  const link = String(issued.body.key);
  const me = await owner(target, '/auth/me');
  const memberAdded = await owner(target, `/api/projects/${target.projectId}/members/${String(me.body.member.id)}`, { method: 'PUT', body: '{}' });
  if (memberAdded.status !== 200) throw new Error('Could not seed a Project membership');
  const { key } = await seedTelemetry(target, { lead: sessions.captured.sessionId, child: sessions.sibling.sessionId, at: stamp,
    capture: { launched: `upgrade-launch-${stamp}`, pending: `upgrade-pending-${stamp}` } });
  const seeded = { telemetry: { key }, link, sessions, lineage, knowledge, machines, runs, release };
  await seedSessionPack(target, sessions.sibling.sessionId, stamp);
  await seedTitleWork(target, learned.sessionId);
  // Every projection's catch-up is done and the telemetry totals have no reconciliation due.
  await untilPublished(target, () => target.sql('SELECT projection FROM projection_catchup WHERE done=0 UNION ALL SELECT id FROM telemetry_totals WHERE work_due=0 LIMIT 1'),
    pending => pending.length === 0, 12);
  // This reply reaches the queue through capture and stays there until the next wake.
  await event(target, `upgrade-queued-${stamp}`, 'response', { responseId: crypto.randomUUID(), text: 'Still waiting for publication' });
  const result = { ...seeded, observed: await observe(target, seeded), exported: await observeExport(target, runs.backup) };
  SEEDED.set(target.deploymentId, result);
  return result;
}

/** What the seeded Deployment's users read and the refusals they meet, in a form two reads of the same records compare equal. */
export async function observe(target: RouteTarget, seeded: Seeded): Promise<Record<string, unknown>> {
  const status = await owner(target, '/api/status');
  return {
    status: [status.status, (status.body.projects ?? []).map((row: unknown) => pick(row, ['projectId', 'sessionCount', 'archivedAt']))],
    // The harness states a machine reported, as the status page lists them.
    harnesses: (status.body.harnesses ?? []).filter((fact: { machineId: string }) => fact.machineId === seeded.machines.machine.machineId)
      .map((fact: unknown) => pick(fact, ['machineId', 'id', 'harness', 'state', 'action', 'ranAt'])),
    sessions: await observeSessions(target, seeded.sessions),
    lineage: await observeLineage(target, seeded.lineage),
    knowledge: await observeKnowledge(target, seeded.knowledge, seeded.sessions.captured.sessionId, seeded.sessions.word),
    machines: await observeMachines(target, seeded.machines),
    runs: await observeRuns(target, seeded.runs),
    release: await observeRelease(target, seeded.release),
    unknownSession: await mcpRefusal(target, 'myco_spores', { op: 'save', type: 'decision', content: 'nowhere', agent_line: 'When citing evidence, name the session that holds it.', session_id: 'upgrade-no-such-session', project: target.projectId }),
  };
}

