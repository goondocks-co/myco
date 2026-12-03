import { createHash, createHmac } from 'node:crypto';

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

const ALGORITHM = 'AWS4-HMAC-SHA256';
const TERMINATOR = 'aws4_request';

const sha256 = (input: string): string => createHash('sha256').update(input).digest('hex');
const hmac = (key: string | Buffer, input: string): Buffer => createHmac('sha256', key).update(input).digest();
const EMPTY_PAYLOAD_HASH = sha256('');

export function encodeS3Component(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
}

export function signS3Request(options: {
  credentials: S3Credentials;
  method: string;
  url: URL;
  region: string;
  date: Date;
  headers?: Headers;
  payloadHash?: string;
}): Headers {
  const { credentials, method, url, region, date, payloadHash = EMPTY_PAYLOAD_HASH } = options;
  const timestamp = date.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = timestamp.slice(0, 8);
  const headers = new Headers(options.headers);
  headers.set('host', url.host);
  headers.set('x-amz-content-sha256', payloadHash);
  headers.set('x-amz-date', timestamp);

  const names = [...headers.keys()].sort();
  const signed = names.join(';');
  const canonicalHeaders = names.map(name => `${name}:${headers.get(name)!.replace(/\s+/g, ' ')}\n`).join('');
  const query = [...url.searchParams].map(([key, value]) => [encodeS3Component(key), encodeS3Component(value)] as const)
    .sort(([key, value], [otherKey, otherValue]) => compare(key, otherKey) || compare(value, otherValue))
    .map(([key, value]) => `${key}=${value}`).join('&');
  const uri = url.pathname.split('/').map(segment => encodeS3Component(decodeURIComponent(segment))).join('/');
  const canonical = [method, uri, query, canonicalHeaders, signed, payloadHash].join('\n');
  const scope = [day, region, 's3', TERMINATOR].join('/');
  const toSign = [ALGORITHM, timestamp, scope, sha256(canonical)].join('\n');
  const signingKey = [day, region, 's3', TERMINATOR].reduce(hmac, Buffer.from(`AWS4${credentials.secretAccessKey}`));
  const signature = hmac(signingKey, toSign).toString('hex');
  headers.set('authorization', `${ALGORITHM} Credential=${credentials.accessKeyId}/${scope},SignedHeaders=${signed},Signature=${signature}`);
  return headers;
}

function compare(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}
