import { filesUnder } from '../helpers/import-closure.ts';
import { sourceProgram } from '../helpers/source-program.js';
import { memberWrites, memberSqlReferences } from '../myco-server/helpers/source-calls.js';
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

describe('the Deployment keeps a linked admin (#1448)', () => {
  const ROOT = join(import.meta.dir, '../../packages/myco-server/');
  const files = (dir: string) => filesUnder(join(ROOT, dir)).filter(file => file.endsWith('.ts'));

  it('confines membership update columns to their admitted owners', () => {
    const writes: string[] = [];
    for (const file of [...files('src'), ...files('scripts')]) {
      for (const match of readFileSync(file, 'utf8').matchAll(/UPDATE members SET ([^`]*)`/g)) {
        writes.push(`${relative(ROOT, file)}: ${match[1]!.split(/\bWHERE\b/)[0]!.replace(/\s+/g, ' ').trim()}`);
      }
    }
    expect(writes.sort()).toEqual([
      'src/db/identity/link.ts: github_id=?2',
      'src/db/identity/member-naming.ts: label = ?1',
      'src/db/identity/member-naming.ts: label = ?1',
      'src/db/identity/member-revocation.ts: revoked_at=?2,revoked_by=?3,role_revision=role_revision+1',
      'src/db/identity/member-standing.ts: github_id = ?1',
      'src/db/identity/ownership.ts: role=?1,role_revision=role_revision+1,readmitted_at=CASE WHEN revoked_at IS NULL THEN readmitted_at ELSE ?3 END,revoked_at=NULL,revoked_by=NULL',
      'src/db/identity/project-memberships.ts: membership_revision=${lastRevision}',
      'src/db/identity/project-memberships.ts: membership_revision=membership_revision+1',
      'src/db/identity/setup.ts: setup_completed_at = COALESCE(setup_completed_at, ?2)',
      'src/db/schema-steps-readmission.ts: role_revision=role_revision+1',
    ]);
  });

  it('confines membership write operations to their admitted owners', () => {
    const writers: string[] = [];
    const outsideIdentity: string[] = [];
    const roots = ['src', 'scripts', '../myco/src/server'].flatMap(files);
    const graph = sourceProgram(roots);
    for (const file of roots) {
      const source = graph.program.getSourceFile(file)!;
      if (!file.startsWith(join(ROOT, 'src/db/identity') + sep)) {
        outsideIdentity.push(...memberSqlReferences(source, graph).map(reference => `${relative(ROOT, file)}: ${reference}`));
      }
      for (const { sql, name } of memberWrites(source, graph)) {
        const op = /\b(INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+members\b/i.exec(sql)![1]!.toUpperCase();
        const conflict = /\bON\s+CONFLICT[\s\S]*\bDO\s+UPDATE\b/i.test(sql) ? ' ON CONFLICT DO UPDATE' : '';
        writers.push(`${relative(ROOT, file)}: ${name ?? op + conflict}`);
      }
    }
    expect(outsideIdentity.sort(), 'Members-write SQL constants belong to db/identity').toEqual([]);
    expect(writers.sort()).toEqual([
      'src/db/identity/enrollment.ts: enrollment.firstOwnerIdentity',
      'src/db/identity/enrollment.ts: enrollment.memberIdentityInsert',
      'src/db/identity/join.ts: enrollment.joinMember',
      'src/db/identity/link.ts: identity.linkBind',
      'src/db/identity/member-naming.ts: identity.nameFromLogin',
      'src/db/identity/member-naming.ts: identity.renameMember',
      'src/db/identity/member-revocation.ts: memberRevocation.member',
      'src/db/identity/member-standing.ts: memberStanding.bindAccount',
      'src/db/identity/ownership.ts: ownership.roleChange',
      'src/db/identity/project-memberships.ts: membership.advance',
      'src/db/identity/project-memberships.ts: membership.advanceEvery',
      'src/db/identity/setup.ts: identity.setupMemberComplete',
      'src/db/schema-steps-readmission.ts: UPDATE',
      'src/db/schema.ts: INSERT OR IGNORE INTO',
    ]);
  });
});
