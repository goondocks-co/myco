import { expect, test } from '@playwright/test';
import { expectAxeClean, expectFits, expectNoRawIds, expectQuiet, openPage, shoot, SHOT_MATRIX } from './checks.ts';
import { screensEnv } from './env.ts';

for (const { viewport, mode } of SHOT_MATRIX) for (const role of ['admin', 'member'] as const) {
  test(`get started ${role} ${viewport} ${mode}`, async ({ browser }) => {
    const { context, page, watch } = await openPage(browser, { path: '/', viewport, mode,
      cookie: screensEnv(role === 'admin' ? 'ownerCookie' : 'memberCookie') });
    try {
      // The real answer, shown part-way: before a runner, its first work or a first session. A fixture whose setup is
      // already complete answers with no steps (and records that), so its checklist is drawn from the server's step ids.
      const ids = role === 'admin' ? ['owner', 'sign-in', 'machine', 'project', 'repository-access', 'capture', 'runner', 'work'] : ['machine', 'project-capture'];
      const open = (id: string) => id === 'runner' || id === 'work' || id === 'project-capture';
      await page.route('**/api/setup', async (route) => {
        const real = await (await route.fetch()).json();
        const steps = (real.complete ? ids.map(id => ({ id, done: true })) : real.steps).map((step: { id: string; done: boolean }) => ({ ...step, done: step.done && !open(step.id) }));
        await route.fulfill({ json: real.complete ? { scope: real.scope, complete: false, steps, viewerIsOwner: role === 'admin',
          repositoriesConnected: role === 'admin' ? 1 : null, legacyWorkers: role === 'admin' ? 0 : null, queuedWithoutRunner: false } : { ...real, steps } });
      });
      await page.reload();
      const card = page.locator('[data-get-started]');
      await expect(card.getByRole('heading', { name: 'Get started' })).toBeVisible();
      await expect(card.locator('[data-state="unchecked"]')).toHaveCount(0);
      await expect(card.locator('[data-setup-item]')).toHaveCount(role === 'admin' ? 8 : 2);
      if (role === 'admin') {
        await expect(card.locator('[data-setup-item="capture"]')).toHaveAttribute('data-state', 'done');
        await expect(card.locator('[data-setup-item="repository-access"]')).toHaveCount(1);
        await expect(card.locator('[data-setup-item="runner"]')).toContainText(`myco setup --runner ${new URL(page.url()).origin}`);
        await expect(card.locator('[data-setup-item="work"]')).toContainText('last 31 days');
      } else {
        await expect(card).toContainText('Myco’s work runs on machines an admin chooses');
        await expect(card.locator('[data-setup-item="runner"]')).toHaveCount(0);
      }
      await card.scrollIntoViewIfNeeded();
      await expectFits(page, viewport); await expectNoRawIds(page); await expectAxeClean(page);
      await shoot(page, `get-started-${role}`, viewport, mode);
      await card.getByRole('button', { name: 'Hide for now' }).click();
      await expect(card).toHaveCount(0);
      await page.reload(); await expect(card).toHaveCount(0);
      await expectQuiet(watch);
    } finally { await context.close(); }
  });
}
