import { createHash, createHmac } from 'node:crypto';
import type { CloudflareFetch } from '@myco/server/cloudflare.js';

export const R2_FIXTURE_KEY = { accessKeyId: 'fixtureAccessId', secretAccessKey: 'fixture-secret-read-key' };

export function signedFixtureR2(answer: CloudflareFetch, credentials = R2_FIXTURE_KEY): CloudflareFetch {
  return async (input, init) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const date = headers.get('x-amz-date') ?? '';
    const day = date.slice(0, 8);
    const scope = day + '/auto/s3/aws4_request';
    if (init.method !== 'GET' && init.method !== 'PUT') return new Response(null, { status: 405 });
    const payloadHash = headers.get('x-amz-content-sha256') ?? '';
    const names = ['host', 'x-amz-content-sha256', 'x-amz-date'];
    if (init.method === 'PUT') names.unshift('content-length', 'content-type');
    const signed = names.join(';');
    const canonicalHeaders = names.map(name => `${name}:${headers.get(name)}\n`).join('');
    const canonical = [init.method, url.pathname, url.search.slice(1), canonicalHeaders, signed, payloadHash].join('\n');
    const toSign = ['AWS4-HMAC-SHA256', date, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
    let key: string | Buffer = 'AWS4' + credentials.secretAccessKey;
    for (const piece of scope.split('/')) key = createHmac('sha256', key).update(piece).digest();
    const signature = createHmac('sha256', key).update(toSign).digest('hex');
    const expected = `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope},SignedHeaders=${signed},Signature=${signature}`;
    if (headers.get('authorization') !== expected || headers.get('host') !== url.host || !/^\d{8}T\d{6}Z$/.test(date)) {
      return new Response('<Error><Code>SignatureDoesNotMatch</Code></Error>', { status: 403 });
    }
    const bytes = init.method === 'PUT' ? Buffer.from(await new Response(init.body).arrayBuffer()) : Buffer.alloc(0);
    if (createHash('sha256').update(bytes).digest('hex') !== payloadHash) {
      return new Response('<Error><Code>BadDigest</Code></Error>', { status: 400 });
    }
    return answer(input, init);
  };
}
