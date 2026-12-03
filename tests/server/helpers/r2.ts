import { createHash, createHmac } from 'node:crypto';
import type { CloudflareFetch } from '@myco/server/cloudflare.js';

export const R2_FIXTURE_KEY = { accessKeyId: 'fixtureAccessId', secretAccessKey: 'fixture-secret-read-key' };

export function signedFixtureR2(answer: CloudflareFetch): CloudflareFetch {
  return async (input, init) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const date = headers.get('x-amz-date') ?? '';
    const day = date.slice(0, 8);
    const scope = day + '/auto/s3/aws4_request';
    const emptyHash = createHash('sha256').digest('hex');
    const signed = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalHeaders = `host:${url.host}\nx-amz-content-sha256:${emptyHash}\nx-amz-date:${date}\n`;
    const canonical = [init.method, url.pathname, url.search.slice(1), canonicalHeaders, signed, emptyHash].join('\n');
    const toSign = ['AWS4-HMAC-SHA256', date, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
    let key: string | Buffer = 'AWS4' + R2_FIXTURE_KEY.secretAccessKey;
    for (const piece of scope.split('/')) key = createHmac('sha256', key).update(piece).digest();
    const signature = createHmac('sha256', key).update(toSign).digest('hex');
    const expected = `AWS4-HMAC-SHA256 Credential=${R2_FIXTURE_KEY.accessKeyId}/${scope},SignedHeaders=${signed},Signature=${signature}`;
    if (headers.get('authorization') !== expected || headers.get('host') !== url.host || headers.get('x-amz-content-sha256') !== emptyHash
      || !/^\d{8}T\d{6}Z$/.test(date) || init.redirect !== 'error' || init.method !== 'GET') {
      return new Response('<Error><Code>SignatureDoesNotMatch</Code></Error>', { status: 403 });
    }
    return answer(input, init);
  };
}
