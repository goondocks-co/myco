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
  if (signatures.length === 0 || hasUnrelatedFailure(log)) return null;
  return signatures[0];
}

function hasUnrelatedFailure(log: string) {
  return /(?:^|\n)[^\n]*\bExpected:/.test(log)
    || /(?:^|\n)[^\n]*\bReceived:/.test(log)
    || /(?:^|\n)error:\s+expect\(/.test(log);
}

/** Bun reported an error outside any test: `N error` with N > 0, or a load error between tests. */
export function logHasUncarriedError(log: string): boolean {
  const text = stripVTControlCharacters(log);
  return /^\s*[1-9]\d*\s+error\b/m.test(text) || text.includes('# Unhandled error between tests');
}
