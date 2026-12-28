// A failed test file is run once more when all it reports is a fault of the machinery under it.
import { stripVTControlCharacters } from 'node:util';

const MINIFLARE_PROXY = /miniflare|proxy\.worker|workerd/i;
const DEVALUE = /(?:^|[/\\])devalue(?:[/\\]|\b)|node_modules[/\\]devalue|\bdevalue\b/i;
const INTERNAL_ASSERTION = /AssertionError|internal assertion/i;

/** The signature a retry reports, or null when the text is not only an infrastructure fault. */
export function infrastructureFaultSignature(text: string): string | null {
  const log = stripVTControlCharacters(text);
  const signatures = [];
  if (MINIFLARE_PROXY.test(log) && INTERNAL_ASSERTION.test(log)) signatures.push('miniflare proxy assertion');
  if (DEVALUE.test(log) && INTERNAL_ASSERTION.test(log)) signatures.push('devalue internal assertion');
  if (log.includes('TypeError: Unable to connect')) signatures.push('TypeError: Unable to connect');
  if (log.includes('Network connection lost')) signatures.push('D1 Network connection lost');
  if (signatures.length === 0 || hasUnrelatedFailure(log, signatures.some((name) => name.endsWith('assertion')))) return null;
  return signatures[0];
}

/** A failed expectation, a test out of time, or any reported error that is not itself one of the faults. */
function hasUnrelatedFailure(log: string, assertion: boolean) {
  return /\b(?:Expected|Received):|\bthis test timed out\b/.test(log)
    || (log.match(/^\s*(?:error|\w*Error(?: \[\w+\])?):.*$/gm) ?? []).some((line) =>
      !/Unable to connect|Network connection lost/.test(line) && !(assertion && INTERNAL_ASSERTION.test(line)));
}

/** Bun reported an error outside any test: `N error` with N > 0, or a load error between tests. */
export function logHasUncarriedError(log: string): boolean {
  const text = stripVTControlCharacters(log);
  return /^\s*[1-9]\d*\s+error\b/m.test(text) || text.includes('# Unhandled error between tests');
}
