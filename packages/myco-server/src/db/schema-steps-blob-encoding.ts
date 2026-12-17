import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_BLOB_ENCODING } from './schema-vNEXT-blob-encoding.js';

export const BLOB_ENCODING_STEP: SchemaStep = {
  version: NEXT_BLOB_ENCODING,
  statements: [
    'ALTER TABLE blobs ADD COLUMN utf8 INTEGER',
  ],
  reaches: changing(['blobs'], 'A registration keeps the UTF-8 verdict for its immutable generation.'),
};
