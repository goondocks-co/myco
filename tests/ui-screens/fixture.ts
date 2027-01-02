import { launchParentSession } from '@myco/member/session-lineage.js';
import { offeredHarness } from '../myco-server/helpers/offered-harness.ts';
import { emptyInjectionCounts } from '@myco-server-worker/core/injection.js';
/**
 * The screens fixture: a production-shaped Deployment with no production data.
 *
 * Thirteen projects, as many as a busy owner keeps (six with work in them,
 * one named like a test project, and seven quiet), two members (an admin and a
 * member), two machines with names and one without, a worker contact from the
 * owner's machine, two open invitations, five agents, two days of sessions with one
 * still live, spores of every type (two saved without their one line, and one
 * replaced by a newer spore), plans in every status (one tagged), Myco's runs (a
 * failed learning run that still saved spores, a learning run that saved four,
 * two titling runs, a code map update that failed with its cause after one that
 * succeeded yesterday, an index update that failed and then succeeded, a
 * skipped titling run, a learning run held off while learning was switched
 * off, and an earlier titling run with no record of what it
 * read), the sessions a run read, an access key about to expire, and
 * a finished placement of people in projects nobody has dismissed.
 *
 * Capture goes through the real `/events` ingest and spores through the real
 * `myco_spores` tool or the historical import route, so the pages read rows
 * written the way production writes them. Only what has no public write path
 * is seeded in SQL: members, machine claims and credentials before the server starts, and runs, what they wrote,
 * and a worker contact.
 */
import { Database } from 'bun:sqlite';
import { issueMemberToken } from '../myco-server/helpers/member-token.js';
import { placePeople } from '../myco-server/helpers/placement.js';
import { enterProjects } from '../myco-server/helpers/projects.js';
import { revisionHeaders } from '../parity/settings-revision.ts';
import { commit as commitWrites } from '@myco-server-worker/db/index.js';
import { memberAccountBind } from '@myco-server-worker/db/identity/member-standing.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { PROJECT_HEADER, PROTOCOL_HEADER, SERVER_PROTOCOL } from '@myco-server-worker/constants.js';
import { uuidv5 } from '@myco-server-worker/hash.js';
import { MAP_WRITE_TOOL, TITLE_WRITE_TOOL } from '@myco-server-worker/core/tool-catalogue.js';
import { createProject } from '@myco-server-worker/db/storage/projects.js';
import { bootstrapOwnership } from '@myco-server-worker/db/identity/ownership.js';
import { RUN_WRITE_EVENT } from '@myco-server-worker/db/runs/evidence.js';
import { recordSessionInjection } from '@myco-server-worker/core/recall.js';
import { sessionWriteAdmission } from '@myco-server-worker/ingest/projections.js';
import { REPORT_UNCAPTURED_PATH, RESOLVE_PROJECT_PATH } from '@goondocks/myco-shared/member-protocol';
import hypha from '../fixtures/plugins/hypha.json';
import routr from '../fixtures/plugins/routr.json';
import { MACHINE_IDS } from './machine-ids.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface FixtureMember {
  id: string;
  label: string;
  githubSub: string;
  login: string;
  role: 'admin' | 'member';
}

/**
 * Member ids in the shape join mints: `mem_` and the base64url of twelve random
 * bytes. Both members have display names, as a sign-in now gives a member with
 * none their GitHub login, so the pages name Lin to Ada ("from Lin", "by Lin").
 * A member whose label is only their id is covered by the jsdom suites.
 */
export const OWNER: FixtureMember = { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada', githubSub: '1000001', login: 'ada', role: 'admin' };
export const READER: FixtureMember = { id: 'mem_Hn5-pC0dJfA9sE_u', label: 'Lin', githubSub: '1000002', login: 'lin', role: 'member' };
/** A GitHub account that signs in with no member linked to it: it is shown how to become one. */
export const STRANGER: Pick<FixtureMember, 'githubSub' | 'login'> = { githubSub: '1000009', login: 'sam' };

/**
 * Two machines, each with a name the way `myco login` records one and an id in
 * the shape a machine's id takes (`<login>_<8 hex>`). `key` is how the seed data
 * below refers to each; the pages never show the id.
 */
const MACHINES = [
  { key: 'studio', id: MACHINE_IDS.studio, member: OWNER, label: 'Ada’s studio Mac' },
  { key: 'buildbox', id: MACHINE_IDS.buildbox, member: READER, label: 'Lin’s build box' },
] as const;

type MachineKey = (typeof MACHINES)[number]['key'];

/** The machine a seed key stands for. */
function machineOf(key: MachineKey): (typeof MACHINES)[number] {
  return MACHINES.find((machine) => machine.key === key)!;
}

/**
 * A third machine of the owner's whose runtime joined without a name, as every
 * `myco login` did before it sent one. Its id has the shape a machine's id
 * takes (`<login>_<8 hex>`); the pages call it "A machine", never by the id.
 */
export const UNNAMED_MACHINE = { id: MACHINE_IDS.unnamed, member: OWNER } as const;

/**
 * Projects, each with the `proj_<32 hex>` id a named project gets and a short
 * key the seed data below refers to it by.
 */
export const PROJECTS = [
  { key: 'myco', projectId: 'proj_6d79636f3a3e1c0b8a2f4e7d9c150a11', name: 'Myco' },
  { key: 'atlas-web', projectId: 'proj_a71a5c0e2b9d4f8e6c3a1b7d5e9f0c22', name: 'Atlas web' },
  { key: 'field-notes', projectId: 'proj_f1e1d0c9b8a7968574635241300f1e33', name: 'Field notes' },
  { key: 'ledger', projectId: 'proj_1ed9e40c5b6a7f8e9d0c1b2a3f4e5d44', name: 'Ledger service' },
  { key: 'infra', projectId: 'proj_2b3c4d5e6f708192a3b4c5d6e7f80955', name: 'Infrastructure' },
  { key: 'sandbox', projectId: 'proj_5a4db0c1d2e3f405162738495a6b7c66', name: 'Test project' },
  { key: 'recipes', projectId: 'proj_7ec1be5a0b1c2d3e4f5a6b7c8d9e0f77', name: 'Recipes' },
  { key: 'homelab', projectId: 'proj_40e1ab0c1d2e3f4a5b6c7d8e9f0a1b88', name: 'Homelab' },
  { key: 'blog', projectId: 'proj_b10960c1d2e3f4a5b6c7d8e9f0a1b299', name: 'Blog' },
  { key: 'docs-site', projectId: 'proj_d0c5a1e0b1c2d3e4f5a6b7c8d9e0f1aa', name: 'Docs site' },
  { key: 'mobile', projectId: 'proj_30b11e0a1b2c3d4e5f6a7b8c9d0e1fbb', name: 'Mobile app' },
  { key: 'pipeline', projectId: 'proj_9a7e11ae0b1c2d3e4f5a6b7c8d9e0fcc', name: 'Data pipeline' },
  { key: 'scratch', projectId: 'proj_5c7a7c40b1c2d3e4f5a6b7c8d9e0f1dd', name: 'Scratch' },
] as const;

type ProjectKey = (typeof PROJECTS)[number]['key'];

/** The project id a seed key stands for. */
export function idOf(key: ProjectKey): string {
  const project = PROJECTS.find((p) => p.key === key);
  if (project === undefined) throw new Error(`no fixture project keyed ${key}`);
  return project.projectId;
}

export const AGENTS = ['claude-code', 'codex', 'cursor', 'opencode', 'pi'] as const;

export const SPORE_TYPES = ['gotcha', 'bug_fix', 'decision', 'discovery', 'trade_off', 'cross-cutting', 'wisdom', 'pattern', 'architecture'] as const;

export const PLAN_STATUSES = ['active', 'in_progress', 'completed', 'abandoned'] as const;

/** One captured session: where it ran, when, and what the agent said it did. */
interface SessionSeed {
  project: ProjectKey;
  agent: (typeof AGENTS)[number];
  machine: MachineKey;
  /** Minutes before now the session started. */
  startedAgo: number;
  /** Minutes it ran for; null leaves it live, still receiving events. */
  minutes: number | null;
  title: string;
  summary: string;
  prompts: string[];
  /** The commits its member observed at the start and the end, and whether tracked files had changed at the end. */
  commits?: { start: string; end: string; dirty: boolean };
  /** The session that launched it: an earlier seed's index, or an id this Deployment holds no session for. */
  launchedBy?: number | string;
  /** The earlier seed it continues under a new id, with the continuation's recorded reason. */
  continues?: { session: number; reason: string };
}

/** A full commit SHA that starts with the seven characters a reader is shown. */
const commit = (shown: string) => `${shown}${'0'.repeat(33)}`;

/**
 * Today's sessions start within ten hours of the fixture's now (16:00 UTC), so
 * they stay on one local day in the fixture's time zone in winter as in summer.
 */
const SESSIONS: SessionSeed[] = [
  { project: 'myco', agent: 'claude-code', machine: 'studio', startedAgo: 42, minutes: null, title: 'Canopy parity verified across both targets', summary: 'Ran the parity suite against the self-hosted and hosted targets and fixed the one ordering difference in the map reader.', prompts: ['Run the canopy parity scenarios on both targets', 'The hosted target orders ties differently; make the read stable', 'Good, now rerun and confirm'] },
  { project: 'myco', agent: 'codex', machine: 'studio', startedAgo: 3 * 60, minutes: 55, title: 'Search box height made uniform on list pages', summary: 'Moved the Sessions and Knowledge search inputs onto one filter bar so the boxes share a height and left edge.', prompts: ['The search boxes are different heights on each list page', 'Use one filter bar everywhere'], commits: { start: commit('5be0c94'), end: commit('5be0c94'), dirty: true } },
  { project: 'atlas-web', agent: 'cursor', machine: 'buildbox', startedAgo: 5 * 60, minutes: 38, title: 'Checkout form validation messages rewritten', summary: 'Replaced the generic validation errors with field-specific messages and added tests for the empty and malformed cases.', prompts: ['Make the checkout errors say which field is wrong', 'Add tests for empty and malformed input'] },
  { project: 'field-notes', agent: 'opencode', machine: 'buildbox', startedAgo: 7 * 60, minutes: 22, title: 'Offline sync conflict resolution sketched', summary: 'Compared last-writer-wins with a per-field merge and wrote up why per-field merge fits notes edited on two phones.', prompts: ['How should we resolve conflicting offline edits?'] },
  { project: 'ledger', agent: 'pi', machine: 'studio', startedAgo: 8 * 60, minutes: 64, title: 'Monthly close report query sped up', summary: 'Added a covering index for the close report and cut the query from 4.2 s to 180 ms on the staging copy.', prompts: ['The monthly close report takes four seconds', 'Try a covering index on entries by account and period'] },
  { project: 'infra', agent: 'claude-code', machine: 'studio', startedAgo: 9 * 60, minutes: 17, title: 'Backup schedule moved to nightly', summary: 'Changed the backup interval from weekly to nightly and confirmed the first run landed in the bucket.', prompts: ['Backups are weekly; make them nightly'] },
  { project: 'myco', agent: 'codex', machine: 'buildbox', startedAgo: 10 * 60, minutes: 41, title: 'Flaky test port collision fixed', summary: 'The test reserved a fixed port that the server’s ephemeral fallback could also pick; it now asks the kernel for one.', prompts: ['This test fails one run in twenty', 'Stop reserving a fixed port'], commits: { start: commit('3f9c2a1'), end: commit('8d41b7e'), dirty: false }, launchedBy: 'screens-coordinator-not-captured' },
  { project: 'sandbox', agent: 'pi', machine: 'buildbox', startedAgo: 9 * 60 + 30, minutes: 6, title: 'Trying the new login flow', summary: 'Signed in on a fresh machine to check the join link opens in a browser.', prompts: ['Try logging in from scratch'], launchedBy: 6 },
  { project: 'atlas-web', agent: 'claude-code', machine: 'studio', startedAgo: 26 * 60, minutes: 70, title: 'Image gallery lazy-loading added', summary: 'Gallery images now load as they scroll into view; the first paint on the product page dropped by 1.1 s.', prompts: ['The product page is slow on phones', 'Lazy-load the gallery images', 'Measure the first paint again'] },
  { project: 'myco', agent: 'cursor', machine: 'studio', startedAgo: 28 * 60, minutes: 33, title: 'Session reading page summary moved first', summary: 'The session page now opens with the summary and keeps the conversation at a readable width.', prompts: ['Put the summary at the top of the session page'] },
  { project: 'field-notes', agent: 'codex', machine: 'buildbox', startedAgo: 30 * 60, minutes: 48, title: 'Markdown export keeps attachments', summary: 'Exported notes now carry their images alongside the markdown file instead of dropping them.', prompts: ['Exported notes lose their images', 'Write the attachments next to the markdown'] },
  { project: 'ledger', agent: 'opencode', machine: 'studio', startedAgo: 33 * 60, minutes: 25, title: 'Currency rounding rule documented', summary: 'Wrote down that amounts round half-even at the ledger boundary and only there.', prompts: ['Where do we round currency amounts?'] },
  { project: 'infra', agent: 'pi', machine: 'buildbox', startedAgo: 36 * 60, minutes: 12, title: 'Certificate renewal alert tuned', summary: 'The renewal alert now fires fourteen days out instead of three.', prompts: ['The cert alert fires too late'] },
  { project: 'myco', agent: 'claude-code', machine: 'studio', startedAgo: 40 * 60, minutes: 95, title: 'Work outcomes counted per task', summary: 'Grouped Myco’s runs by the outcome they produce so the work page can say what was learned rather than list every run.', prompts: ['List runs by what they produced', 'Fold the index upkeep into one line', 'Show the failures with their cause'] },
  // The family of "Flaky test port collision fixed": two sessions it launched here beside the one in Test project, the second continued under a new id.
  { project: 'myco', agent: 'codex', machine: 'buildbox', startedAgo: 10 * 60 - 10, minutes: 15, title: 'Port allocation reviewed', summary: 'Reviewed the port change and found no other test reserving a fixed port.', prompts: ['Review the port allocation change'], launchedBy: 6 },
  { project: 'myco', agent: 'claude-code', machine: 'studio', startedAgo: 10 * 60 - 20, minutes: 20, title: 'Ephemeral port test rewritten', summary: 'Rewrote the server test to bind port 0 and read the port back from the server.', prompts: ['Rewrite the server test to bind port 0'], launchedBy: 6 },
  { project: 'myco', agent: 'claude-code', machine: 'studio', startedAgo: 10 * 60 - 41, minutes: 10, title: 'Ephemeral port test finished', summary: 'Finished the rewrite after the conversation was compacted and ran the suite twice.', prompts: ['Run the suite twice more'], launchedBy: 6, continues: { session: 15, reason: 'compact continuation' } },
];

/** Spores, one of every type, headlined by their one-line form; the last two were saved without one. */
const SPORES: Array<{ project: ProjectKey; session: number; type: (typeof SPORE_TYPES)[number]; line: string | null; content: string }> = [
  { project: 'myco', session: 0, type: 'gotcha', line: 'Hosted and self-hosted order ties differently; sort the map read by path as well as rank.', content: 'The hosted store returned tied ranks in insertion order and the self-hosted store in rowid order. Adding the path as a second sort key makes both targets agree.' },
  { project: 'myco', session: 6, type: 'bug_fix', line: 'A test that reserves a fixed port races the server’s ephemeral fallback; ask the kernel for port 0.', content: 'The server falls back to an ephemeral port when its preferred one is taken, and the test’s reserved port could be that same number. Binding port 0 removes the race.' },
  { project: 'myco', session: 13, type: 'decision', line: 'Myco’s work page shows outcomes per task, and index upkeep folds into one line.', content: 'Owners want to know what was learned, not how many runs happened. Upkeep runs are thousands a week and belong in Health.' },
  { project: 'ledger', session: 4, type: 'discovery', line: 'The close report scans every entry because no index covers account and period together.', content: 'EXPLAIN showed a full scan of entries. A covering index on (account_id, period, amount) serves the report.' },
  { project: 'field-notes', session: 3, type: 'trade_off', line: 'Per-field merge keeps both edits of a note at the cost of an occasional odd title.', content: 'Last-writer-wins loses a paragraph when two phones edit offline. Per-field merge keeps both, and a title can end up from one device and the body from another.' },
  { project: 'myco', session: 1, type: 'cross-cutting', line: 'Every list page takes its search box from the one filter bar, so heights and edges match.', content: 'The Sessions and Knowledge pages each had their own search input at a different height. One filter bar component fixes it everywhere at once.' },
  { project: 'atlas-web', session: 8, type: 'wisdom', line: 'Measure first paint on a throttled phone profile before and after any image change.', content: 'Desktop numbers hid a 1.1 s regression that only showed on a mid-range phone profile.' },
  { project: 'atlas-web', session: 2, type: 'pattern', line: 'Validation messages name the field and the fix, never just “invalid input”.', content: 'Each checkout field carries its own message saying what is wrong and what a valid value looks like.' },
  { project: 'infra', session: 5, type: 'architecture', line: 'Backups run nightly to object storage and are verified by a restore preview each week.', content: 'The nightly job writes to the bucket; a weekly restore preview proves the newest backup opens.' },
  { project: 'myco', session: 0, type: 'decision', line: 'Canopy parity runs on both targets before a map change merges.', content: 'A map read that differs between targets is caught only by running the same scenario on both, so both run before merge.' },
  { project: 'myco', session: 6, type: 'gotcha', line: 'A port the kernel hands out can be reused at once; never cache it across test files.', content: 'Two test files cached the same ephemeral port and the second bound it after the first released it, which hid the collision.' },
  { project: 'myco', session: 6, type: 'gotcha', line: 'Bind every test server to port 0 and read its port back from the server’s address; never share one across files.', content: 'Caching a kernel-assigned port only moved the race. Each server now binds port 0 and the test reads the address it got.\n\n- Bind port 0\n- Read the port from the server\n- Never pass a port between test files' },
  { project: 'myco', session: 9, type: 'discovery', line: null, content: 'Opening a long session on its latest turns walks every page of turns first, because the turns read pages oldest first.' },
  { project: 'ledger', session: 11, type: 'decision', line: null, content: 'Amounts round half-even at the ledger boundary and nowhere else, so reports and exports agree.' },
];

/** Replacements, by place in SPORES: the newer spore replaced the older one, as an agent records it. */
export const SUPERSEDED: ReadonlyArray<{ old: number; by: number }> = [{ old: 10, by: 11 }];


/** The Myco project's search questions, by the place in SPORES of what answers each: one found first, one further down, one missed, one whose answer is gone and one not checked yet. */
export const SEARCH_QUESTIONS = [
  { spore: 0, question: 'Why does the code map list files in a different order on the hosted server?', outcome: 'found', place: 1 },
  { spore: 10, question: 'How should a test pick a free port?', outcome: 'found', place: 4 },
  { spore: 5, question: 'Where does the search box on a list page come from, and why do they all look alike?', outcome: 'missed', place: null },
  { spore: null, question: 'What do we do when a phone edits a note offline?', outcome: 'gone', place: null },
  { spore: 9, question: 'What has to pass before a map change merges?', outcome: null, place: null },
] as const;

/** The session whose reading page shows what came of it: runs that read it, wrote from it and titled it, and one with no record. */
export const OUTCOME_SESSION = 6;

/** What the outcome session reported it created: a pull request on a host the page links, and a deploy on one it shows as text. */
export const OUTCOME_ARTIFACTS = [
  { kind: 'pr', artifact_id: '1873', url: 'https://github.com/goondocks-co/myco/pull/1873' },
  { kind: 'deploy', artifact_id: 'dep_20261019_preview', url: 'https://preview-oct-nineteen.myco-example-account.workers.dev/projects/myco/sessions/recent' },
] as const;

const PLANS: Array<{ project: ProjectKey; session: number; status: (typeof PLAN_STATUSES)[number]; title: string; path: string; content: string; tags?: string[]; /** The session that takes its work over from the one that wrote it. */ handedTo?: number }> = [
  { project: 'myco', session: 13, status: 'in_progress', title: 'Myco’s work as outcomes', path: 'docs/plans/work-outcomes.md', tags: ['dashboard', 'outcomes'], content: '# Myco’s work as outcomes\n\n- [x] Group runs by task\n- [ ] Fold index upkeep into one line\n- [ ] Show failures with cause and next step' },
  { project: 'myco', session: 1, status: 'active', title: 'One filter bar on every list page', path: 'docs/plans/filter-bar.md', content: '# One filter bar\n\n- [ ] Sessions\n- [ ] Knowledge\n- [ ] Myco’s work' },
  { project: 'ledger', session: 4, status: 'completed', title: 'Speed up the monthly close report', path: 'docs/plans/close-report.md', content: '# Close report\n\n- [x] Find the scan\n- [x] Add the covering index\n- [x] Confirm on staging' },
  { project: 'field-notes', session: 3, status: 'abandoned', title: 'Last-writer-wins offline sync', path: 'docs/plans/lww-sync.md', content: '# Last-writer-wins\n\nDropped in favour of per-field merge.' },
  { project: 'myco', session: 13, handedTo: OUTCOME_SESSION, status: 'completed', title: 'Group runs by task', path: 'docs/plans/group-runs.md', content: '# Group runs by task' },
];

/**
 * Repositories a machine is not capturing yet, as each machine reports one: Ada's outside her capture folders and still
 * held; Lin's without a remote, held past its cap; another of Lin's whose held work passed its age; and three more of
 * Lin's in one folder. Each is reported
 * through the machine's own credential and seen `seenAgo` minutes before now.
 */
export const WAITING_REPOSITORIES = [
  { machine: 'studio', rootKey: 'a1b2c3d4e5f60718', label: 'gadget', remote: 'github.com/acme/gadget', reason: 'outside_folders', held: 'held', sessions: 4, seenAgo: 25, firstAgo: 3 * 24 * 60 },
  { machine: 'studio', rootKey: '07182930a4b5c6d7', label: 'scratch-pad', remote: null, reason: 'no_remote', held: 'held', sessions: 1, seenAgo: 4 * 60, firstAgo: 2 * 24 * 60 },
  { machine: 'buildbox', rootKey: 'b2c3d4e5f6071829', label: 'field-notes', remote: null, reason: 'no_remote', held: 'full', sessions: 2, seenAgo: 6 * 60, firstAgo: 9 * 24 * 60 },
  { machine: 'buildbox', rootKey: 'c3d4e5f60718293a', label: 'sketches', remote: 'gitlab.com/lin/sketches', reason: 'outside_folders', held: 'expired', sessions: 1, seenAgo: 2 * 24 * 60, firstAgo: 12 * 24 * 60 },
  ...[1, 2, 3].map((n) => ({ machine: 'buildbox' as const, rootKey: `d4e5f60718293a${n}0`, label: `s${n}`, remote: null, reason: 'no_remote', held: 'held', sessions: 1, seenAgo: 7 * 60 + n, firstAgo: 24 * 60, folder: 'claude' })),
] as const satisfies ReadonlyArray<{ machine: MachineKey; rootKey: string; label: string; remote: string | null; reason: string; held: string; sessions: number; seenAgo: number; firstAgo: number; folder?: string }>;

/**
 * Repositories the server itself turns away as Lin's machine asks which project each joins: a clone of a repository
 * whose project an admin archived, and one met while only admins may create projects.
 */
export const REFUSED_REPOSITORIES = [
  { machine: 'buildbox', rootKey: 'e5f60718293a4b5c', label: 'old-site', remote: 'github.com/lin/old-site', reason: 'archived', seenAgo: 3 * 60, firstAgo: 5 * 24 * 60 },
  { machine: 'buildbox', rootKey: 'f60718293a4b5c6d', label: 'prototype', remote: 'github.com/lin/prototype', reason: 'auto_create_off', seenAgo: 90, firstAgo: 24 * 60 },
] as const satisfies ReadonlyArray<{ machine: MachineKey; rootKey: string; label: string; remote: string; reason: string; seenAgo: number; firstAgo: number }>;

export interface SeededFixture {
  projects: Array<{ projectId: string; name: string }>;
  sessions: number;
  liveSessionId: string;
  spores: number;
  plans: number;
  runs: number;
}

/**
 * Members, machine claims and one named credential per machine, written before
 * the server opens the volume. Answers each machine's member token.
 */
export async function seedIdentities(databasePath: string, now: number): Promise<Record<string, string>> {
  const sqlite = new Database(databasePath);
  sqlite.exec('PRAGMA foreign_keys = ON');
  try {
    const db = sqliteRelationalStore(sqlite);
    for (const member of [OWNER, READER]) {
      sqlite.query('INSERT INTO members (id, label, created_at, revoked_at, role) VALUES (?, ?, ?, NULL, ?)').run(member.id, member.label, now - 60 * DAY, member.role);
      await commitWrites(db, memberAccountBind(member.id, member.githubSub));
    }
    await bootstrapOwnership(db, OWNER.id, OWNER.id, '0', now);
    await seedPlacement(sqlite, db, now);
    const tokens: Record<string, string> = {};
    for (const machine of MACHINES) {
      sqlite.query('INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES (?, ?, ?)').run(machine.id, machine.member.id, now - 50 * DAY);
      const issued = await issueMemberToken(db, { memberId: machine.member.id, machineId: machine.id }, now, null, { runtimeLabel: machine.label, runtimeKind: 'cli' });
      tokens[machine.key] = issued.token;
    }
    sqlite.query('INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES (?, ?, ?)').run(UNNAMED_MACHINE.id, UNNAMED_MACHINE.member.id, now - 40 * DAY);
    await issueMemberToken(db, { memberId: UNNAMED_MACHINE.member.id, machineId: UNNAMED_MACHINE.id }, now - 2 * DAY);
    return tokens;
  } finally {
    sqlite.close();
  }
}

/** The projects whose people Myco placed. */
const PLACED_PROJECTS: readonly ProjectKey[] = ['myco', 'atlas-web'];

/**
 * A finished placement, from repositories Ada and Lin had connected, with a repository and a session it could not match.
 * What it read is taken out again, so no other page shows it; the session is captured later under the same id.
 */
async function seedPlacement(sqlite: Database, db: ReturnType<typeof sqliteRelationalStore>, now: number): Promise<void> {
  for (const key of PLACED_PROJECTS) sqlite.query('INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)').run(idOf(key), idOf(key), now);
  for (const [remote, project, by] of [['atlas-web', 'atlas-web', READER.id], ['atlas-api', 'atlas-web', OWNER.id], ['myco', 'myco', OWNER.id], ['old-myco', 'myco', null]] as const) {
    sqlite.query('INSERT INTO project_remotes (remote, project_id, first_seen_at, bound_by) VALUES (?, ?, ?, ?)').run(`github.com/acme/${remote}`, idOf(project), now, by);
  }
  const session = SESSIONS.findIndex((seed) => seed.project === 'atlas-web');
  sqlite.query("INSERT INTO sessions (project_id, session_id, created_by_token_id, first_received_at, last_received_at) VALUES (?, ?, 'unknown', ?, ?)").run(idOf('atlas-web'), await sessionIdOf(session), now, now);
  await placePeople(db, now);
  sqlite.exec('DELETE FROM project_remotes; DELETE FROM sessions;');
  for (const { key, projectId } of PROJECTS) if (!PLACED_PROJECTS.includes(key)) await createProject(db, projectId, projectId, now);
  // Ada adds Lin to every project the placement did not, so both read the same work.
  const held = sqlite.query('SELECT project_id FROM project_memberships WHERE member_id = ?').values(READER.id).flat();
  await enterProjects(db, READER.id, ...PROJECTS.map(({ projectId }) => projectId).filter((id) => !held.includes(id)));
}

/** A seeded session's id, by its place in SESSIONS. */
const sessionIdOf = (index: number): Promise<string> => uuidv5('screens-session', SESSIONS[index]!.project, String(index));

interface SeedContext {
  url: string;
  ownerCookie: string;
  databasePath: string;
  tokens: Record<string, string>;
  now: number;
}

async function expectOk(res: Response, label: string): Promise<Record<string, unknown>> {
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* a non-JSON body is reported below */ }
  if (res.status >= 300) throw new Error(`${label}: ${res.status} ${text.slice(0, 300)}`);
  return body;
}

/** Capture, spores, plans and project names through the server's own routes, then runs in SQL. */
export async function seedThroughServer(ctx: SeedContext): Promise<SeededFixture> {
  const { url, now } = ctx;
  const ownerHeaders = { cookie: ctx.ownerCookie, origin: url, 'content-type': 'application/json' };
  for (const [revision, plugin] of [hypha, routr].entries()) {
    await expectOk(await fetch(`${url}/api/plugins`, { method: 'PUT', headers: ownerHeaders, body: JSON.stringify({ manifest: JSON.stringify(plugin), replaces: null, revision }) }), `add the plugin ${plugin.id}`);
  }

  const memberHeaders = (machine: string, project: ProjectKey) => ({
    authorization: `Bearer ${ctx.tokens[machine]!}`,
    [PROJECT_HEADER]: idOf(project),
    [PROTOCOL_HEADER]: String(SERVER_PROTOCOL),
    'content-type': 'application/json',
  });

  for (const project of PROJECTS) {
    await expectOk(await fetch(`${url}/api/projects/${project.projectId}`, { method: 'PATCH', headers: ownerHeaders, body: JSON.stringify({ name: project.name }) }), `rename ${project.projectId}`);
  }

  const post = async (machine: string, project: ProjectKey, sessionId: string, kind: string, payload: Record<string, unknown>, createdAt: number) => {
    const res = await fetch(`${url}/events`, {
      method: 'POST',
      headers: memberHeaders(machine, project),
      body: JSON.stringify({ eventId: crypto.randomUUID(), sessionId, kind, createdAt, channel: 'cli', producer: { adapter: 'screens-fixture', version: '1' }, payload }),
    });
    const body = await expectOk(res, `${kind} ${sessionId}`);
    if (body.persisted !== true && body.stored !== true) throw new Error(`${kind} ${sessionId}: refused ${JSON.stringify(body)}`);
  };

  const sessionIds: string[] = [];
  const lastPrompt: string[] = [];
  const firstPrompts: Array<{ id: string; at: number }> = [];
  const turns: Array<{ projectId: string; sessionId: string; id: string; text: string; at: number }> = [];
  let liveSessionId = '';
  for (const [index, seed] of SESSIONS.entries()) {
    const sessionId = await sessionIdOf(index);
    sessionIds.push(sessionId);
    const startedAt = now - seed.startedAgo * MINUTE;
    const lineage = {
      ...(seed.launchedBy === undefined ? {} : { launchParentSessionId: launchParentSession(sessionId, { BAGGAGE: 'gen_ai.conversation.id=' + encodeURIComponent(typeof seed.launchedBy === 'number' ? sessionIds[seed.launchedBy]! : seed.launchedBy) }) }),
      ...(seed.continues === undefined ? {} : { parentSessionId: sessionIds[seed.continues.session]!, parentReason: seed.continues.reason }),
    };
    await post(seed.machine, seed.project, sessionId, 'session.start', { agent: seed.agent, branch: 'main', startedAt, ...(seed.commits === undefined ? {} : { headSha: seed.commits.start }), ...lineage }, startedAt);
    seedTitle(ctx.databasePath, sessionId, seed, now);
    const span = seed.minutes === null ? seed.startedAgo - 1 : seed.minutes;
    let promptId = '';
    for (const [i, text] of seed.prompts.entries()) {
      const at = startedAt + Math.round(((i + 0.5) / seed.prompts.length) * span * MINUTE);
      promptId = await uuidv5('screens-prompt', sessionId, String(i));
      if (i === 0) firstPrompts.push({ id: promptId, at });
      turns.push({ projectId: idOf(seed.project), sessionId, id: promptId, text, at });
      // The session reading fixture's opening prompt carries a subagent notification ahead of its words.
      const said = index === OUTCOME_SESSION && i === 0 ? `<subagent_notification>/audit</subagent_notification> ${text}` : text;
      await post(seed.machine, seed.project, sessionId, 'prompt', { promptId, text: said, origin: 'user' }, at);
      await post(seed.machine, seed.project, sessionId, 'response', { responseId: await uuidv5('screens-response', sessionId, String(i)), promptId, text: `Done: ${text.toLowerCase()}.` }, at + 2 * MINUTE);
    }
    lastPrompt.push(promptId);
    if (seed.minutes === null) {
      liveSessionId = sessionId;
    } else {
      const endedAt = startedAt + seed.minutes * MINUTE;
      const end = seed.commits === undefined ? {} : { headSha: seed.commits.end, dirty: seed.commits.dirty };
      await post(seed.machine, seed.project, sessionId, 'session.end', { endedAt, title: seed.title, summary: seed.summary, ...end }, endedAt);
    }
  }

  // The session reading fixture: a delegation linked under its first prompt, and tool results that did not succeed,
  // one on its last turn and the rest placed on no turn.
  const outcome = SESSIONS[OUTCOME_SESSION]!, outcomeSession = sessionIds[OUTCOME_SESSION]!, opening = firstPrompts[OUTCOME_SESSION]!;
  await post(outcome.machine, outcome.project, outcomeSession, 'prompt', { promptId: await uuidv5('screens-audit-child', outcomeSession), parentPromptId: opening.id,
    threadId: await uuidv5('screens-audit-thread', outcomeSession), threadLabel: 'Reviewer', origin: 'agent_dispatch', text: 'Check the port fix' }, opening.at + 1000);
  for (const [index, [toolName, input]] of ([
    ['mcp__myco__myco_search', { query: 'port' }], ['mcp__myco__myco_plans', { op: 'save' }], ['mcp__plugin_hypha_hypha__create_task', {}], ['mcp__plugin_hypha_hypha__message', {}],
    ['mcp__plugin_hypha_hypha__message', {}], ['exec_command', { command: 'routr launch --name port' }], ['exec_command', { command: 'npm test' }], ['Read', {}],
  ] as const).entries()) {
    await post(outcome.machine, outcome.project, outcomeSession, 'tool.use', { toolCallId: await uuidv5('screens-told', outcomeSession, String(index)), toolName, input, success: true, promptId: lastPrompt[OUTCOME_SESSION]! }, now - (60 - index) * MINUTE);
  }
  for (const [index, row] of [
    { tool: 'exec_command', reason: 'reported', prompt: lastPrompt[OUTCOME_SESSION]! },
    { tool: 'Read', reason: 'no_result', prompt: null },
    { tool: 'Write', reason: null, prompt: null },
    { tool: 'Grep', reason: 'pending_limit', prompt: null },
  ].entries()) {
    await post(outcome.machine, outcome.project, outcomeSession, 'tool.use', { toolCallId: await uuidv5('screens-tool', outcomeSession, String(index)), toolName: row.tool,
      input: row.tool === 'exec_command' ? { command: 'routr wait --name port' } : {}, success: false, ...(row.prompt === null ? {} : { promptId: row.prompt }), ...(row.reason === null ? {} : { resultReason: row.reason }) }, now - (40 - index) * MINUTE);
  }
  await publishCapture(url, ownerHeaders, ctx.databasePath);

  const importPath = '/api/settings/import.spores_enabled';
  const allowImport = async (value: boolean) => expectOk(await fetch(url + importPath, { method: 'PUT', headers: { ...ownerHeaders, ...await revisionHeaders({ url, ownerHeaders: () => ownerHeaders }, importPath) }, body: JSON.stringify({ value }) }), 'set spore import');
  await allowImport(true);
  const sporeIds: string[] = [];
  for (const spore of SPORES) {
    const session = SESSIONS[spore.session]!;
    if (session.project !== spore.project) throw new Error(`spore ${spore.type} names a session in another project`);
    if (spore.line === null) {
      const res = await fetch(`${url}/spores/save`, {
        method: 'POST', headers: memberHeaders(session.machine, spore.project),
        body: JSON.stringify({ channel: 'import', id: crypto.randomUUID(), agentId: 'user',
          observationType: spore.type, content: spore.content, sessionId: sessionIds[spore.session] }),
      });
      const body = await expectOk(res, `import spore ${spore.type}`) as { persisted?: boolean; spore?: { id: string; agentLine: string | null } };
      if (body.persisted !== true || !body.spore?.id || body.spore.agentLine !== null) throw new Error(`import spore ${spore.type}: ${JSON.stringify(body).slice(0, 300)}`);
      sporeIds.push(body.spore.id);
      continue;
    }
    const res = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: memberHeaders(session.machine, spore.project),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_spores', arguments: {
        op: 'save', type: spore.type, content: spore.content, agent_line: spore.line, session_id: sessionIds[spore.session], project: idOf(spore.project),
      } } }),
    });
    const body = await expectOk(res, `spore ${spore.type}`) as { result?: { structuredContent?: { result?: { id?: string; error?: string } } } };
    const saved = body.result?.structuredContent?.result;
    if (!saved?.id) throw new Error(`spore ${spore.type}: ${JSON.stringify(body).slice(0, 300)}`);
    sporeIds.push(saved.id);
  }

  await allowImport(false);
  for (const artifact of OUTCOME_ARTIFACTS) {
    const seed = SESSIONS[OUTCOME_SESSION]!;
    const res = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: memberHeaders(seed.machine, seed.project),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_outcomes', arguments: {
        op: 'report', session_id: sessionIds[OUTCOME_SESSION], project: idOf(seed.project), ...artifact,
      } } }),
    });
    const body = await expectOk(res, `report ${artifact.kind}`) as { result?: { structuredContent?: { result?: { created?: boolean; error?: string } } } };
    if (body.result?.structuredContent?.result?.created !== true) throw new Error(`report ${artifact.kind}: ${JSON.stringify(body).slice(0, 300)}`);
  }

  for (const { old, by } of SUPERSEDED) {
    const replaced = SPORES[old]!;
    const session = SESSIONS[replaced.session]!;
    const res = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: memberHeaders(session.machine, replaced.project),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_spores', arguments: {
        op: 'supersede', old_spore_id: sporeIds[old], new_spore_id: sporeIds[by], reason: 'The newer spore names the fix.', session_id: sessionIds[replaced.session], project: idOf(replaced.project),
      } } }),
    });
    const body = await expectOk(res, `supersede spore ${old}`) as { result?: { structuredContent?: { result?: { status?: string; error?: string } } } };
    if (body.result?.structuredContent?.result?.status === undefined) throw new Error(`supersede spore ${old}: ${JSON.stringify(body).slice(0, 300)}`);
  }

  for (const plan of PLANS) {
    const session = SESSIONS[plan.session]!;
    const planKey = await uuidv5('plan', idOf(plan.project), plan.path);
    const at = now - session.startedAgo * MINUTE + 5 * MINUTE;
    await post(session.machine, plan.project, sessionIds[plan.session]!, 'plan', {
      planKey, promptId: lastPrompt[plan.session], title: plan.title, originPath: plan.path,
      content: plan.handedTo === undefined ? plan.content : `${plan.content}\n\n<!-- myco-handoff:start -->\n## Handoff\n- **Source session:** ${sessionIds[plan.session]}\n<!-- myco-handoff:end -->`,
      status: plan.status,
      ...(plan.tags === undefined ? {} : { tags: plan.tags }),
    }, at);
    if (plan.handedTo === undefined) continue;
    const body = await expectOk(await fetch(`${url}/mcp`, {
      method: 'POST', headers: memberHeaders(SESSIONS[plan.handedTo]!.machine, plan.project),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_plans', arguments: {
        op: 'receive', id: planKey, session_id: sessionIds[plan.handedTo], project: idOf(plan.project),
      } } }),
    }), `receive ${plan.title}`) as { result?: { structuredContent?: { result?: { handed_over_by?: string } } } };
    if (body.result?.structuredContent?.result?.handed_over_by !== sessionIds[plan.session]) throw new Error(`receive ${plan.title}: ${JSON.stringify(body).slice(0, 300)}`);
  }

  // An access key that expires in three days, minted the way an admin mints one.
  await expectOk(await fetch(`${url}/api/projects/${idOf('myco')}/grants`, {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({ label: 'CI deploys', expires_in_days: 3 }),
  }), 'mint an access key');

  // Two open invitations, minted the way an admin mints them: one for a new teammate, one to add a machine for Lin.
  await expectOk(await fetch(`${url}/api/enrollment`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ ttlMinutes: 1440, projects: [idOf('myco'), idOf('atlas-web')] }) }), 'invite a teammate');
  await expectOk(await fetch(`${url}/api/enrollment`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ memberId: READER.id, ttlMinutes: 60 }) }), 'add a machine for Lin');
  // Learning and the code map are switched on where Myco's runs are, so a member can start either from Myco's work.
  for (const capability of ['vault_evolution', 'canopy']) {
    const path = `/api/projects/${idOf('myco')}/capabilities/${capability}`;
    await expectOk(await fetch(`${url}${path}`, {
      method: 'PUT', headers: { ...ownerHeaders, ...await revisionHeaders({ url, ownerHeaders: () => ownerHeaders }, path) }, body: JSON.stringify({ enabled: true }),
    }), `switch on ${capability}`);
  }
  // Imported sessions are titled, as production has it.
  await expectOk(await fetch(`${url}/api/titling-backfill`, { method: 'PUT', headers: { ...ownerHeaders, ...await revisionHeaders({ url, ownerHeaders: () => ownerHeaders }, '/api/titling-backfill') }, body: JSON.stringify({ enabled: true }) }), 'title imported sessions');

  for (const repository of WAITING_REPOSITORIES) {
    const res = await fetch(`${url}${REPORT_UNCAPTURED_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.tokens[repository.machine]!}`, [PROTOCOL_HEADER]: String(SERVER_PROTOCOL), 'content-type': 'application/json' },
      body: JSON.stringify({
        rootKey: repository.rootKey, label: repository.label, ...(repository.remote === null ? {} : { remote: `https://${repository.remote}` }),
        reason: repository.reason, held: repository.held, sessions: repository.sessions,
        ...('folder' in repository ? { folders: [{ key: 'c1a0de5c1a0de500', name: repository.folder }] } : {}),
      }),
    });
    const body = await expectOk(res, `report ${repository.label}`);
    if (body.persisted !== true) throw new Error(`report ${repository.label}: refused ${JSON.stringify(body)}`);
  }

  // The machine asks which project each refused repository joins, as its hooks' join does.
  const resolve = async (machine: MachineKey, repository: { rootKey: string; label: string; remote: string }) => {
    const res = await fetch(`${url}${RESOLVE_PROJECT_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.tokens[machine]!}`, [PROTOCOL_HEADER]: String(SERVER_PROTOCOL), 'content-type': 'application/json' },
      body: JSON.stringify({ rootKey: repository.rootKey, label: repository.label, remote: `https://${repository.remote}`, held: 'held', sessions: 1 }),
    });
    return expectOk(res, `resolve ${repository.label}`);
  };
  const [archived] = REFUSED_REPOSITORIES;
  // One clone of old-site joins its project, an admin archives that project, and the next clone is turned away.
  const joined = await resolve(archived.machine, { ...archived, rootKey: 'd4e5f60718293a4b' });
  if (joined.persisted !== true) throw new Error(`resolve old-site: ${JSON.stringify(joined)}`);
  await expectOk(await fetch(`${url}/api/projects/${String(joined.projectId)}/archive`, { method: 'POST', headers: ownerHeaders }), 'archive old-site');
  // While project creation is kept with admins, prototype has no project to join; creation is handed back after.
  const creationPath = '/api/settings/capture.auto_create_projects';
  const creation = async (value: boolean) => fetch(`${url}${creationPath}`, { method: 'PUT', headers: { ...ownerHeaders, ...await revisionHeaders({ url, ownerHeaders: () => ownerHeaders }, creationPath) }, body: JSON.stringify({ value }) });
  await expectOk(await creation(false), 'keep project creation with admins');
  for (const repository of REFUSED_REPOSITORIES) {
    const refused = await resolve(repository.machine, repository);
    if (refused.persisted !== false || refused.code !== repository.reason) throw new Error(`resolve ${repository.label}: ${JSON.stringify(refused)}`);
  }
  await expectOk(await creation(true), 'let machines create projects again');

  // Search reads with Ollama's bge-m3, chosen before anything was built, and a switch to nomic-embed-text is under way.
  await expectOk(await fetch(`${url}/api/embedding`, { method: 'PUT', headers: { ...ownerHeaders, ...await revisionHeaders({ url, ownerHeaders: () => ownerHeaders }, '/api/embedding') }, body: JSON.stringify({ provider: 'ollama', model: 'bge-m3' }) }), 'choose the embedding model');
  await seedSessionAudit(ctx.databasePath, sessionIds[OUTCOME_SESSION]!, sporeIds[0]!);
  seedEmbeddingSwitch(ctx.databasePath, now);

  settleReceiptTimes(ctx.databasePath, liveSessionId, now);
  settleWaitingRepositories(ctx.databasePath, now);
  seedRunners(ctx.databasePath, now);
  seedTurnCards(ctx.databasePath, turns);
  settleSporeTimes(ctx.databasePath, sporeIds, now);
  const curationHeaders=memberHeaders(SESSIONS[6]!.machine,'myco');
  const curationTool=async(arguments_:Record<string,unknown>)=>{
    const response=await fetch(url+'/mcp',{method:'POST',headers:curationHeaders,body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'myco_spores',arguments:{project:idOf('myco'),...arguments_}}})});
    const body=await expectOk(response,'curation fixture') as {result?:{structuredContent?:{result?:Record<string,unknown>}}};
    const result=body.result?.structuredContent?.result;if(result?.error!==undefined||result===undefined)throw new Error('Curation fixture was refused');return result;
  };
  const original=await curationTool({op:'save',type:'gotcha',agent_line:'When curation combines distinct situations, keep their original guidance.',content:'Original guidance for the curation undo screen.'});
  await curationTool({op:'consolidate',observation_type:'wisdom',source_spore_ids:[{id:original.id,revision:0}],consolidated_content:'Combined guidance for the curation undo screen.',agent_line:'When reviewing combined guidance, check its original situations.'});
  for (const { spore, question } of SEARCH_QUESTIONS) {
    await expectOk(await fetch(`${url}/api/projects/${idOf('myco')}/search-check/questions`, { method: 'POST', headers: ownerHeaders, body: JSON.stringify({ question, answer: { kind: 'spore', id: sporeIds[spore === 10 ? 11 : spore ?? 0] } }) }), 'keep a search question');
  }
  seedSearchCheck(ctx.databasePath, sporeIds, now);
  const runs = seedRuns(ctx.databasePath, now, sporeIds, sessionIds);
  seedReleaseState(ctx.databasePath, sessionIds, now);
  seedUnappliedSettings(ctx.databasePath, now);

  return {
    projects: PROJECTS.map((p) => ({ projectId: p.projectId, name: p.name })),
    sessions: SESSIONS.length,
    liveSessionId,
    spores: SPORES.length+2,
    plans: PLANS.length,
    runs,
  };
}

/** What the check found two hours ago and a week before that, as the upkeep step records it: the fixture's server has no search by meaning to measure with. */
function seedSearchCheck(databasePath: string, sporeIds: string[], now: number): void {
  const sqlite = new Database(databasePath);
  try {
    const at = now - 2 * 3_600_000;
    for (const { spore, question, outcome, place } of SEARCH_QUESTIONS) {
      sqlite.query('UPDATE search_questions SET answer_id = ?, outcome = ?, place = ?, checked_at = ? WHERE project_id = ? AND question = ?')
        .run(spore === null ? 'spore-no-longer-here' : sporeIds[spore]!, outcome, place, outcome === null ? null : at, idOf('myco'), question);
    }
    sqlite.query('UPDATE search_checks SET due_at = ? WHERE project_id = ?').run(now + DAY, idOf('myco'));
    const day = sqlite.query('INSERT INTO search_check_days (project_id, day, measured_at, asked, in_first, in_three, in_twenty, gone) VALUES (?, ?, ?, 3, ?, ?, ?, ?)');
    for (const [measuredAt, first, three, twenty, gone] of [[at, 1, 1, 2, 1], [at - 7 * DAY, 0, 1, 2, 0]] as const) day.run(idOf('myco'), new Date(measuredAt).toISOString().slice(0, 10), measuredAt, first, three, twenty, gone);
  } finally { sqlite.close(); }
}

/** The search the fixture's Ollama models are partitioned under. */
const OLLAMA_KEY = (model: string) => JSON.stringify(['ollama', model, 'http://localhost:11434/api/embed']);

/** Stored values from an older release, alongside the settings the fixture's current consumers use, and a folder Lin chose never to be asked about. */
function seedUnappliedSettings(databasePath: string, now: number): void {
  const sqlite = new Database(databasePath);
  try {
    sqlite.query(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('import.window_days', '"old-value"', ?, ?)
      ON CONFLICT(leaf) DO UPDATE SET value = excluded.value`).run(now, OWNER.id);
    sqlite.query(`UPDATE deployment_settings SET value = json_set(value, '$."cortex-instructions"', json(?)) WHERE leaf = 'agent.tasks'`)
      .run(JSON.stringify({ schedule: { maxRunsPerDay: 3 } }));
    sqlite.query(`INSERT INTO machine_settings(machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.connect_roots', ?, ?, ?)` )
      .run(MACHINE_IDS.buildbox, JSON.stringify({ ['a'.repeat(64)]: PROJECTS[0].projectId, stale: 7 }), now, READER.id);
    sqlite.query(`INSERT INTO machine_settings(machine_id, leaf, value, updated_at, updated_by) VALUES (?, 'capture.quiet_folders', ?, ?, ?)` )
      .run(MACHINE_IDS.buildbox, JSON.stringify({ ['b'.repeat(32)]: 'experiments' }), now, READER.id);
  } finally { sqlite.close(); }
}

/**
 * Search built with bge-m3 for every source, and a switch to nomic-embed-text a third of the way through, started twelve
 * minutes ago by the owner. Each receipt stands for a vector the embedding run wrote; the fixture serves no search by
 * meaning, so no vector is stored.
 */
function seedEmbeddingSwitch(databasePath: string, now: number): void {
  const sqlite = new Database(databasePath);
  sqlite.exec('PRAGMA busy_timeout = 5000');
  try {
    const total = (sqlite.query(`SELECT COUNT(*) AS n FROM embedding_sources`).get() as { n: number }).n;
    const receipts = (modelKey: string, count: number) => sqlite.query(`INSERT INTO embedding_receipts (project_id, model_key, id, type, record_id, revision, ready, updated_at)
      SELECT project_id, ?, lower(hex(randomblob(16))), type, record_id, revision, 1, ? FROM embedding_sources ORDER BY type, record_id LIMIT ?`).run(modelKey, now, count);
    receipts(OLLAMA_KEY('bge-m3'), total);
    receipts(OLLAMA_KEY('nomic-embed-text'), Math.floor(total / 3));
    sqlite.query(`INSERT INTO embedding_switches (slot, id, provider, model, endpoint, model_key, from_model_key, estimated_tokens, estimated_sources, progressed_at, state, reason, started_at, started_by, updated_at)
      VALUES ('deployment', ?, 'ollama', 'nomic-embed-text', NULL, ?, ?, 48000, 30, ?, 'building', NULL, ?, ?, ?)`)
      .run(crypto.randomUUID(), OLLAMA_KEY('nomic-embed-text'), OLLAMA_KEY('bge-m3'), now - 2 * MINUTE, now - 12 * MINUTE, OWNER.id, now - 12 * MINUTE);
  } finally {
    sqlite.close();
  }
}

/**
 * The seed posts two days of capture in a few seconds, so every row's receipt
 * time is the seed's own moment. This sets each receipt to the time its event
 * says it happened, so recency reads as it would after two real days, and
 * leaves the live session's last receipt a minute before the server's own clock.
 */
function settleReceiptTimes(databasePath: string, liveSessionId: string, now: number): void {
  const sqlite = new Database(databasePath);
  sqlite.exec('PRAGMA busy_timeout = 5000');
  try {
    const tables = sqlite.query(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>;
    for (const { name } of tables) {
      const columns = new Set((sqlite.query(`SELECT name FROM pragma_table_info(?)`).all(name) as Array<{ name: string }>).map((c) => c.name));
      if (columns.has('received_at') && columns.has('created_at')) sqlite.exec(`UPDATE "${name}" SET received_at = created_at WHERE created_at IS NOT NULL`);
    }
    sqlite.exec(`UPDATE sessions SET
      first_received_at = COALESCE((SELECT MIN(e.created_at) FROM events e WHERE e.project_id = sessions.project_id AND e.session_id = sessions.session_id), first_received_at),
      last_received_at = COALESCE((SELECT MAX(e.created_at) FROM events e WHERE e.project_id = sessions.project_id AND e.session_id = sessions.session_id), last_received_at)`);
    // The server judges live by its own clock, which can run up to a day ahead of the fixture's now.
    sqlite.query('UPDATE sessions SET last_received_at = ? WHERE session_id = ?').run(Math.max(now, Date.now()) - MINUTE, liveSessionId);
  } finally {
    sqlite.close();
  }
}

/**
 * A session's title and summary, as Myco's titling writes them: for the live session ten minutes in, for any other at
 * its end. A capture's own end carries none the server stores. It is set before the session's first turn, since the
 * server queues a title for a session still owed one once a turn has ended.
 */
function seedTitle(databasePath: string, sessionId: string, seed: (typeof SESSIONS)[number], now: number): void {
  // A title's age is judged by the server's clock for a session at work, as whether it is live is.
  const at = seed.minutes === null ? Math.max(now, Date.now()) - (seed.startedAgo - 12) * MINUTE : now - (seed.startedAgo - seed.minutes - 2) * MINUTE;
  const sqlite = new Database(databasePath);
  sqlite.exec('PRAGMA busy_timeout = 5000');
  try {
    sqlite.query('UPDATE sessions SET title = ?, summary = ?, titled_at = ? WHERE project_id = ? AND session_id = ?')
      .run(seed.title, seed.summary, at, idOf(seed.project), sessionId);
  } finally {
    sqlite.close();
  }
}

/**
 * The card each captured turn has, as learning writes it once a turn settles: what was asked and what the reply said.
 * The publisher holds a pending card for each turn it published, which the learned card replaces. Search finds prompts
 * and replies through these cards.
 */
function seedTurnCards(databasePath: string, turns: ReadonlyArray<{ projectId: string; sessionId: string; id: string; text: string; at: number }>): void {
  const sqlite = new Database(databasePath);
  sqlite.exec('PRAGMA busy_timeout = 5000');
  try {
    for (const turn of turns) {
      sqlite.query(`INSERT INTO turn_cards (project_id, session_id, turn_key, state, card, created_at, carded_at) VALUES (?, ?, ?, 'carded', ?, ?, ?)
        ON CONFLICT (project_id, session_id, turn_key) DO UPDATE SET state = 'carded', card = excluded.card, carded_at = excluded.carded_at,
          settle_at = NULL, due_at = NULL`)
        .run(turn.projectId, turn.sessionId, turn.id, `${turn.text}. Done: ${turn.text.toLowerCase()}.`, turn.at, turn.at + 2 * MINUTE);
    }
  } finally {
    sqlite.close();
  }
}

/**
 * The release check's answer for the session whose fix shipped ("Flaky test
 * port collision fixed"), recorded from its clean end commit as the check
 * records its source. No Project here has release provenance configured, so
 * no check runs to replace it.
 */
function seedReleaseState(databasePath: string, sessionIds: string[], now: number): void {
  const seed = SESSIONS[OUTCOME_SESSION]!;
  if (seed.commits === undefined) throw new Error('the outcome session observes no commits');
  const projectId = idOf(seed.project);
  const sessionId = sessionIds[OUTCOME_SESSION]!;
  const checkedAt = now - 30 * MINUTE;
  const sqlite = new Database(databasePath);
  sqlite.exec('PRAGMA busy_timeout = 5000');
  try {
    sqlite.query(`INSERT INTO knowledge_release_state (project_id, id, identity_key, namespace, record_id, source_session_id, state, confidence,
        basis_kind, basis_ref, basis_sha, release_pr_number, reason, evidence_json, checked_at, created_at)
      VALUES (?, 'rs_screens_outcome', ?, 'sessions', ?, ?, 'released', 'high', 'github_pr_squash', 'refs/tags/myco/v2.0.3', ?, 1873, 'PR #1873 merge commit is contained in production ref refs/tags/myco/v2.0.3', ?, ?, ?)`)
      .run(projectId, `${projectId}:sessions:${sessionId}`, sessionId, sessionId, commit('c07e5d2'),
        JSON.stringify({ source: `session_end:${seed.commits.end}:0` }), checkedAt, checkedAt);
  } finally {
    sqlite.close();
  }
}

/**
 * The tool that saves a spore stamps it with the server's own clock, which runs
 * ahead of the fixture's now. Each spore is set to ten minutes into the session
 * it came from, so it falls on the fixture's day as that session does; a spore
 * a run wrote is set to the run's end in `seedRuns`.
 */
function settleSporeTimes(databasePath: string, sporeIds: string[], now: number): void {
  const sqlite = new Database(databasePath);
  sqlite.exec('PRAGMA busy_timeout = 5000');
  try {
    for (const [index, spore] of SPORES.entries()) {
      const at = now - (SESSIONS[spore.session]!.startedAgo - 10) * MINUTE;
      sqlite.query('UPDATE spores SET created_at = ?, updated_at = NULL WHERE project_id = ? AND id = ?').run(at, idOf(spore.project), sporeIds[index]!);
    }
  } finally {
    sqlite.close();
  }
}

/**
 * Myco's runs on the `myco` project, each with what it wrote as the server
 * records it: spores carry their run's id as author, and a title or a map
 * written is a `run_write` event naming its tool.
 *
 * Today: a learning run that failed after saving two spores, a learning run
 * that saved four (started by hand by Lin, a member), two titling runs, a map
 * update that failed with its cause in its report on Lin's build box, an index
 * update that failed and a later one that succeeded, a skipped titling run and
 * a learning run held off because learning was switched off. Yesterday: a map
 * update Ada started by hand, and a learning run.
 *
 * Each run that ran names the machine it ran on (the credential it held), the
 * agent it ran in and who started it; every run but the titling runs reported
 * its cost.
 *
 * What came of one session ("Flaky test port collision fixed"): the learning run
 * that saved four recorded reading it and wrote a spore from it; the failed one
 * wrote a spore from it with no record of reading it; a titling run dispatched on
 * it recorded reading it and titled it; and an earlier titling run dispatched on
 * it recorded nothing, as titling runs from before reads were recorded did.
 */
function seedRuns(databasePath: string, now: number, sporeIds: string[], sessionIds: string[]): number {
  const sqlite = new Database(databasePath);
  sqlite.exec('PRAGMA busy_timeout = 5000');
  sqlite.exec('PRAGMA foreign_keys = ON');
  try {
    sqlite.query(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'Myco', 'built-in', 1, ?)`).run(now - 60 * DAY);
    const runs: Array<{
      id: string; task: string; status: string; startedAgo: number; minutes: number; error?: string; context?: Record<string, unknown>; report?: string;
      /** What the run recorded writing: a title names the session it titled. */
      wrote?: { tool: string; session?: number };
      /** The session the run's dispatch named, by its place in SESSIONS. */
      target?: number;
      /** Who started it: a member by hand, else Myco's schedule. */
      by?: FixtureMember;
      /** The machine it ran on; the studio Mac when left out. */
      machine?: MachineKey;
      /** The agent it ran in; Claude Code when left out. */
      agent?: string;
      /** Whether it reported what it cost. */
      costless?: true;
    }> = [
      { id: 'run_4f1c9a2e7b', task: 'extract-curate', status: 'failed', startedAgo: 2 * 60, minutes: 6, error: 'the run exceeded its turn budget', report: 'Saved 2 spores from 3 sessions before the turn budget ran out.' },
      { id: 'run_a2c4e6f801', task: 'extract-curate', status: 'completed', startedAgo: 5 * 60, minutes: 8, report: 'Read 1 session and saved 4 spores from it.', by: READER, agent: 'codex' },
      { id: 'run_7d1e2f3a40', task: 'title-summary', status: 'completed', startedAgo: 3 * 60, minutes: 1, report: 'Titled one session.', target: 1, wrote: { tool: TITLE_WRITE_TOOL, session: 1 }, costless: true },
      { id: 'run_7d1e2f3b51', task: 'title-summary', status: 'completed', startedAgo: 3 * 60 + 4, minutes: 1, report: 'Titled one session.', target: OUTCOME_SESSION, wrote: { tool: TITLE_WRITE_TOOL, session: OUTCOME_SESSION }, costless: true },
      { id: 'run_0b5e7c1d2a', task: 'title-summary', status: 'completed', startedAgo: 9 * 60, minutes: 1, target: OUTCOME_SESSION },
      { id: 'run_5e0b1c2d3f', task: 'canopy-map', status: 'failed', startedAgo: 3 * 60 + 30, minutes: 15, error: 'the run ended without its artifact', report: 'repo.sha256 is absent from this checkout, so the map could not be verified; the previous map is kept.', machine: 'buildbox', agent: 'codex' },
      { id: 'run_8d20b6c1f3', task: 'embedding-reconcile', status: 'failed', startedAgo: 95, minutes: 1, error: 'the embedding provider answered 503' },
      { id: 'run_8d20b6c2a9', task: 'embedding-reconcile', status: 'completed', startedAgo: 80, minutes: 1 },
      { id: 'run_b73e05d4c8', task: 'title-summary', status: 'skipped', startedAgo: 60, minutes: 0, context: { reason: 'no session is waiting for a title' } },
      { id: 'run_d4e5f6a7b8', task: 'extract-curate', status: 'skipped', startedAgo: 30, minutes: 0, context: { reason: 'capability_off' } },
      { id: 'run_c19f7a0e55', task: 'canopy-map', status: 'completed', startedAgo: 20 * 60, minutes: 4, report: 'Mapped 412 files at the latest commit.', wrote: { tool: MAP_WRITE_TOOL }, by: OWNER },
      { id: 'run_e0a4d2b917', task: 'extract-curate', status: 'completed', startedAgo: 27 * 60, minutes: 9, report: 'Saved 3 spores from 4 sessions.' },
    ];
    // The credential each machine's worker holds a run with: the newest one the machine was issued.
    const credentialOf = (machine: MachineKey): string => {
      const row = sqlite.query('SELECT id FROM member_credentials WHERE machine_id = ? ORDER BY lineage_started_at DESC LIMIT 1').get(machineOf(machine).id) as { id: string } | null;
      if (row === null) throw new Error(`machine ${machine} holds no credential`);
      return row.id;
    };
    for (const run of runs) {
      const startedAt = now - run.startedAgo * MINUTE;
      const context = { ...run.context, ...(run.target === undefined ? {} : { session_id: sessionIds[run.target] }) };
      const ran = run.status !== 'skipped';
      const cost = ran ? 0.12 * Math.max(1, run.minutes) : null;
      sqlite.query(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at, completed_at, resumable, error, run_context, tokens_used, cost_usd, cost_source, estimated_cost_usd, harness, leased_by, dispatch_spec)
        VALUES (?, ?, 'myco-agent', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        idOf('myco'), run.id, run.task, run.status, startedAt, startedAt + run.minutes * MINUTE, run.error ?? null,
        Object.keys(context).length === 0 ? null : JSON.stringify(context), ran ? 18_000 + run.minutes * 1_500 : null,
        ran && run.costless !== true ? cost : null, ran && run.costless !== true ? 'estimated' : null, cost,
        ran ? run.agent ?? 'claude-code' : null, ran ? credentialOf(run.machine ?? 'studio') : null,
        JSON.stringify({ task: run.task, actor: run.by?.id ?? 'clock' }),
      );
      if (run.report) {
        sqlite.query(`INSERT INTO agent_reports (project_id, run_id, agent_id, action, summary, created_at) VALUES (?, ?, 'myco-agent', 'summary', ?, ?)`)
          .run(idOf('myco'), run.id, run.report, startedAt + run.minutes * MINUTE);
      }
      if (run.wrote) {
        const payload = run.wrote.session === undefined ? {} : { session_id: sessionIds[run.wrote.session] };
        sqlite.query(`INSERT INTO agent_run_events (project_id, run_id, event_type, tool_name, outcome, payload, recorded_at) VALUES (?, ?, ?, ?, 'ok', ?, ?)`)
          .run(idOf('myco'), run.id, RUN_WRITE_EVENT, run.wrote.tool, JSON.stringify(payload), startedAt + run.minutes * MINUTE);
      }
    }
    const mapRun = 'run_c19f7a0e55';
    const pin = { branch: 'main', commit: '8194811abcdef01238194811abcdef01238194811a' };
    const identity = { status: 'reported', source: 'result', primary: { model: 'claude-sonnet-4-6' }, models: [{ model: 'claude-sonnet-4-6', source: 'result', usage: null }] };
    const requested = { tier: 'high', model: 'opus', effort: 'high', sources: { tier: 'task', model: 'default' } };
    sqlite.query(`UPDATE agent_runs SET instruction = ?, execution_overrides = ?, usage_data = ?, cost_data = ?, queued_at = started_at - 3536, run_context = ? WHERE project_id = ? AND id = ?`)
      .run('Examine the pinned repository and update its code map.\nKeep every map entry to one bounded line.', JSON.stringify({ requested }), JSON.stringify({ identity }), JSON.stringify({ provenance: 'harness_estimate' }), JSON.stringify({ repository: pin }), idOf('myco'), mapRun);
    sqlite.query('UPDATE agent_reports SET summary = ?, details = ? WHERE project_id = ? AND run_id = ?')
      .run('Updated the code map after correcting one invalid entry.', JSON.stringify({ examined: 'src/core', recovery: 'Corrected the map text and saved the map.' }, null, 2), idOf('myco'), mapRun);
    const callStart = now - 20 * 60 * MINUTE;
    for (const [offset, call] of [
      { tool: 'myco_run_map', op: 'get', ms: 38 },
      { tool: 'myco_run_map', op: 'write', ms: 10, failure: { code: 'tool_failure', message: 'Map text must be a bounded nonempty line.' } },
      { tool: 'myco_run_map', op: 'write', ms: 117 },
      { tool: 'myco_run', op: 'report', ms: 40 },
    ].entries()) {
      sqlite.query(`INSERT INTO agent_run_events (project_id, run_id, event_type, tool_name, outcome, payload, recorded_at, duration_ms) VALUES (?, ?, 'run_tool', ?, ?, ?, ?, ?)`)
        .run(idOf('myco'), mapRun, call.tool, call.failure === undefined ? 'success' : 'failed', JSON.stringify({ op: call.op, duration_ms: call.ms, ...(call.failure === undefined ? {} : { failure: call.failure }) }), callStart + (offset + 1) * MINUTE, call.ms);
    }
    // The map run's one attempt and the step log its worker kept: the files it read, a search, a command, and the
    // Myco calls above, the first map write failing and the second landing. Its report carries the agent's account.
    const attempt = 'fixture-map-attempt';
    sqlite.query(`INSERT INTO agent_run_attempts (project_id, run_id, attempt_id, leased_by, machine_id, claimed_at, steps_total, steps_overflow, unrecognized) VALUES (?, ?, ?, ?, ?, ?, 8, 0, ?)`)
      .run(idOf('myco'), mapRun, attempt, credentialOf('studio'), machineOf('studio').id, callStart, JSON.stringify({ total: 0, shapes: {} }));
    for (const [seq, step] of [
      { at: MINUTE - 2_000, ms: 2_400, kind: 'myco', tool: 'mcp__myco__myco_run_map', target: 'get' },
      { at: MINUTE + 5_000, ms: 64, kind: 'read', tool: 'Read', target: 'packages/myco/src/runner/loop.ts' },
      { at: MINUTE + 9_000, ms: 41, kind: 'read', tool: 'Read', target: 'packages/myco-shared/src/command-shape.ts' },
      { at: MINUTE + 14_000, ms: 312, kind: 'search', tool: 'Grep', target: 'packages/myco-server/src' },
      { at: MINUTE + 20_000, ms: 1_870, kind: 'command', tool: 'Bash', target: 'git log --oneline' },
      { at: 2 * MINUTE - 2_000, ms: 2_300, kind: 'myco', tool: 'mcp__myco__myco_run_map', target: 'write', outcome: 'error' },
      { at: 3 * MINUTE - 2_000, ms: 2_400, kind: 'myco', tool: 'mcp__myco__myco_run_map', target: 'write' },
      { at: 4 * MINUTE - 2_000, ms: 2_250, kind: 'myco', tool: 'mcp__myco__myco_run', target: 'report' },
    ].entries()) {
      sqlite.query(`INSERT INTO agent_run_steps (project_id, run_id, attempt_id, seq, call_id, kind, tool, target, outcome, exit_code, started_at, ended_at, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`)
        .run(idOf('myco'), mapRun, attempt, seq, `call-${seq + 1}`, step.kind, step.tool, step.target, step.outcome ?? 'ok', callStart + step.at, callStart + step.at + step.ms, callStart + 5 * MINUTE);
    }
    sqlite.query(`INSERT INTO attempt_head (project_id, run_id, attempt_id, received) VALUES (?, ?, ?, 8)`).run(idOf('myco'), mapRun, attempt);
    sqlite.query('UPDATE agent_reports SET audit = ? WHERE project_id = ? AND run_id = ?').run(JSON.stringify({
      steps: ['Read the current code map', 'Read the files changed since the map was made', 'Wrote the updated map', 'Corrected one entry the map refused and saved it again'],
      examined: ['packages/myco/src/runner/loop.ts', 'packages/myco-shared/src'],
      commands: ['git log --oneline'],
      failures: [{ what: 'The first map write was refused: one entry was too long', recovery: 'Shortened the entry and saved the map again' }],
      reasoning: 'The map now matches the pinned commit; only the runner and shared shaping changed.',
      omitted: 0,
    }), idOf('myco'), mapRun);
    // Each learning run's spores, by their place in SPORES: every one in the `myco` project, saved as the run ended.
    const authored: Record<string, number[]> = { run_4f1c9a2e7b: [0, 1], run_a2c4e6f801: [2, 5, 9, 10] };
    for (const [runId, indexes] of Object.entries(authored)) {
      const run = runs.find((r) => r.id === runId)!;
      const endedAt = now - (run.startedAgo - run.minutes) * MINUTE;
      for (const [offset, index] of indexes.entries()) {
        if (SPORES[index]?.project !== 'myco') throw new Error(`spore ${index} is not in the myco project`);
        sqlite.query('UPDATE spores SET author = ?, created_at = ? WHERE project_id = ? AND id = ?').run(runId, endedAt - (indexes.length - offset), idOf('myco'), sporeIds[index]!);
      }
    }
    // The sessions a run's run tools served it, as the read hook records them: the learning run that saved four, and the titling run that titled it, each read the outcome session as it started.
    for (const reader of runs.filter((r) => r.id === 'run_a2c4e6f801' || r.id === 'run_7d1e2f3b51')) {
      sqlite.query('INSERT INTO run_reads (project_id, run_id, session_id, token_id, received_at) VALUES (?, ?, ?, ?, ?)')
        .run(idOf('myco'), reader.id, sessionIds[OUTCOME_SESSION]!, 'fixture-run-credential', now - reader.startedAgo * MINUTE + 30_000);
    }
    return runs.length;
  } finally {
    sqlite.close();
  }
}

/**
 * The owner's studio Mac as a worker: it checked in three minutes before the
 * fixture's now, reported Claude Code and Codex signed in, and found nothing
 * it could take. The server reads recency by its own clock, so the contact is
 * not recent there: Health lists the machine as not heard from lately.
 */
/** Each reported repository's first and last report at the times the fixture names, as after days of sessions there. */
function settleWaitingRepositories(databasePath: string, now: number): void {
  const sqlite = new Database(databasePath);
  try {
    for (const repository of [...WAITING_REPOSITORIES, ...REFUSED_REPOSITORIES]) {
      sqlite.query('UPDATE uncaptured_roots SET first_seen_at = ?, last_seen_at = ? WHERE machine_id = ? AND root_key = ?')
        .run(now - repository.firstAgo * MINUTE, now - repository.seenAgo * MINUTE, machineOf(repository.machine).id, repository.rootKey);
    }
  } finally {
    sqlite.close();
  }
}

/**
 * Registered runners, each bound to the machine its registration was approved for: one on Lin's build box, which also
 * captures, so its page is both; two on one machine that only runs Myco's work, one online and one quiet for hours; one
 * machine whose runner went quiet hours ago; and one removed.
 * The online two report a contact an hour ahead, as a machine whose clock runs fast does, so they stay online for the
 * whole run without a runner checking in.
 */
export const RUNNERS = [
  { id: 'rn_buildbox', name: 'lin-buildbox', machineId: MACHINE_IDS.buildbox, seenAgo: -HOUR, os: 'linux', arch: 'x64', removed: false },
  { id: 'rn_homelab', name: 'homelab-mini', machineId: MACHINE_IDS.homelab, seenAgo: -HOUR, os: 'darwin', arch: 'arm64', removed: false },
  { id: 'rn_homelab2', name: 'homelab-mini-2', machineId: MACHINE_IDS.homelab, seenAgo: 3 * HOUR, os: 'darwin', arch: 'arm64', removed: false },
  { id: 'rn_closet', name: 'closet-pc', machineId: MACHINE_IDS.closet, seenAgo: 5 * HOUR, os: 'win32', arch: 'x64', removed: false },
  { id: 'rn_retired', name: 'old-laptop', machineId: MACHINE_IDS.retired, seenAgo: 12 * DAY, os: 'darwin', arch: 'x64', removed: true },
] as const;

function seedRunners(databasePath: string, now: number): void {
  const sqlite = new Database(databasePath);
  sqlite.exec('PRAGMA busy_timeout = 5000');
  // Whether a runner is online is judged against the server's own clock, which runs ahead of the fixture's.
  const realNow = Date.now();
  try {
    const offers = JSON.stringify([offeredHarness('claude-code'), offeredHarness('codex'), { id: 'cursor', authenticated: false }]);
    for (const runner of RUNNERS) {
      const seenAt = realNow - runner.seenAgo;
      sqlite.query(`INSERT INTO runners (id, name, state, created_at, created_by_member, removed_at, last_contact_at, machine_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(runner.id, runner.name, runner.removed ? 'removed' : 'enabled', now - 30 * DAY, OWNER.id, runner.removed ? now - 10 * DAY : null, seenAt, runner.machineId);
      sqlite.query(`INSERT INTO runner_credentials (id, runner_id, token_hash, epoch, issued_at, expires_at, lineage_root) VALUES (?, ?, ?, 1, ?, ?, ?)`)
        .run(`rc_${runner.id}`, runner.id, `fixture-${runner.id}`, now - DAY, now + 30 * DAY, `rc_${runner.id}`);
      sqlite.query(`INSERT INTO runner_contacts (runner_id, machine_id, os, version, offers, capabilities, last_reason, last_seen_at, updated_at) VALUES (?, ?, ?, '2.0.0-alpha.29', ?, '[]', 'no_work', ?, ?)`)
        .run(runner.id, runner.machineId, runner.os, offers, seenAt, seenAt);
      sqlite.query(`INSERT INTO runner_observations (runner_id, arch, availability, reason, observed_at) VALUES (?, ?, 'ready', 'Reports a signed-in agent.', ?)`)
        .run(runner.id, runner.arch, seenAt);
    }
  } finally {
    sqlite.close();
  }
}

/** Wakes the server until every captured event is published into its session's document, as the clock's wakes would. */
async function publishCapture(url: string, ownerHeaders: Record<string, string>, databasePath: string): Promise<void> {
  const pending = (): number => {
    const sqlite = new Database(databasePath);
    sqlite.exec('PRAGMA busy_timeout = 5000');
    try {
      return (sqlite.query(`SELECT (SELECT COUNT(*) FROM publish_queue) + (SELECT COUNT(*) FROM session_documents WHERE state = 'live' AND due_at = 0) AS n`).get() as { n: number }).n;
    } finally { sqlite.close(); }
  };
  for (let wake = 0; wake < 40 && pending() > 0; wake += 1) await expectOk(await fetch(`${url}/api/wake`, { method: 'POST', headers: ownerHeaders, body: '{}' }), 'wake');
  if (pending() > 0) throw new Error('captured events are still waiting for publication');
}

/** Context receipts in the session reading fixture, the first prompt's selected and the second delivered. */
async function seedSessionAudit(databasePath: string, sessionId: string, sporeId: string): Promise<void> {
  const sqlite = new Database(databasePath);
  try {
    const projectId = idOf('myco');
    const [first, second] = sqlite.query(`SELECT prompt_id, created_at FROM session_prompts WHERE project_id = ? AND session_id = ? AND turn_key = prompt_id
      ORDER BY created_at, prompt_id LIMIT 2`).all(projectId, sessionId) as Array<{ prompt_id: string; created_at: number }>;
    if (first === undefined || second === undefined) throw new Error('the session reading fixture holds fewer than two prompts');
    const db = sqliteRelationalStore(sqlite);
    const admission = sessionWriteAdmission({ projectId, machineId: machineOf(SESSIONS[OUTCOME_SESSION]!.machine).id }, sessionId);
    for (const [kind, at] of [['cortex', first.created_at - 1000], ['cortex:audit-review', first.created_at + 900]] as const) {
      const recorded = await recordSessionInjection(db, { projectId }, sessionId, kind, at, admission);
      if (recorded.outcome !== 'recorded') throw new Error(`session context ${kind}: ${recorded.outcome}`);
    }
    sqlite.query('INSERT INTO prompt_context_answers(project_id,session_id,prompt_id,id,outcome,context_chars,parts,skipped,failures,selection,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(projectId, sessionId, first.prompt_id, 'audit-empty', 'empty', 0, '[]', JSON.stringify(['spores:empty', 'plan-nudge:no_intent']), '[]', JSON.stringify({ ...emptyInjectionCounts(), sporeRawMatches: 12 }), first.created_at);
    const plan = sqlite.query('SELECT plan_key FROM plans WHERE project_id = ? LIMIT 1').get(projectId) as { plan_key: string } | null;
    sqlite.query("INSERT INTO spore_injections(id,project_id,session_id,prompt_id,prompt_hash,spore_ids,plan_ids,ask_protocol,asked_at,delivered_at,delivered_prompt_id,created_at) VALUES ('audit-receipt',?,?,?,?,?,?,'v1',?,?,?,?)")
      .run(projectId, sessionId, first.prompt_id, 'audit', JSON.stringify([sporeId]), JSON.stringify(plan === null ? [] : [plan.plan_key]), first.created_at, second.created_at, second.prompt_id, first.created_at + 1);
  } finally { sqlite.close(); }
}

