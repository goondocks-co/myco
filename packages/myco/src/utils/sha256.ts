import crypto from 'node:crypto';

/** The SHA-256 of a text's UTF-8 bytes, or of bytes, in hexadecimal. */
export const sha256 = (value: string | Uint8Array): string => crypto.createHash('sha256').update(value).digest('hex');
