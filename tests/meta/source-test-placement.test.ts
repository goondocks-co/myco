import { expect, it } from 'bun:test';
import { misplacedSourceReads } from '../../scripts/source-test-reads.ts';
import { REPO_ROOT } from '../helpers/import-closure.ts';

it('keeps tests that read source text in tests/meta', () => {
  expect(misplacedSourceReads(REPO_ROOT)).toEqual([]);
});
