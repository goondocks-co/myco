import { expect } from 'bun:test';
import { REPOSITORY_HELD, REPOSITORY_HELD_CODE } from '@goondocks/myco-shared/member-protocol';
import { memberHeadersFor, waitFor, type ParityScenario, type ParityTarget } from '../harness.ts';
import { browser, deviceMachine, enterProjects, person, stopMember } from '../clients/identity.ts';

/**
 * Repositories a machine joins by itself, or cannot (#1547), on both targets: a repository joins the project created
 * for it, and every clone of it the same project; one a machine cannot capture is listed on the dashboard to its own
 * member alone, with those in one folder as one, and no other member can read, connect or dismiss it.
 */
export const uncaptured: ParityScenario = {
  name: 'auto-join: a repository joins one project for every clone, and a member reads and connects only their own',
  async run(target: ParityTarget) {
    const now = Date.now();
    const remote = `https://github.com/Parity/Auto-Join-${now}`;
    const keyOf = (n: number) => `${now.toString(16)}${n}`.padEnd(16, '0').slice(0, 16);
    const owner = { ...target.ownerHeaders(), origin: target.url, 'content-type': 'application/json' };
    const machine = async (headers: Record<string, string>, path: string, body: unknown) => {
      const res = await fetch(`${target.url}${path}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status).toBe(200);
      return res.json() as Promise<Record<string, any>>;
    };
    let otherMember: string | null = null;
    let created: string | null = null;
    // A machine of the parity member, signed in through the device flow.
    const mine = await deviceMachine(target, target.ownerHeaders());
    const MACHINE_ID = mine.machineId;
    const mineHeaders = memberHeadersFor(mine.token, target.projectId);
    try {
      // A new repository joins a project created for it, and a second clone of it the same project.
      const first = await machine(mineHeaders, '/members/projects/resolve', { rootKey: keyOf(1), label: `auto-join-${now}`, remote });
      expect(first).toMatchObject({ persisted: true, created: true });
      created = String(first.projectId);
      expect(await machine(mineHeaders, '/members/projects/resolve', { rootKey: keyOf(2), label: 'clone', remote: `ssh://git@ssh.github.com:443/parity/auto-join-${now}.git` }))
        .toEqual({ persisted: true, projectId: created, name: `auto-join-${now}`, created: false });

      // Another member, whose machine reports a repository of its own.
      const other = await person(target, '5150617', { login: 'other' });
      otherMember = other.id;
      const otherMachine = other.machineId;
      const asOther = { ...other.session, origin: target.url, 'content-type': 'application/json' };
      expect(await machine(memberHeadersFor(other.token, target.projectId), '/members/uncaptured', { rootKey: keyOf(3), label: 'theirs', reason: 'outside_folders' })).toMatchObject({ persisted: true });
      expect(await machine(mineHeaders, '/members/uncaptured', { rootKey: keyOf(4), label: 'mine', reason: 'outside_folders' })).toMatchObject({ persisted: true });

      const listed = async (headers: Record<string, string>) => {
        const res = await fetch(`${target.url}/api/uncaptured`, { headers });
        expect(res.status).toBe(200);
        return ((await res.json()) as { items: Array<{ machineId: string; label: string; member: { id: string } }> }).items
          .filter((item) => item.machineId === otherMachine || item.machineId === MACHINE_ID).map((item) => item.label).sort();
      };
      // Each reads their own machine's repository alone, an administrator too.
      expect(await listed(asOther)).toEqual(['theirs']);
      expect(await listed(owner)).toEqual(['mine']);

      // The other member cannot connect this machine's repository, and can connect their own.
      const connect = (headers: Record<string, string>, machineId: string, rootKey: string) =>
        fetch(`${target.url}/api/uncaptured/${machineId}/${rootKey}/connect`, { method: 'POST', headers, body: '{}' });
      expect((await connect(asOther, MACHINE_ID, keyOf(4))).status).toBe(404);
      expect((await connect(asOther, otherMachine, keyOf(3))).status).toBe(200);

      // Its own member dismisses this machine's repository, with a folder never asked about; reported again, it stays unlisted.
      const dismiss = (headers: Record<string, string>, body: unknown) =>
        fetch(`${target.url}/api/uncaptured/${MACHINE_ID}/${keyOf(4)}/dismiss`, { method: 'POST', headers, body: JSON.stringify(body) });
      expect((await dismiss(asOther, {})).status).toBe(404);
      expect((await dismiss(owner, { folder: '~/scratch' })).status).toBe(200);
      expect(await machine(mineHeaders, '/members/uncaptured', { rootKey: keyOf(4), label: 'mine', reason: 'outside_folders' })).toEqual({ persisted: false });
      expect(await listed(owner)).toEqual([]);

      // Three in one folder are asked about as one, by a name its own member alone reads; one choice ends it for them and any made later.
      const claude = { key: `f${now.toString(16)}`.padEnd(32, '0'), name: `claude-${now}` };
      const inFolder = (n: number) => machine(mineHeaders, '/members/uncaptured', { rootKey: keyOf(n), label: `s${n}`, reason: 'outside_folders', folders: [claude] });
      for (const n of [5, 6, 7]) expect(await inFolder(n)).toEqual({ persisted: true });
      const groups = async (headers: Record<string, string>) => ((await (await fetch(`${target.url}/api/uncaptured`, { headers })).json()) as { groups: unknown[] }).groups;
      expect(await groups(owner)).toContainEqual(expect.objectContaining({ machineId: MACHINE_ID, folder: claude, repositories: 3 }));
      expect(JSON.stringify(await groups(asOther))).not.toContain(claude.name);
      const never = await fetch(`${target.url}/api/uncaptured/${MACHINE_ID}/${keyOf(5)}/dismiss`, { method: 'POST', headers: owner, body: JSON.stringify({ folderKey: claude.key }) });
      expect([never.status, await inFolder(8), await listed(owner)]).toEqual([200, { persisted: false }, []]);

      // The other member's machine is refused the project's repository, told nothing of whose it is; an administrator is asked, and adding them ends it.
      const resolve = () => machine(memberHeadersFor(other.token, target.projectId), '/members/projects/resolve', { rootKey: keyOf(9), label: 'theirs', remote });
      const asked = async () => ((await browser(target, '/api/attention', target.ownerHeaders())).body.items as Array<Record<string, unknown>>).filter((item) => item.memberId === other.id);
      expect(await resolve()).toEqual({ persisted: false, code: REPOSITORY_HELD_CODE, reason: REPOSITORY_HELD });
      expect(await waitFor(asked, (items) => items.length > 0)).toEqual([expect.objectContaining({ kind: 'person_held', projectId: created, projectName: `auto-join-${now}` })]);
      expect((await fetch(`${target.url}/api/attention`, { headers: asOther })).status).toBe(403);
      await enterProjects(target, other.id, created);
      expect(await asked()).toEqual([]);
      expect(await resolve()).toMatchObject({ persisted: true, projectId: created, created: false });
    } finally {
      if (created !== null) expect((await browser(target, `/api/projects/${created}/archive`, target.ownerHeaders(), {})).status).toBe(200);
      if (otherMember !== null) await stopMember(target, otherMember);
      expect((await browser(target, `/api/machines/${MACHINE_ID}/stop`, target.ownerHeaders(), {})).status).toBe(200);
    }
  },
};
