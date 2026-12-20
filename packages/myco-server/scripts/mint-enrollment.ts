#!/usr/bin/env bun
/**
 * Break-glass: mint an enrollment authority directly in the store.
 *
 * This is the recovery path of last resort — the one that works when every
 * credential is lost but the operator still controls the infrastructure. It
 * connects to nothing and holds no credential: it renders the SQL for the
 * operator to apply with their own database access, exactly as mint-local.ts
 * does for member tokens.
 *
 * The raw key is written to stderr, and only when asked for. Nothing prints it
 * to stdout, so the rendered SQL can be piped into a database client without
 * the secret travelling with it.
 *
 * Without a Project the invitation grants `admin`. Whoever runs this holds the
 * store directly, so it is the one mint that answers to no membership at all, and
 * the admin a fresh Deployment starts from comes through here. With a Project the
 * key signs one sandbox in to it as the member named, and grants no role: the
 * applied SQL fails by name unless that Project is active and the member is an
 * administrator or a member of it.
 */
import { enrollmentPurpose } from '@goondocks/myco-shared/vocabulary';
import { prepareClaimCompanion } from '../src/db/runs/claim-companions.ts';
import { enrollmentMintWrite, ENROLLMENT_ID_PREFIX, newEnrollmentKey, ENROLLMENT_TTL_MS } from '../src/auth/enrollment.ts';
import { MEMBER_ID } from '../src/constants.ts';
import { isProjectId } from '@goondocks/myco-shared/member-protocol';
import { mintedGuard, sqlCapture } from './sql-capture.ts';

const args = process.argv.slice(2);
const printKey = args.includes('--print-key');
const rest = args.filter((a) => a !== '--print-key');
const ttlMinutes = rest.length > 0 ? Number(rest[0]) : ENROLLMENT_TTL_MS / 60_000;
const [, projectId, sponsorId] = rest;

const sandboxed = projectId !== undefined && sponsorId !== undefined && isProjectId(projectId) && MEMBER_ID.test(sponsorId);
if (!Number.isFinite(ttlMinutes) || ttlMinutes <= 0 || rest.length > 3 || (projectId !== undefined && !sandboxed)) {
  console.error('usage: bun scripts/mint-enrollment.ts [ttl_minutes] [--print-key]');
  console.error('       bun scripts/mint-enrollment.ts <ttl_minutes> <project_id> <sponsor_member_id> [--print-key]');
  console.error('       (a key for a Project signs a sandbox in as the member who sponsors it, and grants no role)');
  process.exit(2);
}

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const { key, hash } = await newEnrollmentKey(projectId);
const id = `${ENROLLMENT_ID_PREFIX}${b64url(crypto.getRandomValues(new Uint8Array(12)))}`;

const now = Date.now();
const { db, statements } = sqlCapture();
const { write, expiresAt } = enrollmentMintWrite(now, ttlMinutes * 60_000, { kind: 'operator' }, hash, id, sandboxed
  ? { purpose: enrollmentPurpose.key.sandbox, projectId, sponsorId } : { purpose: enrollmentPurpose.key.bootstrap, role: 'admin' });
await prepareClaimCompanion(db, write).run();
if (sandboxed) statements.push(...mintedGuard('_mint_refused_project_or_sponsor', 'enrollment_authorities', id));

console.log(`-- enrollment authority ${id}${sandboxed ? ` for a sandbox in project ${projectId}, sponsored by ${sponsorId}` : ''}; expires_at ${expiresAt} (${ttlMinutes} minutes)`);
for (const rendered of statements) console.log(`${rendered};`);

if (printKey) console.error(`MYCO_ENROLLMENT_KEY=${key}`);
else console.error(`-- ${id} minted; rerun with --print-key to print the raw key to stderr`);
