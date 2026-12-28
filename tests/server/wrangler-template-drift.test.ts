import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'bun:test';
import { WRANGLER_TEMPLATE } from '@myco/server/wrangler-template.js';

it('deploys the Worker with the configuration development runs', () => {
  expect(WRANGLER_TEMPLATE).toBe(readFileSync(join(import.meta.dir, '../../packages/myco-server/wrangler.toml'), 'utf8'));
});
