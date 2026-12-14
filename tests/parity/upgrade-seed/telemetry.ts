import { expect } from 'bun:test';
import { event, owner, untilPublished, type RouteTarget } from '../clients/requests.ts';
import { telemetryBatch, telemetrySpan, telemetryTrace } from '../../myco-server/helpers/telemetry.ts';

/** A sender's exact child assertion, plus capture arriving after an export when requested. */
export async function seedTelemetry(target: RouteTarget, input: { lead: string; child: string; at: number; capture?: { launched: string; pending: string } }) {
  const issued = await owner<{ id: string; key: string }>(target, '/api/telemetry/keys', { method: 'POST', body: JSON.stringify({ label: 'parity sender' }) });
  expect(issued.status).toBe(201);
  const { key, id } = issued.body;
  const post = (body: unknown, signal = 'traces', bearer = key) => fetch(`${target.url}/v1/${signal}`, {
    method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const payload = telemetryTrace(input.lead, input.child, input.at);
  for (let retry = 0; retry < 2; retry++) {
    const response = await post(payload);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
  }
  const base = `/api/projects/${target.projectId}/sessions`;
  // A report is detail: it is listed as what the sender reported, and decides no relation.
  const reported = await untilPublished(target, async () => (await owner(target, `${base}/${input.child}/invocations`)).body.rows,
    (rows: unknown[]) => rows.length > 0);
  expect(reported).toEqual([expect.objectContaining({ agentName: 'worker', keyLabel: 'parity sender', matchedBy: 'exact' })]);
  expect((await owner(target, `${base}/${input.child}/family`)).body).toMatchObject({ startedBy: null, continues: null });
  if (input.capture !== undefined) {
    await event(target, input.capture.launched, 'session.start', { agent: 'windsurf', launchParentSessionId: input.lead }, input.at);
    expect((await owner(target, `${base}/${input.capture.launched}/family`)).body)
      .toMatchObject({ startedBy: { outside: false, sessionId: input.lead }, chain: [expect.objectContaining({ relation: 'started_by', session: expect.objectContaining({ sessionId: input.lead }) })] });
    expect((await post(telemetryBatch([telemetrySpan(1, { trace: 2, conversation: input.capture.pending, at: input.at })]))).status).toBe(200);
    expect((await owner(target, '/api/wake', { method: 'POST', body: '{}' })).status).toBe(200);
    await event(target, input.capture.pending, 'session.start', { agent: 'codex', startedAt: input.at }, input.at);
  }
  return { key, id, post };
}
