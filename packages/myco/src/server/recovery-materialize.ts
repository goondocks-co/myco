/**
 * Materialize a `myco-recovery/3` staging into a verified `myco-recovery/2` artifact, locally and with no provider
 * call. The SQL and schema are pinned into the artifact's own work directory. Objects are verified as their bytes
 * stream into the artifact. The snapshot's rows must match the staging inventory exactly, and the artifact is bound
 * to the identity of its read-only staging.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { recoveryOmissions, type RecoveryOmission } from '@goondocks/myco-server/recovery';
import path from 'node:path';
import { createRecoveryBundle, fingerprintFile, snapshotObjectFacts, type RecoveryManifest } from './recovery-bundle.js';
import {
  stagingIdentity, stagingManifestSchema, STAGING_MANIFEST_FILE, STAGING_OBJECTS_DIRECTORY, STAGING_SCHEMA_FILE,
  STAGING_SQL_FILE, type RecoveryFingerprint, type RecoveryStagingManifest, type RecoveryStagingObject,
} from './recovery-contract.js';
import { buildSnapshotDatabase } from './recovery-snapshot.js';
import { recoverySchemaObjects } from '@goondocks/myco-server/contract';

/** The canonical path a caller named, with every existing component resolved. */
function canonical(target: string): string {
  const resolved = path.resolve(target);
  let head = resolved;
  const tail: string[] = [];
  for (;;) {
    if (fs.existsSync(head)) return path.join(fs.realpathSync(head), ...tail);
    const parent = path.dirname(head);
    if (parent === head) return resolved;
    tail.unshift(path.basename(head));
    head = parent;
  }
}

/** A regular file inside the staging, with no symlink anywhere in its path. */
function stagedFile(root: string, ...parts: string[]): string {
  const file = path.join(root, ...parts);
  const held = fs.lstatSync(file, { throwIfNoEntry: false });
  if (held === undefined) throw new Error(`recovery staging is missing ${parts.join('/')}`);
  if (!held.isFile()) throw new Error(`recovery staging entry must be a regular file: ${parts.join('/')}`);
  if (fs.realpathSync(file) !== file) throw new Error(`recovery staging path leaves the staging: ${parts.join('/')}`);
  return file;
}

function readStagingManifest(root: string): RecoveryStagingManifest {
  const manifest = stagingManifestSchema.parse(JSON.parse(fs.readFileSync(stagedFile(root, STAGING_MANIFEST_FILE), 'utf8')));
  if (manifest.status !== 'complete') throw new Error('recovery staging is incomplete; only a completed staging materializes');
  return manifest;
}

/** Copies a staged file into the artifact's work directory and holds the copy to its recorded fingerprint. */
async function pinStagedFile(file: string, into: string, expected: RecoveryFingerprint, what: string): Promise<string> {
  fs.rmSync(into, { force: true });
  fs.copyFileSync(file, into, fs.constants.COPYFILE_EXCL);
  const actual = await fingerprintFile(into);
  if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) {
    fs.rmSync(into, { force: true });
    throw new Error(`recovery staging ${what} does not match its recorded fingerprint`);
  }
  return into;
}

/** The destination only sees a complete stream once the staging's size and digest both hold. */
function verifiedStagedObject(file: string, object: RecoveryStagingObject): ReadableStream<Uint8Array> {
  const hash = createHash('sha256');
  let bytes = 0;
  return Bun.file(file).stream().pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      hash.update(chunk);
      controller.enqueue(chunk);
    },
    flush() {
      if (bytes !== object.bytes || hash.digest('hex') !== object.sha256) {
        throw new Error(`recovery staging object ${object.key} does not match its recorded fingerprint`);
      }
    },
  }));
}

/** Holds the staging inventory to the snapshot's own object set: every key, no extras, and matching sizes and digests. */
function assertInventoryCovers(snapshot: string, inventory: Map<string, RecoveryStagingObject>, declared?: RecoveryOmission[]): RecoveryOmission[] {
  const registered = snapshotObjectFacts(snapshot);
  const extra = [...inventory.keys()].filter((key) => !registered.has(key));
  if (extra.length > 0) throw new Error(`recovery staging inventory does not match its snapshot: ${extra.length} unregistered`);
  for (const [key, staged] of inventory) {
    const expected = registered.get(key)!;
    if (expected.bytes !== null && staged.bytes !== expected.bytes) throw new Error(`recovery staging lists ${key} with a different size than its snapshot`);
    if (expected.sha256 !== null && expected.sha256 !== staged.sha256) {
      throw new Error(`recovery staging lists ${key} with a different digest than its snapshot`);
    }
  }
  return recoveryOmissions(registered, new Set(inventory.keys()), declared, true);
}

export interface MaterializeOptions {
  staging: string;
  destination: string;
  report?: (line: string) => void;
}

export async function materializeRecoveryStaging(options: MaterializeOptions): Promise<RecoveryManifest> {
  const given = path.resolve(options.staging);
  if (!fs.lstatSync(given, { throwIfNoEntry: false })?.isDirectory()) throw new Error('recovery staging must be a directory, not a symlink');
  const staging = canonical(given);
  const destination = canonical(options.destination);
  const report = options.report ?? (() => {});
  if (destination === staging || destination.startsWith(staging + path.sep) || staging.startsWith(destination + path.sep)) {
    throw new Error('recovery staging and its destination must not overlap');
  }
  const manifest = readStagingManifest(staging);
  const inventory = new Map<string, RecoveryStagingObject>(manifest.objects.map((object) => [object.key, object]));
  const sqlFile = stagedFile(staging, STAGING_SQL_FILE);
  const schemaFile = stagedFile(staging, STAGING_SCHEMA_FILE);
  report(`Materializing a ${manifest.format} staging of ${manifest.source.locator}`);

  return createRecoveryBundle(destination, {
    source: { ...manifest.source, receipt: stagingIdentity(manifest) },
    snapshot: async (file, workDir) => {
      const sql = await pinStagedFile(sqlFile, path.join(workDir, 'staged-d1.sql'), manifest.database, 'SQL export');
      const schema = recoverySchemaObjects.parse(JSON.parse(fs.readFileSync(
        await pinStagedFile(schemaFile, path.join(workDir, 'staged-schema.json'), manifest.schema, 'schema capture'), 'utf8')));
      report('Reconstructing the snapshot from the staged export');
      await buildSnapshotDatabase(file, sql, schema);
      const uncopiedObjects = assertInventoryCovers(file, inventory, manifest.uncopiedObjects);
      return { configuration: manifest.configuration, credentialsRequired: manifest.credentialsRequired, uncopiedObjects };
    },
    blob: async (object) => {
      const staged = inventory.get(object.key);
      if (staged === undefined) throw new Error(`recovery staging inventory does not list ${object.key}`);
      const file = stagedFile(staging, STAGING_OBJECTS_DIRECTORY, ...object.key.split('/'));
      return verifiedStagedObject(file, staged);
    },
  }, report);
}
