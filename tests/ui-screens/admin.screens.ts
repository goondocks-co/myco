/**
 * The admin pages and each machine's page, at every viewport (desktop, tablet, phone) in both modes.
 *
 * Signed in as the owner: every Settings section, a machine's page for each
 * kind of machine, a project's settings and Health. Signed in as a member who
 * is not an admin: Settings › People and machines read-only, their machine's
 * page and its Rename and folder dialogs. Other admin pages say they are for an admin.
 *
 * On the fixture the owner has two machines (one named, one whose runtime gave
 * no name), the member one, which is also a runner; one machine runs Myco's
 * work as two runners, another as one quiet for hours, and one runner is removed;
 * two invitations are open; one project has an access key about to expire; and
 * imported sessions are titled. Each check asserts that content, that the
 * page's key parts start on screen, that nothing scrolls sideways, that no raw
 * id reaches the page's text, that axe-core finds nothing serious or critical,
 * and that the page made no failed request.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import type { SecretsAnswer, SettingsAnswer } from '../../packages/myco-server/ui/src/features/admin/settings/wire.ts';
import type { DecisionState, SavedDecisions } from '../../packages/myco-shared/src/decision-contract.ts';
import { DECISION_PROVIDER_WORDS } from '../../packages/myco-shared/src/decision-words.ts';
import { SECRET_SLOTS } from '../../packages/myco-shared/src/secret-slots.ts';
import { QUICK_JOBS_PROVIDERS } from '../../packages/myco-shared/src/settings-contract.ts';
import { INVITE_CONTROLS } from '../../packages/myco-shared/src/member-protocol.ts';
import {
  expectAxeClean, expectFits, expectNoRawIds, expectQuiet, openPage, shoot, SHOT_MATRIX, type ViewportName,
} from './checks.ts';
import { SCREENS_ENV, screensEnv } from './env.ts';
import { MACHINE_IDS } from './machine-ids.ts';
import { SERVER_UPDATING } from '../../packages/myco-shared/src/live-marks.ts';
import { serverUpdate, updateRequest } from '../helpers/server-update.ts';

const machinePage = (id: string): string => `/settings/people/machines/${id}`;

const onFixture = (): boolean => process.env[SCREENS_ENV.fixture] === '1';

function fixtureProject(): { projectId: string; name: string } {
  const projects = JSON.parse(screensEnv('projects')) as Array<{ projectId: string; name: string }>;
  return projects[0]!;
}

/** Every link or tab of a strip sits on one line: the same top, within a pixel. */
async function expectOneLine(page: Page, selector: string): Promise<void> {
  const tops = await page.locator(selector).evaluateAll((items) => items.map((item) => Math.round(item.getBoundingClientRect().top)));
  expect(tops.length).toBeGreaterThan(1);
  expect(new Set(tops).size, `${selector} on one line`).toBe(1);
}

async function expectMemberPeople(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeInViewport();
  const tabs = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(tabs.getByRole('link')).toHaveText(['People and machines']);
  const directory = page.locator('section#sign-in');
  await expect(directory.getByRole('list', { name: 'Members' })).toBeVisible();
  await expect(directory).not.toContainText(/· (Owner|Admin|Member)/);
  await expect(page.getByTestId('admin-only')).toHaveCount(0);
  await expect(page.getByRole('button', { name: INVITE_CONTROLS.invite })).toHaveCount(0);
  await expect(page.getByRole('button', { name: INVITE_CONTROLS.button })).toHaveCount(0);
  await expect(directory.getByRole('button', { name: 'Manage' })).toHaveCount(0);
  for (const section of ['invitations', 'agents', 'credentials']) await expect(page.locator(`section#${section}`)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Your machines' })).toBeVisible();
  await expect(page.locator('section#your-projects').getByRole('button', { name: /^Leave / }).first()).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Admin' })).toHaveCount(0);
  if (onFixture()) {
    await expect(page.getByRole('group', { name: 'Machines' }).getByText('Lin’s build box', { exact: true })).toBeVisible();
    await expect(page.getByText('Ada’s studio Mac', { exact: true })).toHaveCount(0);
  }
}

/** A machine with two runner registrations: one card for each, each with its own controls, and the verdict from the online one. */
async function expectTwoRunners(page: Page): Promise<void> {
  await expectMachine(page, 'homelab-mini and homelab-mini-2', 'Online', [WORK, CAPTURE, CURRENT]);
  for (const id of ['rn_homelab', 'rn_homelab2']) await expect(page.locator(`[data-runner-card="${id}"]`)).toBeVisible();
  await expect(page.locator('[data-runner-card="rn_homelab2"]').getByRole('button', { name: 'Remove homelab-mini-2…' })).toBeVisible();
  await expect(page.locator('[data-runner-card="rn_homelab2"]').getByRole('link', { name: 'homelab-mini-2’s check-ins' })).toHaveAttribute('href', '/work/runners/rn_homelab2');
}

/** A machine's page leads with its verdict and its name, and answers each question in order. */
async function expectMachine(page: Page, name: string, verdict: string | RegExp, sections: readonly string[]): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name })).toBeInViewport();
  await expect(page.locator('[data-machine-verdict]')).toBeInViewport();
  await expect(page.locator('[data-machine-verdict] p').first()).toHaveText(verdict);
  await expect(page.locator('main section h2')).toHaveText([...sections]);
  await expect(page.locator('body')).not.toContainText(/ada_|lin_|homelab_|closet_|retired_/);
}

async function expectSettings(page: Page, viewport: ViewportName): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeInViewport();
  const tabs = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(tabs).toBeInViewport();
  await expect(tabs.getByRole('link', { name: 'Agents' })).toHaveAttribute('aria-current', 'page');
  // The sections never wrap: below desktop width the strip scrolls in its own box, and fades at the edge where more wait.
  await expectOneLine(page, 'nav[aria-label="Settings sections"] a');
  await expect(page.locator('[data-more-tabs]')).toHaveCount(viewport === 'desktop' ? 0 : 1);
  await expect(page.getByRole('switch', { name: 'Work without being asked' })).toBeVisible();
  await expect(page.getByLabel('Daily budget in dollars')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Where it runs' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add a runner' })).toBeVisible();
  const response = await page.evaluate(async () => {
    const answer = await fetch('/api/settings');
    return { ok: answer.ok, body: await answer.json() };
  });
  expect(response.ok).toBe(true);
  const settings = response.body as SettingsAnswer;
  for (const row of settings.leaves.filter((row: { retired: boolean }) => row.retired)) {
    const control = page.locator(`[data-setting="${row.leaf}"]`);
    if (row.source === 'derived') {
      await expect(control).toBeVisible();
      await expect(control.locator('input, textarea, button')).toHaveCount(0);
    } else await expect(control).toHaveCount(0);
  }
}

/** Opens one fold under Advanced by its anchor. */
async function openFold(page: Page, id: string): Promise<void> {
  await page.locator(`[data-fold="${id}"] button[aria-expanded="false"]`).first().click();
}

async function expectModels(page: Page): Promise<void> {
  const tabs = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(tabs.getByRole('link', { name: 'Titles and search', exact: true })).toHaveAttribute('aria-current', 'page');
  for (const heading of ['Quick jobs', 'Search']) await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: /^Answered by(?::|$)/ })).toBeVisible();
  await expect(page.getByLabel('Provider', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: /^Embedding\ provider(?::|$)/ })).toBeVisible();
  if (!onFixture()) return;
  // The switch to nomic-embed-text under way: its progress, what search uses meanwhile, and the admin's way out.
  const rebuild = page.locator('[data-embedding-switch="building"]');
  await expect(rebuild).toContainText('Rebuilding search with nomic-embed-text (768 dimensions)');
  await expect(rebuild).toContainText('Search keeps using bge-m3 until every source is done');
  await expect(rebuild.getByRole('button', { name: 'Cancel the switch' })).toBeVisible();
}

/** Connections: every login and key, GitHub as a short row leading to Repositories, and the way to add another. */
async function expectPlugins(page: Page): Promise<void> {
  await expectSection(page, 'Plugins', 'Plugins');
  if (!onFixture()) return;
  await page.locator('[data-plugin="hypha"]').getByRole('button', { expanded: false }).click();
  await expect(page.locator('[data-plugin="hypha"] pre')).toBeVisible();
  await page.getByRole('button', { name: 'Add a plugin' }).click();
  await page.getByLabel('Manifest', { exact: true }).fill(JSON.stringify({ format: 1, id: 'desk', name: 'Desk', recognise: {} }));
  await expect(page.locator('[data-plugin-faults] li')).toHaveCount(1);
}

async function expectConnections(page: Page): Promise<void> {
  await expectSection(page, 'Connections', 'Every login and key');
  if (onFixture()) await expect(page.locator('[data-connection="login"]')).toContainText([/Used by Claude Code\./, /Used by Codex\./]);
  const github = page.locator('[data-connection="github"]');
  await expect(github).toBeVisible();
  await expect(github.getByRole('link', { name: 'Repositories' })).toBeVisible();
  await expect(page.locator('[data-step]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add a connection' })).toBeVisible();
}

/** People and machines: who can sign in, open invitations, and every machine leading to its page. */
async function expectPeopleSection(page: Page): Promise<void> {
  await expectSection(page, 'People and machines', 'Who can sign in?');
  for (const name of ['Open invitations', 'Machines', 'What this server’s machines share']) await expect(page.getByRole('heading', { level: 2, name, exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: INVITE_CONTROLS.invite })).toBeVisible();
  await expect(page.getByRole('button', { name: INVITE_CONTROLS.button })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Advanced › Owner actions' })).toBeVisible();
  if (!onFixture()) return;
  const machines = page.getByRole('group', { name: 'Machines' });
  for (const name of ['Ada’s studio Mac', 'Lin’s build box', 'A machine with no name', 'homelab-mini and homelab-mini-2', 'closet-pc']) await expect(machines.getByText(name, { exact: true })).toBeVisible();
  await expect(machines.locator(`#machine-${MACHINE_IDS.buildbox}`)).toContainText('runs Myco’s work as lin-buildbox');
  await expect(machines.locator(`#machine-${MACHINE_IDS.buildbox} a`)).toHaveAttribute('href', machinePage(MACHINE_IDS.buildbox));
  await expect(page.locator('section#invitations li')).toHaveCount(2);
  await page.locator('section#sign-in li', { hasText: 'Lin' }).getByRole('button', { name: 'Manage' }).click();
  await expect(page.getByRole('menuitem', { name: 'Make admin' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Remove' })).toBeVisible();
  await page.keyboard.press('Escape');
}

/** Repositories: the GitHub App with its setup checklist open while a step remains, then every project's repository. */
async function expectStorage(page: Page): Promise<void> {
  await expectSection(page, 'Storage', 'How full is the database?');
  const now = page.locator('section#storage-now');
  await expect(now).toContainText(/Size now[\d.]+ (KB|MB)/);
  // The fixture's own disk limits it: no plan to choose, and no daily row limit.
  await expect(page.getByRole('heading', { name: 'Which plan is this server on?' })).toHaveCount(0);
  await expect(page.locator('section#daily-rows')).toHaveCount(0);
  await expect(page.locator('section#storage-space [data-storage-space]')).toBeVisible();
}

async function expectRepositories(page: Page): Promise<void> {
  await expectSection(page, 'Repositories', 'What can Myco read?');
  await expect(page.getByRole('heading', { name: 'Projects and their repositories' })).toBeVisible();
  await expect(page.locator('[data-project-repository]').first()).toBeVisible();
  await expect(page.locator('[data-setup-headline]')).toHaveText('Repository access is not set up yet: 3 of 3 steps remain. Next: This server holds sign-in for the App but not its private key.');
  await expect(page.locator('[data-step="installed"]')).toContainText('Possible once this server holds the App’s key.');
  await expect(page.locator('[data-step="app"] code')).toHaveText(['myco server uninstall --target local', /^myco server github-app --target local --url http:\/\/127\.0\.0\.1:\d+ --private-key-file <downloaded\.pem>$/, 'myco server install --target local']);
}

/** A section of Settings past the first: its tab is the current one, and its first group is on the page. */
async function expectSection(page: Page, tab: string, group: string): Promise<void> {
  const tabs = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(tabs.getByRole('link', { name: tab })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: group }).first()).toBeVisible();
}

/** Advanced: seven folds, each opened where a link points into it; New repositories and past sessions and How often and how much opened. */
async function expectAdvanced(page: Page): Promise<void> {
  // An older Capture and retention address lands on its group under Advanced, opened.
  await expect(page).toHaveURL(/\/settings\/advanced#import$/);
  // Opened directly, the last tab is scrolled into the strip's view, even on a phone.
  const strip = page.getByRole('navigation', { name: 'Settings sections' });
  const [box, tab] = await Promise.all([strip.boundingBox(), strip.getByRole('link', { name: 'Advanced' }).boundingBox()]);
  expect(tab!.x, 'the open tab starts inside the strip').toBeGreaterThanOrEqual(box!.x - 1);
  expect(tab!.x + tab!.width, 'the open tab ends inside the strip').toBeLessThanOrEqual(box!.x + box!.width + 1);
  await expectSection(page, 'Advanced', 'Advanced');
  await expect(page.locator('[data-fold]')).toHaveCount(7);
  await expect(page.getByRole('heading', { name: 'Importing past sessions' })).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Create a project for it' })).toBeVisible();
  // A stored switch keeps its name readable beside it and its reset inside the card, at every width.
  const creation = page.locator('[data-setting="capture.auto_create_projects"]');
  const named = await creation.getByText('Create a project for it', { exact: true }).boundingBox();
  const card = await creation.boundingBox();
  expect(named!.width, 'the switch’s name has room').toBeGreaterThan(100);
  if (onFixture()) {
    const clear = await creation.getByRole('button', { name: 'Clear the stored value for Create a project for it' }).boundingBox();
    expect(clear!.x + clear!.width, 'the reset sits inside the row').toBeLessThanOrEqual(card!.x + card!.width);
    expect(clear!.y, 'the reset sits under the name').toBeGreaterThan(named!.y);
  }
  const titling = page.getByRole('switch', { name: 'Title imported sessions' });
  await expect(titling).toBeVisible();
  if (onFixture()) await expect(titling).toBeChecked();
  await openFold(page, 'sessions-given');
  // With nothing stored, a switch the server treats as on reads on.
  if (onFixture()) await expect(page.getByRole('switch', { name: 'Instructions at session start' })).toBeChecked();
  if (onFixture()) {
    await openFold(page, 'pace');
    const overrides = page.locator('[data-setting="agent.tasks"]');
    await expect(overrides).toContainText('cortex-instructions: this task no longer exists');
    await expect(overrides.getByRole('button', { name: 'Clear the stored value for Task overrides' })).toBeVisible();
    await expect(overrides.getByRole('button', { name: 'Remove entries that no longer apply' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Container smoke test' })).toHaveCount(0);
    await expect(overrides.locator('[role="alert"]')).toHaveCount(0);
    const window = page.locator('[data-setting="import.window_days"]');
    await expect(window).toContainText('Myco uses 30 days');
    await expect(window.locator('pre')).toHaveCount(0);
    await expect(window.getByRole('button', { name: 'Stored value', exact: true })).toBeVisible();
    await expect(window.getByRole('button', { name: 'Clear the stored value for Reach back at most' })).toBeVisible();
    await expect(window.locator('[role="alert"]')).toHaveCount(0);
  }
}

async function expectProjectSettings(page: Page, name: string): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: 'Project settings' })).toBeInViewport();
  await expect(page.getByText(name).first()).toBeInViewport();
  for (const id of ['capabilities', 'repository', 'access-keys', 'release-tracking']) await expect(page.locator(`section#${id}`)).toBeVisible();
  await expect(page.locator('section#capabilities').getByRole('switch').first()).toBeVisible();
  if (onFixture()) await expect(page.locator('section#access-keys')).toContainText('CI deploys');
  if (onFixture()) await expect(page.locator('section#people')).toContainText('Ada');
}

async function expectHealth(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: 'Health' })).toBeInViewport();
  for (const id of ['status', 'updates', 'needs-you']) await expect(page.locator(`section#${id}`)).toBeVisible();
  await expect(page.locator('section#status [data-verdict]')).toBeInViewport();
  await expect(page.locator('section#status [data-well-line]')).toHaveCount(5);
  await expect(page.getByTestId('download-diagnostics')).toBeVisible();
  for (const id of ['backups', 'upkeep', 'measures', 'workers']) await expect(page.locator(`section#${id}`)).toHaveCount(0);
  if (!onFixture()) return;
  await expect(page.locator('section#needs-you')).toContainText('CI deploys');
  await expect(page.locator('[data-well-line="sessions"]')).toContainText('Last capture received');
}

async function expectBackups(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Back up this server' })).toBeVisible();
  await expect(page.getByTestId('server-backup')).toContainText('run myco server backup');
  await expect(page.getByRole('button', { name: /^(Create export|Import)/ })).toHaveCount(0);
  await expect(page.locator('[data-health-recovery]')).toBeVisible();
  await expect(page.getByText('Back up every', { exact: true })).toBeVisible();
}

async function expectUpkeep(page: Page): Promise<void> {
  await expect(page.getByRole('button', { name: 'Run housekeeping now' })).toBeVisible();
  await expect(page.getByTestId('maintenance')).toBeVisible();
  await expect(page.locator('section#maintenance')).toBeVisible();
}

/** The review opens on what Myco placed, and each record it could not match is one fold away. */
async function expectPlacement(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: 'Who is in which project' })).toBeInViewport();
  if (!onFixture()) return;
  await expect(page.locator('[data-placement]')).toContainText('Myco placed 2 people in 2 projects');
  await expect(page.getByRole('list', { name: 'Lin: projects' })).toContainText('Atlas web');
  for (const heading of ['Sessions (1)', 'Repository addresses (1)']) await page.getByRole('button', { name: heading }).click();
  await expect(page.getByText('github.com/acme/old-myco')).toBeVisible();
}

const ADMIN_PAGES: ReadonlyArray<{ name: string; path: () => string; rendered: (page: Page, viewport: ViewportName) => Promise<void> }> = [
  { name: 'settings', path: () => '/settings', rendered: (page, viewport) => expectSettings(page, viewport) },
  { name: 'settings-models', path: () => '/settings/models', rendered: (page) => expectModels(page) },
  { name: 'settings-plugins', path: () => '/settings/plugins', rendered: (page) => expectPlugins(page) },
  { name: 'settings-connections', path: () => '/settings/connections', rendered: (page) => expectConnections(page) },
  { name: 'settings-people', path: () => '/settings/people', rendered: (page) => expectPeopleSection(page) },
  { name: 'placement-review', path: () => '/settings/people/projects', rendered: (page) => expectPlacement(page) },
  { name: 'settings-repositories', path: () => '/settings/repositories', rendered: (page) => expectRepositories(page) },
  { name: 'settings-storage', path: () => '/settings/storage', rendered: (page) => expectStorage(page) },
  { name: 'settings-advanced', path: () => '/settings/capture#import', rendered: (page) => expectAdvanced(page) },
  { name: 'project-settings', path: () => `/p/${fixtureProject().projectId}/settings`, rendered: (page) => expectProjectSettings(page, fixtureProject().name) },
  { name: 'health', path: () => '/status/health', rendered: (page) => expectHealth(page) },
  { name: 'settings-backups', path: () => '/status/health#backups', rendered: (page) => expectBackups(page) },
  { name: 'settings-upkeep', path: () => '/status/health#upkeep', rendered: (page) => expectUpkeep(page) },
];
const WORK = 'Does it do Myco’s work?';
const CAPTURE = 'What does it capture?';
const CURRENT = 'How does it stay current?';
const STOP = 'Stop it capturing';
/** A machine's page for each kind of machine the fixture holds, opened by the owner. */
const MACHINE_PAGES: typeof ADMIN_PAGES = onFixture() ? [
  { name: 'machine-two-runners', path: () => machinePage(MACHINE_IDS.homelab), rendered: (page) => expectTwoRunners(page) },
  { name: 'machine-capturing', path: () => machinePage(MACHINE_IDS.studio), rendered: (page) => expectMachine(page, 'Ada’s studio Mac', 'Capturing', [CAPTURE, WORK, CURRENT, STOP]) },
  { name: 'machine-both', path: () => machinePage(MACHINE_IDS.buildbox), rendered: (page) => expectMachine(page, 'Lin’s build box', 'Capturing', [WORK, CAPTURE, CURRENT, STOP]) },
  { name: 'machine-offline', path: () => machinePage(MACHINE_IDS.closet), rendered: (page) => expectMachine(page, 'closet-pc', 'Offline', [WORK, CAPTURE, CURRENT]) },
  { name: 'machine-removed', path: () => machinePage(MACHINE_IDS.retired), rendered: (page) => expectMachine(page, 'old-laptop', 'Removed', [CAPTURE, WORK]) },
] : [];
const OWNER_PAGES = [
  { name: 'measures', path: () => '/measures', rendered: async (page: Page) => { await expect(page.getByRole('heading', { level: 1, name: 'Is Myco helping?' })).toBeVisible(); } },
  ...ADMIN_PAGES, ...MACHINE_PAGES,
] as const;

test.describe('admin pages, as the owner', () => {
  for (const { name, path, rendered } of OWNER_PAGES) for (const { viewport, mode } of SHOT_MATRIX) {
    test(`${name} admin ${viewport} ${mode}`, async ({ browser }) => {
      const { context, page, watch } = await openPage(browser, { path: path(), viewport, mode, cookie: screensEnv('ownerCookie') });
      try {
        await expect(page.locator('main')).toHaveCount(1);
        await rendered(page, viewport);
        await page.waitForLoadState('networkidle');
        await expectFits(page, viewport);
        await expectNoRawIds(page);
        await expectAxeClean(page);
        if (name === 'settings-backups' && onFixture()) {
          // A self-hosted server runs no automatic recovery and says so in its answer, which the page reads as unavailable
          // without any request failing.
          await expect(page.getByTestId('recovery-unavailable')).toBeVisible();
        }
        expectQuiet(watch);
        await shoot(page, `admin-${name}`, viewport, mode);
      } finally {
        await context.close();
      }
    });
  }
});

test.describe('quick jobs answered by a bundled provider, as the owner', () => {
  const anthropic = QUICK_JOBS_PROVIDERS.find((provider) => provider.id === 'anthropic')!;
  /** A self-hosted server's settings with Anthropic chosen to answer quick jobs and its API key stored. */
  const SETTINGS = JSON.parse(readFileSync(new URL('../fixtures/ui-screens/settings-quick-jobs-anthropic.json', import.meta.url), 'utf8')) as SettingsAnswer;
  /** The keys this server stores: an Anthropic API key only. */
  const SECRETS: SecretsAnswer = { secrets: SECRET_SLOTS.map(({ name }) => ({ name, configured: name === anthropic.slot, readable: true,
    maskedValue: name === anthropic.slot ? 'sk-ant-a…7Qx2' : null, kind: name === anthropic.slot ? 'api-key' : null, updatedAt: null, updatedBy: null })) };

  for (const { viewport, mode } of SHOT_MATRIX.filter((shot) => shot.viewport === 'desktop')) {
    test(`quick jobs by Anthropic admin ${viewport} ${mode}`, async ({ browser }) => {
      const { context, page, watch } = await openPage(browser, { path: '/settings/models', viewport, mode, cookie: screensEnv('ownerCookie'), routes: async (stubbed) => {
        await stubbed.route('**/api/settings', (route) => route.fulfill({ json: SETTINGS }));
        await stubbed.route('**/api/secrets', (route) => route.fulfill({ json: SECRETS }));
      } });
      try {
        const section = page.locator('section#single-turn');
        await expect(section.locator('#quick-jobs-answerer')).toContainText(anthropic.label);
        await expect(section.locator('[data-quick-jobs-help]')).toHaveText('Anthropic’s Claude answers. Billed to your Anthropic API key. It needs that key, listed under Connections.');
        await expect(section.locator('#quick-jobs-model')).toContainText(anthropic.models[0]!.id);
        await expect(section.locator('[data-setting-status="quick-jobs-provider-key"]')).toHaveText('Stored · sk-ant-a…7Qx2');
        await expect(section.getByRole('button', { name: 'Replace key' })).toBeVisible();
        await page.waitForLoadState('networkidle');
        await expectFits(page, viewport);
        await expectNoRawIds(page);
        await expectAxeClean(page);
        expectQuiet(watch);
        await shoot(page, 'admin-quick-jobs-anthropic', viewport, mode);
      } finally {
        await context.close();
      }
    });
  }
});

test.describe('decision models with Jev held, as the owner', () => {
  const since = Date.UTC(2026, 0, 2, 9);
  const STATE: DecisionState = {
    answering: 'clef',
    askedAgain: null,
    why: 'Clef on Workers AI answers: Jev by TypeSafe is held because it refused the stored key.',
    providers: [
      { id: 'jev', ...DECISION_PROVIDER_WORDS.jev, model: 'jev-1.16.0', standing: 'held', hold: { reason: 'refused', since, retryAt: since + 3_600_000 } },
      { id: 'clef', ...DECISION_PROVIDER_WORDS.clef, model: 'clef', standing: 'answering', hold: null },
    ],
    thresholds: [{ use: 'same_lesson', provider: 'jev', model: 'jev-1.16.0', itemsPerRequest: 5, requestsAtOnce: 2, threshold: 0.5, inUse: true },
      { use: 'prompt_notes', provider: 'jev', model: 'jev-1.16.0', itemsPerRequest: 10, requestsAtOnce: 1, threshold: 0.7, inUse: true }],
    spend: { since, rows: [{ use: 'search_order', provider: 'clef', model: 'clef', requests: 20, items: 20, inputTokens: 30_000, costUsd: 0.0072, unmeasured: 0 }] },
  };
  const made = { projectId: 'proj_1', at: since, provider: 'jev', model: 'jev-1.16.0', verdict: null, pick: null } as const;
  const item = (id: string, title: string, was: number, likely: number) => ({ kind: 'spore' as const, id, title, was, likely });
  const DECIDED: SavedDecisions = {
    decisions: [
      { ...made, id: '00000000-0000-4000-8000-000000000001', use: 'search_order', acted: true, verdict: 'wrong', pick: 1, about: { spore: null, text: 'why does the outbox drain on a lease' },
        items: [item('a', 'Raise the outbox limit when the lease is lost.', 2, 0.91), item('b', 'Check the outbox lease before retrying.', 0, 0.42), item('c', 'Retry a delivery once.', 1, 0.08)] },
      { ...made, id: '00000000-0000-4000-8000-000000000002', use: 'same_lesson', acted: true, about: { spore: 's', text: 'Check the lease before you retry a delivery.' }, items: [item('b', 'Check the outbox lease before retrying.', 0, 0.77)] },
      { ...made, id: '00000000-0000-4000-8000-000000000003', use: 'prompt_notes', acted: true, about: { spore: null, turn: { session: 'driven', prompt: 'p1' }, text: 'Find out why deliveries stall after a restart' },
        items: [{ ...item('b', 'Check the outbox lease before retrying.', 3, 0.84), attached: true }, { ...item('c', 'Retry a delivery once.', 0, 0.31), attached: false }] },
    ],
    before: null, today: [{ use: 'prompt_notes', made: 9, acted: 3 }, { use: 'search_order', made: 12, acted: 5 }, { use: 'same_lesson', made: 4, acted: 1 }], agreement: [{ provider: 'jev', model: 'jev-1.16.0', right: 18, answered: 23 }],
  };

  for (const { viewport, mode } of SHOT_MATRIX) {
    test(`decision models admin ${viewport} ${mode}`, async ({ browser }) => {
      const { context, page, watch } = await openPage(browser, { path: '/settings/models#decision-models', destination: /\/settings\/decisions#decision-models$/, viewport, mode, cookie: screensEnv('ownerCookie'), routes: async (stubbed) => {
        await stubbed.route('**/api/decision-models', (route) => route.fulfill({ json: STATE }));
        await stubbed.route('**/api/decisions', (route) => route.fulfill({ json: DECIDED }));
        await stubbed.route('**/api/secrets', (route) => route.fulfill({ json: { secrets: [{ name: 'typesafe', configured: true, readable: true, maskedValue: 'ts-k…9Qx2', kind: 'api-key', updatedAt: since, updatedBy: null }] } }));
      } });
      try {
        const decided = page.locator('#decided');
        await expect(decided).toContainText('Search. Moved a result from place 3 to first.');
        for (let row = 0; row < DECIDED.decisions.length; row += 1) await decided.getByRole('button', { name: 'Show why' }).first().click();
        await expect(decided).toContainText('91%');
        await expect(decided).toContainText('Check the outbox lease before retrying. (given)84%');
        const section = page.locator('#decision-models');
        await expect(section.getByRole('button', { name: 'Move first: Clef on Workers AI' })).toBeVisible();
        await expect(section.locator('[data-setting="decision-answering"]')).toContainText(STATE.why);
        await expect(section.locator('[data-setting="decision-jev"]')).toContainText('goes to TypeSafe at api.typesafe.ai');
        await expect(section.locator('[data-setting-status="decision-jev"]')).toContainText('it refused the stored key');
        await expect(section.locator('[data-setting="decision-jev"]')).toContainText('the start of each of the first 20 results');
        await expect(section.locator('[data-setting="decision-thresholds"]')).toContainText('A saved note that is already there: 0.5 with jev-1.16.0, 5 in one request, 2 requests at once');
        await expect(section.locator('[data-setting="decision-thresholds"]')).toContainText('Notes for a prompt: 0.7 with jev-1.16.0, 10 in one request');
        await expect(section.locator('[data-setting="decision-spend"]')).toContainText('$0.0072 for 20 asked');
        await section.getByRole('button', { name: 'Replace TypeSafe key' }).click();
        await expect(page.getByRole('dialog', { name: 'Replace the TypeSafe key' })).toBeVisible();
        await page.getByRole('button', { name: 'Cancel' }).click();
        await page.waitForLoadState('networkidle');
        await section.scrollIntoViewIfNeeded();
        await expectFits(page, viewport);
        await expectNoRawIds(page);
        await expectAxeClean(page);
        expectQuiet(watch);
        await shoot(page, 'admin-decision-models', viewport, mode);
      } finally {
        await context.close();
      }
    });
  }
});

test.describe('inviting someone new to a project, as the owner', () => {
  for (const { viewport, mode } of SHOT_MATRIX) {
    test(`invite to a project ${viewport} ${mode}`, async ({ browser }) => {
      const { projectId, name } = fixtureProject();
      const { context, page, watch } = await openPage(browser, { path: `/p/${projectId}/settings`, viewport, mode, cookie: screensEnv('ownerCookie') });
      try {
        await page.getByRole('button', { name: 'Invite someone new' }).click();
        const dialog = page.getByRole('dialog', { name: 'Invite a teammate' });
        await expect(dialog.getByRole('checkbox', { name, exact: true })).toBeChecked();
        await expect(dialog.getByRole('button', { name: 'Create invitation link' })).toBeInViewport();
        await expectFits(page, viewport);
        await expectAxeClean(page);
        expectQuiet(watch);
        await shoot(page, 'invite-to-project', viewport, mode);
      } finally {
        await context.close();
      }
    });
  }
});

test.describe('People and machines and the admin pages, as a member', () => {
  for (const { viewport, mode } of SHOT_MATRIX) {
    test(`people directory member ${viewport} ${mode}`, async ({ browser }) => {
      const { context, page, watch } = await openPage(browser, { path: '/settings/people', viewport, mode, cookie: screensEnv('memberCookie') });
      try {
        await expectMemberPeople(page);
        await page.waitForLoadState('networkidle');
        await expectFits(page, viewport);
        await expectNoRawIds(page);
        await expectAxeClean(page);
        expectQuiet(watch);
        await shoot(page, 'member-people', viewport, mode);
      } finally {
        await context.close();
      }
    });
  }

  for (const { viewport, mode } of SHOT_MATRIX) {
    test(`own machine member ${viewport} ${mode}`, async ({ browser }) => {
      test.skip(!onFixture(), 'the fixture names the member\'s machine');
      const { context, page, watch } = await openPage(browser, { path: machinePage(MACHINE_IDS.buildbox), viewport, mode, cookie: screensEnv('memberCookie') });
      try {
        await expect(page.locator('main')).toHaveCount(1);
        await expectMachine(page, 'Lin’s build box', 'Capturing', [WORK, CAPTURE, CURRENT, STOP]);
        await expect(page.getByRole('switch', { name: 'lin-buildbox runs Myco’s work' })).toBeDisabled();
        await expect(page.getByRole('button', { name: 'Change folders' })).toBeVisible();
        const folders = page.locator('[data-remoteless]');
        await expect(folders).toContainText('4 folders with no git remote on Lin’s build box');
        await expect(folders.getByRole('button', { name: 'Dismiss all 4' })).toBeVisible();
        await folders.getByRole('button', { name: 'Show them' }).click();
        await expect(folders.getByRole('button', { name: 'Never ask about claude' })).toBeVisible();
        await expect(folders.locator('[data-repository]')).toHaveCount(4);
        await expect(folders.locator('[data-repository]').filter({ hasText: '…/claude/s1' })).toHaveCount(1);
        const notes = folders.locator('[data-repository]').filter({ hasText: 'field-notes' });
        await expect(notes).toContainText('Lin’s build box has kept all it can');
        await expect(notes.getByRole('button', { name: 'Connect field-notes' })).toBeVisible();
        await page.waitForLoadState('networkidle');
        await expectFits(page, viewport);
        await expectNoRawIds(page);
        await expectAxeClean(page);
        expectQuiet(watch);
        await shoot(page, 'member-own-machine', viewport, mode);
      } finally {
        await context.close();
      }
    });
  }

  for (const { viewport, mode } of SHOT_MATRIX) {
    test(`rename a machine member ${viewport} ${mode}`, async ({ browser }) => {
      test.skip(!onFixture(), 'the fixture names the member\'s machine');
      const { context, page, watch } = await openPage(browser, { path: machinePage(MACHINE_IDS.buildbox), viewport, mode, cookie: screensEnv('memberCookie') });
      try {
        await page.getByRole('button', { name: 'More for Lin’s build box' }).click();
        await page.getByRole('menuitem', { name: 'Rename' }).click();
        const dialog = page.getByRole('dialog', { name: 'Rename Lin’s build box' });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByRole('textbox', { name: 'Machine name' })).toHaveValue('Lin’s build box');
        await expect(dialog.getByRole('button', { name: 'Rename' })).toBeDisabled();
        await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeInViewport();
        await expectFits(page, viewport);
        await expectNoRawIds(page);
        await expectAxeClean(page);
        expectQuiet(watch);
        await shoot(page, 'member-rename-machine', viewport, mode);
      } finally {
        await context.close();
      }
    });
  }

  for (const { viewport, mode } of SHOT_MATRIX) {
    test(`machine settings member ${viewport} ${mode}`, async ({ browser }) => {
      test.skip(!onFixture(), 'the fixture names the member\'s machine');
      const { context, page, watch } = await openPage(browser, { path: machinePage(MACHINE_IDS.buildbox), viewport, mode, cookie: screensEnv('memberCookie') });
      try {
        await page.getByRole('button', { name: 'Change folders' }).click();
        const dialog = page.getByRole('dialog', { name: 'Settings for Lin’s build box' });
        await expect(dialog).toBeVisible();
        const captured = dialog.getByRole('region', { name: 'Folders it captures' });
        await expect(captured.getByRole('list', { name: 'Folders it captures' })).toHaveText('~/Repos');
        await expect(captured.getByRole('textbox', { name: 'Folder to capture' })).toBeVisible();
        await expect(dialog.getByRole('region', { name: 'Extra plan folders' })).toBeVisible();
        const unasked = dialog.getByRole('region', { name: 'Folders you chose in Needs you' });
        await expect(unasked).toContainText('experiments');
        await expect(unasked.getByRole('button', { name: 'Ask again about experiments' })).toBeVisible();
        const connections = dialog.getByRole('region', { name: 'Connected repositories' });
        await expect(connections).toContainText('1 repository was connected');
        await expect(connections.getByRole('button', { name: 'Remove entries that no longer apply' })).toBeVisible();
        await expect(connections.locator('pre')).toHaveCount(0);
        await connections.getByRole('button', { name: 'At next session start' }).click();
        await expect(connections.locator('pre')).toContainText(fixtureProject().projectId);
        await expect(connections.locator('pre')).not.toContainText('stale');
        await connections.getByRole('button', { name: 'At next session start' }).click();
        await expect(connections).toContainText('Myco doesn’t report when it applied.');
        await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
        await page.waitForLoadState('networkidle');
        await expectFits(page, viewport);
        await expectNoRawIds(page);
        await expectAxeClean(page);
        expectQuiet(watch);
        await shoot(page, 'member-machine-settings', viewport, mode);
      } finally {
        await context.close();
      }
    });
  }

  for (const { name, path } of ADMIN_PAGES.filter((entry) => entry.name !== 'settings-people')) {
    test(`${name} member says it is for an admin`, async ({ browser }) => {
      const { context, page, watch } = await openPage(browser, { path: path(), viewport: 'desktop', mode: 'dark', cookie: screensEnv('memberCookie') });
      try {
        await expect(page.getByTestId('admin-only')).toBeInViewport();
        await expect(page.getByRole('switch')).toHaveCount(0);
        await expect(page.getByRole('navigation', { name: 'Admin' })).toHaveCount(0);
        await page.waitForLoadState('networkidle');
        await expectNoRawIds(page);
        // A refused admin read would show here as a failed request.
        expectQuiet(watch);
      } finally {
        await context.close();
      }
    });
  }
});

test.describe('server updates', () => {
  test('an update is asked for and taken back on a phone', async ({ browser }) => {
    const now = Date.now();
    let state = serverUpdate(now, { newestRelease: '2.0.0-alpha.45' });
    const { context, page, watch } = await openPage(browser, { path: '/status/health#updates', viewport: 'phone', mode: 'light', cookie: screensEnv('ownerCookie'), routes: async (stubbed) => {
      await stubbed.route(/\/api\/server\/update(\/cancel)?$/, async (route) => {
        if (route.request().method() === 'POST') state = { ...state, lastRequest: updateRequest(now, route.request().url().endsWith('/cancel') ? { state: 'cancelled', cancelledAt: now } : {}) };
        await route.fulfill({ json: route.request().method() === 'POST' ? { id: 'up_1' } : state });
      });
    } });
    try {
      const updates = page.locator('section#updates');
      await updates.getByRole('button', { name: 'Update now' }).click();
      await expect(updates).toContainText('Waiting for');
      await expectFits(page, 'phone');
      await expectAxeClean(page);
      await updates.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel the update' }).click();
      await expect(updates).toContainText('Cancelled');
      await expect(updates.getByRole('button', { name: 'Update now' })).toBeVisible();
      expectQuiet(watch);
    } finally {
      await context.close();
    }
  });

  test('a server that is updating says so once, and the page catches up when it is back', async ({ browser }) => {
    let held = false;
    const { context, page } = await openPage(browser, { path: '/status/health', viewport: 'desktop', mode: 'dark', cookie: screensEnv('ownerCookie'), routes: async (stubbed) => {
      await stubbed.route(/\/api\//, (route) => held ? route.fulfill({ status: 503, headers: { 'retry-after': '1' }, json: { error: 'unavailable', reasonCode: SERVER_UPDATING } }) : route.fallback());
    } });
    try {
      await expect(page.locator('section#updates')).toContainText('This server runs');
      held = true;
      await page.getByRole('link', { name: 'Sessions', exact: true }).click();
      await expect(page.getByText('The server is updating', { exact: true })).toHaveCount(1);
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expectAxeClean(page);
      held = false;
      await expect(page.getByText('The server is updating', { exact: true })).toHaveCount(0);
      await expect(page.getByRole('main')).toContainText('Myco');
    } finally {
      await context.close();
    }
  });
});

test.describe('old admin addresses', () => {
  for (const [from, to] of [
    ['/status', /\/status\/health#status$/],
    ['/status/health?window=7#measures', /\/measures\?window=7$/],
    ['/operations', /\/settings\/advanced#upkeep$/],
    ['/access', /\/settings\/people$/],
    ['/me/machines', /\/settings\/people#machines$/],
    ['/settings/models#workers', /\/settings#agents$/],
    ['/settings/people#runs', /\/work\/history#run-sign-ins$/],
  ] as const) {
    test(`${from} leads to its new page`, async ({ browser }) => {
      const { context, page } = await openPage(browser, { path: from, destination: to, viewport: 'desktop', mode: 'dark', cookie: screensEnv('ownerCookie') });
      try {
        await expect(page).toHaveURL(to);
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      } finally {
        await context.close();
      }
    });
  }
});
