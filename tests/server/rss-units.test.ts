import { expect, it } from 'bun:test';
import { readTestPeakRssKiB, readTestProcessRssKiB } from '../../scripts/test-process-tree.ts';

it('reports a live high-water mark within twice the resident KiB', () => {
  const residentKiB = process.platform === 'darwin' ? readTestProcessRssKiB(process.pid) : process.memoryUsage().rss / 1024;
  const peak = readTestPeakRssKiB();
  expect(peak).toBeGreaterThan(residentKiB / 2);
  expect(peak).toBeLessThan(residentKiB * 2);
});
