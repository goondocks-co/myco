/**
 * Settings › Agents, used as a person uses it: the owner's three tries, a first visit, a failed test, a change by
 * someone else, and a reader who is no administrator; a runner's pages and Today where work moved to a login billed for
 * use. Those situations are staged, and each is shot at phone and desktop width, light and dark. One walk stages nothing.
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import path from 'node:path';
import { expectAxeClean, expectFits, expectNoRawIds, expectQuiet, MODES, openPage, shoot, type Mode, type ViewportName } from './checks.ts';
import { fixtureNow, SCREENS_ENV, screensEnv } from './env.ts';
import { MACHINE_IDS } from './machine-ids.ts';
import { agentsServer, CURRENT_CAPABILITIES, type AgentsServer, type Situation } from '../helpers/agents-list.ts';

const SHOTS = path.resolve('target/ui-screens/shots/agents');
const VIEWS = ['desktop', 'phone'] as const;

/** Answers for the list from `server`, and one runner that is up to date. */
async function answerWith(context: BrowserContext, server: AgentsServer): Promise<void> {
  await context.route(/\/api\/agents(\/|$|\?)/, async (route) => {
    const request = route.request();
    const { status, json } = server.answer(request.method(), new URL(request.url()).pathname, request.postDataJSON() ?? undefined);
    await route.fulfill({ status, json });
  });
  await context.route(/\/api\/runners(\?|$)/, async (route) => {
    const answer = await (await route.fetch()).json() as { runners: Array<{ id: string; capabilities: string[] | null }>; totals?: { active: number } };
    const ids = server.list().runners.map((runner) => runner.id);
    const runners = answer.runners.filter((runner) => ids.includes(runner.id)).map((runner) => ({ ...runner, capabilities: CURRENT_CAPABILITIES }));
    await route.fulfill({ json: { ...answer, runners, cursor: null, totals: { active: runners.length } } });
  });
  await context.route('**/api/settings', async (route) => {
    const answer = await (await route.fetch()).json() as { leaves: Array<Record<string, unknown>> };
    answer.leaves = answer.leaves.map((leaf) => (leaf.leaf === 'agent.scheduled_tasks_enabled' ? { ...leaf, effective: true } : leaf));
    await route.fulfill({ json: answer });
  });
}

async function openAgents(browser: Parameters<typeof openPage>[0], server: AgentsServer, viewport: ViewportName, mode: Mode, at = '/settings') {
  const opened = await openPage(browser, { path: at, viewport, mode, cookie: screensEnv('ownerCookie'), routes: (context) => answerWith(context, server) });
  await expect(opened.page.getByRole('heading', { name: 'Who does Myco’s work' })).toBeVisible();
  return opened;
}

async function check(page: Page, viewport: ViewportName, mode: Mode, name: string): Promise<void> {
  await expectNoRawIds(page);
  await expectAxeClean(page);
  await shoot(page, name, viewport, mode, SHOTS);
  await expectFits(page, viewport);
}

const row = (page: Page, agent: string) => page.locator(`[data-agent-entry="${agent}"]`);
const dialog = (page: Page) => page.getByRole('dialog');

/** What each situation says, above the list, on its first row and where it runs. */
const SITUATIONS: ReadonlyArray<{ situation: Situation; notice: string | null; first: string; runs: string }> = [
  { situation: 'working', notice: null, first: 'Doing the work', runs: 'Ready. Claude Code takes the next job.' },
  { situation: 'ended', notice: 'Codex took over from Claude Code', first: 'Can’t run', runs: 'Ready. Codex takes the next job.' },
  { situation: 'stopped', notice: 'Myco’s work has stopped', first: 'Can’t run', runs: 'Waiting: no agent can run.' },
  { situation: 'first-visit', notice: null, first: '', runs: 'Ready.' },
];

for (const viewport of VIEWS) {
  for (const mode of MODES) {
    for (const { situation, notice, first, runs } of SITUATIONS) {
      test(`Agents, ${situation} · ${viewport} · ${mode}`, async ({ browser }) => {
        const opened = await openAgents(browser, agentsServer(situation, { now: fixtureNow() }), viewport, mode);
        const { page } = opened;
        try {
          const alert = page.locator('[data-agent-notice]');
          if (notice === null) await expect(alert).toHaveCount(0); else await expect(alert).toContainText(notice);
          if (first === '') await expect(page.getByRole('button', { name: 'Choose an agent' })).toBeVisible();
          else await expect(page.locator('[data-agent-entry]').first()).toContainText(first);
          await expect(page.locator('[data-runner-now]')).toHaveText(runs);
          await page.waitForLoadState('networkidle');
          await check(page, viewport, mode, situation);
          expectQuiet(opened.watch);
        } finally { await opened.context.close(); }
      });
    }

    test(`adding a backup, step by step · ${viewport} · ${mode}`, async ({ browser }) => {
      const server = agentsServer('working', { now: fixtureNow() });
      const opened = await openAgents(browser, server, viewport, mode);
      const { page } = opened;
      try {
        await row(page, 'claude-code').getByRole('button', { name: 'Change Claude Code' }).click();
        await check(page, viewport, mode, 'entry-open');
        await page.getByRole('button', { name: 'Add a backup' }).click();
        await expect(dialog(page).getByRole('radio', { name: /OpenCode/ })).toBeDisabled();
        await dialog(page).getByRole('radio', { name: /Codex/ }).check();
        await check(page, viewport, mode, 'add-1-agent');
        await dialog(page).getByRole('button', { name: 'Next' }).click();
        await dialog(page).getByRole('radio', { name: /OpenAI API key/ }).check();
        await dialog(page).getByLabel('API key', { exact: true }).fill('sample-key');
        await check(page, viewport, mode, 'add-2-login');
        await dialog(page).getByRole('button', { name: 'Test it' }).click();
        await expect(dialog(page)).toHaveAccessibleName('Codex works');
        await expect(dialog(page).locator('[data-billed]')).toContainText('it costs money without asking again');
        await check(page, viewport, mode, 'add-3-tested');
        await dialog(page).getByRole('button', { name: 'Add as a backup' }).click();
        await expect(page.locator('[data-list-note]')).toContainText('Codex is ready to take over');
        await expect(row(page, 'codex')).toContainText('Ready to take over');
        await page.waitForLoadState('networkidle');
        await expectAxeClean(page);
        await shoot(page, 'backup-added', viewport, mode, SHOTS);
        expectQuiet(opened.watch);
      } finally { await opened.context.close(); }
    });

    test(`a ChatGPT sign-in and a login that is refused · ${viewport} · ${mode}`, async ({ browser }) => {
      const server = agentsServer('working', { now: fixtureNow() });
      const opened = await openAgents(browser, server, viewport, mode);
      const { page } = opened;
      try {
        server.next = 'not-taken';
        await page.getByRole('button', { name: 'Add a backup' }).click();
        await dialog(page).getByRole('radio', { name: /Codex/ }).check();
        await dialog(page).getByRole('button', { name: 'Next' }).click();
        await dialog(page).getByRole('radio', { name: /ChatGPT plan/ }).check();
        await dialog(page).getByRole('button', { name: 'Test it' }).click();
        await expect(dialog(page).locator('[data-approve]')).toContainText('SAMPLE-47');
        await check(page, viewport, mode, 'chatgpt-sign-in');
        await dialog(page).getByRole('button', { name: 'Cancel' }).click();
        server.next = 'refused';
        await row(page, 'claude-code').getByRole('button', { name: 'Change Claude Code' }).click();
        await page.getByRole('button', { name: 'Test now' }).click();
        await expect(dialog(page)).toHaveAccessibleName('That login didn’t work');
        await expect(dialog(page)).toContainText('The login was refused. Nothing was changed.');
        await check(page, viewport, mode, 'login-refused');
        expect(server.sent.filter(({ method }) => method === 'PUT')).toEqual([]);
        expectQuiet(opened.watch);
      } finally { await opened.context.close(); }
    });

    test(`every login on Connections · ${viewport} · ${mode}`, async ({ browser }) => {
      const server = agentsServer('ended', { now: fixtureNow() });
      const opened = await openPage(browser, { path: '/settings/connections', viewport, mode, cookie: screensEnv('ownerCookie'), routes: (context) => answerWith(context, server) });
      const { page } = opened;
      try {
        const login = page.locator('[data-connection="login"]').filter({ hasText: 'Team subscription' });
        await expect(login).toContainText('Used by Claude Code. Uses a Claude account.');
        await expect(login).toContainText('Claude Code’s login has ended.');
        await expect(login.getByRole('button', { name: /^Replace/ })).toBeVisible();
        await page.waitForLoadState('networkidle');
        await check(page, viewport, mode, 'connections');
        expectQuiet(opened.watch);
      } finally { await opened.context.close(); }
    });
  }
}

/** Work that moved to a login billed for use, as the list and the server's own item say it. */
const movedToBilled = (): AgentsServer => agentsServer('ended', { now: fixtureNow(), logins: [{}, { kind: 'api-key', name: 'OpenAI API key', pays: 'use' }] });
const TOOK_OVER = { kind: 'agent_took_over', key: '["rn_homelab","first","second","agent_signed_out:claude-code"]', tone: 'warn', affects: 'runners', standing: 'needs_person', step: 'choose_agents', choices: ['leave'], runnerId: 'rn_homelab', runnerName: 'homelab-mini', from: 'claude-code', to: 'codex', fromLogin: 'Team subscription', toLogin: 'OpenAI API key', fromEntry: 'first', toEntry: 'second',
  reason: 'agent_signed_out:claude-code', words: 'Claude Code’s login has ended.', runs: 3, tasks: ['extract-curate', 'turn-cards'], payer: 'own' };

for (const viewport of VIEWS) {
  for (const mode of MODES) {
    for (const { name, at } of [{ name: 'today', at: '/' }, { name: 'health-needs-you', at: '/status/health#needs-you' }]) {
      test(`work that moved to a billed login, on ${name} · ${viewport} · ${mode}`, async ({ browser }) => {
        const opened = await openPage(browser, { path: at, viewport, mode, cookie: screensEnv('ownerCookie'), routes: async (context) => {
          await answerWith(context, movedToBilled());
          await context.route('**/api/signals', (route) => route.fulfill({ json: { unavailable: [], items: [{ ...TOOK_OVER, since: fixtureNow() - 20 * 60_000 }] } }));
        } });
        const { page } = opened;
        try {
          if (name === 'today' && viewport === 'phone') await page.getByRole('button', { name: /things? needs? you/ }).click();
          const item = page.locator('[data-needs-you-item]').filter({ hasText: 'took over' });
          await expect(item).toContainText('Codex took over from Claude Code on homelab-mini at');
          await expect(item).toContainText('Work now uses OpenAI API key, billed for use, instead of Team subscription. This is for learning from sessions and summarizing session turns.');
          await expect(item.getByRole('link', { name: 'Open Agents' })).toHaveAttribute('href', '/settings');
          await page.waitForLoadState('networkidle');
          await check(page, viewport, mode, name);
          expectQuiet(opened.watch);
        } finally { await opened.context.close(); }
      });
    }

    for (const { name, at } of [{ name: 'runner', at: '/work/runners/rn_homelab' }, { name: 'runner-machine', at: `/settings/people/machines/${MACHINE_IDS.homelab}` }]) {
      test(`how the list stands on a runner, on its ${name} page · ${viewport} · ${mode}`, async ({ browser }) => {
        const opened = await openPage(browser, { path: at, viewport, mode, cookie: screensEnv('ownerCookie'), routes: (context) => answerWith(context, movedToBilled()) });
        const { page } = opened;
        try {
          const standings = page.getByRole('list', { name: 'Who does Myco’s work on homelab-mini' }).getByRole('listitem');
          await expect(standings.first()).toContainText('Claude Code’s login has ended.');
          await expect(standings.last()).toContainText('OpenAI API key · uses an API key');
          await expect(page.getByRole('link', { name: 'Change it in Settings › Agents' })).toHaveAttribute('href', '/settings');
          await page.waitForLoadState('networkidle');
          await check(page, viewport, mode, name);
          expectQuiet(opened.watch);
        } finally { await opened.context.close(); }
      });
    }
  }
}

test('with nothing staged, the server’s own list shows and a save it refuses says why in its words', async ({ browser }) => {
  test.skip(process.env[SCREENS_ENV.fixture] !== '1', 'asks for a refused save, on the fixture only');
  const { context, page, watch } = await openPage(browser, { path: '/settings', viewport: 'desktop', mode: 'light', cookie: screensEnv('ownerCookie') });
  try {
    await expect(page.locator('[data-agent-entry]').first()).toHaveAttribute('data-agent-entry', 'claude-code');
    await expect(row(page, 'codex')).toContainText('Sign-in on the machine');
    await row(page, 'claude-code').getByRole('button', { name: 'Change Claude Code' }).click();
    await page.getByRole('combobox', { name: 'Small jobs' }).click();
    await page.getByRole('option', { name: 'Type a model name' }).click();
    await page.getByLabel('Small jobs model name').fill('not a model');
    await page.waitForLoadState('networkidle');
    expectQuiet(watch);
    const refused = page.waitForResponse((response) => response.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const { reason, detail } = await (await refused).json() as { reason: string; detail: string };
    expect(reason).toBe('malformed');
    await expect(page.getByRole('alert')).toHaveText(`${detail} Nothing was changed.`);
    await expect(page.getByLabel('Small jobs model name')).toHaveValue('not a model');
    expect(watch.failedRequests).toEqual([expect.stringMatching(/^PUT .*\/api\/agents: 400$/)]);
    await page.reload();
    await row(page, 'claude-code').getByRole('button', { name: 'Change Claude Code' }).click();
    await expect(page.getByRole('combobox', { name: 'Small jobs' })).toContainText('Myco’s choice');
  } finally { await context.close(); }
});

test('the keyboard alone reorders the list, gives a new login and puts the focus back', async ({ browser }) => {
  const server = agentsServer('ended', { now: fixtureNow() });
  const opened = await openAgents(browser, server, 'desktop', 'light');
  const { page } = opened;
  try {
    const give = page.getByRole('button', { name: 'New login for Claude Code' });
    await give.focus();
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toHaveAccessibleName('Which login should Claude Code use?');
    await page.keyboard.press('Escape');
    await expect(give).toBeFocused();
    await page.getByRole('button', { name: 'Move Codex up' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-agent-entry]').first()).toHaveAttribute('data-agent-entry', 'codex');
    await page.getByRole('button', { name: 'Undo' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-agent-entry]').first()).toHaveAttribute('data-agent-entry', 'claude-code');
    await page.waitForLoadState('networkidle');
    expectQuiet(opened.watch);
  } finally { await opened.context.close(); }
});
