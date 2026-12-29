import { expect, test } from '@playwright/test';
import { watchPage } from './checks.ts';

test('watchPage reports a refused answer and a lost connection, and not a request the page cancels', async ({ page }) => {
  await page.route('http://screens.test/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/error') return route.fulfill({ status: 500 });
    if (pathname === '/lost') return route.abort('connectionreset');
    return pathname === '/slow' ? undefined : route.fulfill({ contentType: 'text/html', body: '' });
  });
  const watch = watchPage(page);
  await page.goto('http://screens.test/');
  const cancelled = page.waitForEvent('requestfailed', (request) => request.url().endsWith('/slow'));
  await page.evaluate(async () => {
    const leaving = new AbortController();
    const slow = fetch('/slow', { signal: leaving.signal }).catch(() => undefined);
    await fetch('/error');
    await fetch('/lost').catch(() => undefined);
    leaving.abort();
    await slow;
  });
  await cancelled;
  expect(watch.failedRequests).toEqual(['GET http://screens.test/error: 500', 'GET http://screens.test/lost: net::ERR_CONNECTION_RESET']);
});
