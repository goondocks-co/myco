# Break-glass: minting an enrollment authority

The recovery path of last resort. Whoever controls the Deployment's infrastructure can mint an invitation directly in the store, then join normally — so losing every credential is recoverable while you still hold database access.

`scripts/mint-enrollment.ts` connects to nothing and holds no credential: it renders the SQL for you to apply. The raw key goes to stderr and only with `--print-key`, so the rendered statement can be piped to a client without the secret travelling with it.

```bash
cd packages/myco-server
# Render the insert. Prints the digest, never the key.
bun scripts/mint-enrollment.ts 30

# Print the key to stderr as well, once. Nothing stores it; if you lose it, mint another.
bun scripts/mint-enrollment.ts 30 --print-key
```

Such a key admits an administrator. To sign a sandbox in instead, name its Project and the member who sponsors it:

```bash
bun scripts/mint-enrollment.ts 30 <PROJECT_ID> <SPONSOR_MEMBER_ID> --print-key
```

That key grants no role and works only in a sandbox, whose credential reaches that one Project while its sponsor is an administrator or a member of it. Applying the statement fails with `_mint_refused_project_or_sponsor` when the Project is archived or missing, or the sponsor is neither.

Apply it on the hosted target:

```bash
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command "$(bun scripts/mint-enrollment.ts 30 --print-key)"
# The key lands on your terminal from stderr; the command substitution carries only the SQL.
```

Self-hosted, apply the same statement against the SQLite file on the mounted volume.

Then join with the key. It is single-use, expires on the TTL you passed, and records which runtime spent it:

```bash
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "SELECT id, created_at, expires_at, used_at, used_by_runtime, revoked_at FROM enrollment_authorities ORDER BY created_at DESC LIMIT 5"
```

Revoke an unused key you no longer want outstanding:

```sql
UPDATE enrollment_authorities SET revoked_at = <now_ms>, revoked_by = '<your member id>' WHERE id = '<ID>' AND revoked_at IS NULL AND used_at IS NULL;
```

**Every use of this path should be a cause for investigation.** It bypasses the join flow's ordinary attribution: the resulting authority names no minting member. Mint one, use it, and let it expire — do not keep a standing key.

# Break-glass: linking a GitHub account directly

The steady-state paths prove the account through GitHub, never by typing it (#1448, bootstrap then admin, on Cloudflare and self-hosted alike). On a fresh Deployment, while no live admin has a GitHub account linked, the first member runs `myco member link-github` on a machine that has joined: it mints a one-time link, the member opens it, signs in through GitHub, and confirms. Once any admin is linked, that command is refused `link_requires_admin`, and an admin links every later member from the dashboard's **Settings › People and machines → Manage → Connect GitHub**, sending them the one-time link it creates. This path proves nothing. Use it when no linked admin can sign in — the first member of a fresh Deployment before the CLI path exists on their machine, a Deployment whose only linked admin lost their GitHub account, or a member whose account must change (an account is fixed once linked; this is the only way to replace it). Binding an admin here ends bootstrap as the CLI path does: every member credential's self-link is refused from then on. Keep it ended: never clear `github_id`, set `role = 'member'` or set `revoked_at` on the last live linked admin by hand — the dashboard refuses the removal (`last_admin`), and a Deployment with no linked admin reopens bootstrap to any admin member's credential. Link or add another admin first.

`scripts/link-github.ts` renders the UPDATE for you to apply. Find the member id first (`SELECT id, label, github_id FROM members WHERE revoked_at IS NULL`), and the numeric GitHub account id from `https://api.github.com/users/<login>` — never the login, which can be renamed and reclaimed.

```bash
cd packages/myco-server
bun scripts/link-github.ts mem_xxxxxxxx 583231
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command "$(bun scripts/link-github.ts mem_xxxxxxxx 583231)"
```

Self-hosted, apply the same statement against the SQLite file on the mounted volume.

**Every use of this path should be a cause for investigation**: it binds an account nobody proved control of, on the operator's word.

# Break-glass: revoking a member token

Ordinary offboarding is the dashboard (`POST /api/members/{memberId}/revoke`): one transaction ending the member and everything live that is theirs, attributed. This path is for a token whose member must stay.


A leaked member token is revoked by setting `revoked_at` on its row. The pipeline refuses a revoked token on the next request; there is no cache to flush.

Revocation, not a byte ceiling, is what stops a leaked credential: capture is never refused for volume (#1416), so a live credential keeps storing until it is revoked. Its `bytes_written` says how much it stored.

The dashboard's Stop (`revokeCredentialAsMember`) ends the credential's whole lineage — the statement `token:revoke --lineage` prints (next section) — so a successor already minted from the token cannot rotate on. `npm run token:revoke -- <TOKEN_ID> <YOUR_MEMBER_ID>` prints the attributed `UPDATE` of the one row. Find the credential by member and machine, print the statement, apply it with `wrangler d1 execute`, then confirm the command reported one changed row — zero rows means no live credential had that id:

```bash
cd packages/myco-server
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "SELECT id, member_id, machine_id, expires_at, revoked_at, bytes_written FROM member_credentials WHERE member_id = '<MEMBER_ID>'"
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command "$(npm run -s token:revoke -- <TOKEN_ID> <YOUR_MEMBER_ID>)"
```

The attribution query uses the token-leading `idx_events_token_only` and filters its matches to one Project. Omit the `project_id` predicate to see the credential's Deployment-wide footprint. `sessions.created_by_token_id` records the credential that first opened the session.

```bash
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "SELECT session_id, COUNT(*) AS events, MIN(received_at), MAX(received_at) FROM events INDEXED BY idx_events_token_only WHERE project_id = '<PROJECT_ID>' AND token_id = '<TOKEN_ID>' GROUP BY session_id"
```

Blobs carry the same attribution: `blobs.token_id` names the first uploader of each key in the project (a later duplicate upload by another token is answered from the row and never re-attributed), and `events.blob_key` names the blob an event referenced:

```bash
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "SELECT key, size, media_type, received_at FROM blobs WHERE project_id = '<PROJECT_ID>' AND token_id = '<TOKEN_ID>'"
```

Rows and objects written by a revoked token are never deleted by this procedure.

# Break-glass: revoking a token lineage

A member token refreshes itself inside the last quarter of its TTL (`POST /tokens/refresh`), so a leaked token may already have a successor — and its successor another — each a live credential with its own digest. Every token of a chain carries `lineage_root`, the id of the operator-minted token the chain began with; `revokeMemberLineage` sets `revoked_at` on every live row of that lineage in one statement, and `npm run token:revoke -- <TOKEN_ID> <YOUR_MEMBER_ID> --lineage` prints it, attributed, for any id in the chain. Read the chain first, then revoke it whole, then confirm the count of changed rows matches the live rows you read:

```bash
cd packages/myco-server
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "SELECT id, predecessor_id, lineage_root, expires_at, first_used_at, revoked_at, bytes_written FROM member_credentials WHERE lineage_root = (SELECT lineage_root FROM member_credentials WHERE id = '<TOKEN_ID>') ORDER BY expires_at"
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command "$(npm run -s token:revoke -- <TOKEN_ID> <YOUR_MEMBER_ID> --lineage)"
```

`first_used_at` on a successor is the instant it first authenticated — the instant its predecessor was revoked — and `predecessor_id` names which token refreshed it; a successor the owner never used, on a lineage the owner never refreshed, is the thief's. Revoking one token (`token:revoke` without `--lineage`) is right only when its successors are known to be the owner's; it leaves them live. After a lineage revoke the member is re-provisioned: mint a new root with `token:mint`. Attribution is unchanged — every `events` row names the `token_id` that wrote it, so the footprint of each token in the chain is the query above.

# Break-glass: a migration that failed part-way

Two records say what the database is: the ledger `d1_migrations` (which files wrangler considers applied) and `schema_meta.version` (the version the request path demands, [src/db/schema.ts](src/db/schema.ts)). A request whose token row reports a different version than `SCHEMA_VERSION` is answered 503, so a half-applied migration takes the server offline rather than serving a torn schema.

Observed on wrangler 4.123 with `--local`: a file whose *last* statement fails is applied as a unit — the ledger gained no row for it, `schema_meta.version` stayed at the previous version, and none of that file's earlier `CREATE TABLE`/`ALTER TABLE` statements survived. `wrangler d1 migrations apply` exited non-zero with the SQLite error. The recovery below assumes nothing about that atomicity, because it has only been observed locally.

Read both records before touching anything:

```bash
cd packages/myco-server
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "SELECT id, name, applied_at FROM d1_migrations ORDER BY id"
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "SELECT key, value FROM schema_meta"
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "SELECT name FROM sqlite_master WHERE type IN ('table','index') ORDER BY name"
```

The three answers place the database in one of two states:

- **Ledger and version agree, and the tables the version claims are present** — the migration did not land. Fix the SQL and re-run `npm run migrations:apply`.
- **They disagree** (a ledger row for a file whose objects are missing, or a `schema_meta.version` ahead of the tables) — the file landed part-way. Drop the objects that file created, delete its ledger row, then re-apply:

```bash
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "DROP TABLE IF EXISTS <TABLE_THE_FILE_CREATED>"
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "UPDATE schema_meta SET value = '<PREVIOUS_VERSION>' WHERE key = 'version'"
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "DELETE FROM d1_migrations WHERE name = '<FILE>.sql'"
npm run migrations:apply
```

`ALTER TABLE ... ADD COLUMN` has no inverse in SQLite; a re-run over a column that already exists fails with `duplicate column name`. Migrations are emitted from `V*_STATEMENTS` ([src/db/schema.ts](src/db/schema.ts)) and every statement there is written `IF NOT EXISTS` where the syntax allows it, so re-application is safe for everything except `ADD COLUMN` — for those, delete the `ALTER` from the emitted file for the recovery run only, and never edit a file the ledger already records.

**Do NOT drop the objects for step 5.** The rule above is for a file whose `ADD COLUMN` cannot be re-run. Step 5 has none: every statement is `IF NOT EXISTS`, `OR IGNORE` or `OR REPLACE`, and the step opens by dropping its own guard table, so re-application over an already-migrated database is a no-op. The tables it creates — `members`, `member_credentials`, `machine_claims`, `enrollment_authorities` — hold the LIVE credentials of a serving Deployment the moment it is past the backfill. Dropping them destroys every member's ability to capture and every record of who wrote what. For step 5 the recovery is `npm run migrations:apply`, and nothing else.

**Do NOT drop `member_credentials` or `_v48_credential_rows` for step 48.** Step 48 (#1416) rebuilds `member_credentials` to drop its byte-ceiling CHECK: it copies every row into `_v48_credential_rows`, drops the table, creates it again and copies the rows back, and it is written to be re-run from any point. It keeps the holding table when one exists and refreshes it from whatever credential table stands, and it creates an absent credential table again before reading it, so the holding table's rows are never dropped before they are back. `member_credentials` holds every LIVE credential, and `_v48_credential_rows` may hold the only copy of them. Dropping either by hand, or deleting the step's ledger row and editing its file, can lose every member's credential. Recovery for a failed step 48 is re-running `npm run migrations:apply:remote`, which is safe after a failure part-way and a no-op once the ledger records `0048_v48.sql`, and nothing else.

Before applying step 48 to the hosted Deployment, take a D1 Time Travel bookmark, so that there is a point to restore to whatever happens:

```bash
cd packages/myco-server
npx wrangler d1 time-travel info myco-server -c wrangler.deploy.toml   # prints the current bookmark; record it
npm run migrations:apply:remote
# Only if the Deployment must go back to before the step:
# npx wrangler d1 time-travel restore myco-server --bookmark=<BOOKMARK> -c wrangler.deploy.toml
```

After it applies, confirm the step landed whole: `schema_meta.version` is `48`, the credential count matches the count read before, and no `_v48_%` table remains:

```bash
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "SELECT (SELECT value FROM schema_meta WHERE key = 'version') AS version, (SELECT COUNT(*) FROM member_credentials) AS credentials, (SELECT COUNT(*) FROM sqlite_master WHERE name LIKE '\_v48\_%' ESCAPE '\\') AS leftovers"
```

# Break-glass: step 2 refused by a guard

Step 2 opens with two guard tables, ahead of every `ADD COLUMN`, so an aborted run leaves the database at v1 and a repaired one re-applies the step whole. Both fail the same way — `CHECK constraint failed: ok` on the guard's `INSERT` — so read which rows tripped it before repairing.

**A project id out of grammar.** v2 restricts a project id to `A-Za-z0-9._-`, 1–64 characters, and neither `.` nor `..`:

```bash
cd packages/myco-server
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "SELECT project_id FROM projects WHERE NOT (project_id NOT GLOB '*[^A-Za-z0-9._-]*' AND length(project_id) BETWEEN 1 AND 64 AND project_id NOT IN ('.', '..'))"
```

Rename each row to a value in grammar. Every table that names the project carries the id as data, so rename them together in one statement per table, then re-run `npm run migrations:apply`.

**A session with no machine identity.** Identity binding reads `sessions.machine_id`: a session that keeps a NULL refuses every later write to itself, and no member request can repair it. Step 2 backfills the column from the token that opened the session, so the guard trips only where that token carries no machine id either:

```bash
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "SELECT s.project_id, s.session_id, s.created_by_token_id, s.first_received_at FROM sessions s WHERE s.machine_id IS NULL AND (SELECT machine_id FROM member_tokens WHERE id = s.created_by_token_id) IS NULL"
```

Each row is a session whose writer is unknown to the database. Decide per row, then re-run `npm run migrations:apply`:

- **The machine is known from outside the database** (the operator recognises the token, or `events.producer_adapter`/`origin_path` on the session identifies the host) — set it, and the session's later events continue to land:

```bash
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "UPDATE sessions SET machine_id = '<MACHINE_ID>' WHERE project_id = '<PROJECT_ID>' AND session_id = '<SESSION_ID>'"
```

- **The machine is not recoverable** — bind the session to a name no member holds. Its rows are preserved and readable; no member can write to it again, which is what an unattributable session already means:

```bash
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "UPDATE sessions SET machine_id = 'unattributed:' || session_id WHERE project_id = '<PROJECT_ID>' AND machine_id IS NULL AND (SELECT machine_id FROM member_tokens WHERE id = created_by_token_id) IS NULL"
```

Deleting the sessions is not one of the choices: their events are the record the projections re-derive from.

**A credential the backfill cannot place.** The guard covers three columns:
`machine_id`, `lineage_root` and `lineage_started_at`. The latter two are nullable
at the source — v3 added them with `ADD COLUMN`, which cannot carry NOT NULL — and
NOT NULL at the target, so a NULL in either is a row the insert would decline. A
closing guard then aborts if the backfill placed fewer credentials than the source
holds, whatever declined them.

v5 groups credentials into members by
`machine_id` — `mem_<machine_id>` is the member each backfilled credential joins.
A NULL has nothing to derive from, and grouping every such row under one member
would permanently merge distinct people, which is not reconcilable afterwards.
The guard trips before any of v5's writes, so the step lands nothing:

```bash
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "SELECT id, project_id, machine_id, lineage_root, lineage_started_at, expires_at, revoked_at FROM member_tokens WHERE machine_id IS NULL OR lineage_root IS NULL OR lineage_started_at IS NULL"
```

A row with no machine identity is one the pipeline already refuses each write
(`no_machine_identity`), so none of those is a working credential. A row missing
only its lineage columns may well be live — v3's backfill filled them for every
row that existed then, so a NULL means the row was written by something that
bypassed `issueMemberToken`. Decide per row, then re-run `npm run migrations:apply`:

- **Lineage columns are NULL** — a credential is the root of its own lineage
  unless it succeeded another, so set them from the row itself. Do this before
  the machine-identity repair below, which may revoke the row:

```bash
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "UPDATE member_tokens SET lineage_root = COALESCE(lineage_root, id), lineage_started_at = COALESCE(lineage_started_at, expires_at - 604800000) WHERE lineage_root IS NULL OR lineage_started_at IS NULL"
```

- **The machine is known from outside the database** — set it, and the credential
  joins that machine's member:

```bash
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "UPDATE member_tokens SET machine_id = '<MACHINE_ID>' WHERE id = '<TOKEN_ID>'"
```

- **The machine is not recoverable** — revoke the row. v5 writes every backfilled
  credential revoked in any case, so revoking first changes nothing about what
  the migration produces; it only lets the guard pass. The name carries a `:`,
  which the machine-id grammar excludes, so the member the backfill derives from
  it can never collide with a real machine's. Attribution is untouched:
  `events.token_id` still names this id, and the read path resolves it:

```bash
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "UPDATE member_tokens SET machine_id = 'unattributed:' || id, revoked_at = COALESCE(revoked_at, expires_at) WHERE machine_id IS NULL"
```

Deleting the rows is not one of the choices: `events.token_id` references them,
and the owner API's activity read resolves a token id through this table.

# Break-glass: Duplicate backup key

An update stops with `backups_duplicate_key:<key>` (the store words it `bad JSON path: '$[backups_duplicate_key:<key> see BREAK-GLASS.md section Duplicate backup key]'`) when two rows of `backups` name one stored object. Object keys are unique from this step on, and the check runs before the step changes anything: the schema version is unchanged and the update can be rerun whole.

List the rows for the key the message named:

```bash
cd packages/myco-server
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "SELECT id, key, created_at, size_bytes, sha256, pinned, producer FROM backups WHERE key = '<key>' ORDER BY created_at DESC, id DESC"
```

On a self-hosted server, run the same `SELECT` with `sqlite3` against the store's database.

Keep one row: a pinned row if there is one, otherwise the newest. Delete each other row by its `id`:

```bash
npx wrangler d1 execute myco-server --remote -c wrangler.deploy.toml --command \
  "DELETE FROM backups WHERE id = '<id of the row to drop>'"
```

Delete only the row. Both rows name the same object, so the object stays and the row you keep still reads it; do not delete the object from the store. Then rerun the update. If another key is duplicated, the update stops again and names it.

# A note on the retired step-up key

Earlier builds guarded provider settings and credentials with a separate operator-minted key. That mechanism left the product on 2026-08-30 (#1036): a signed-in member changes provider settings and stores credentials directly, and the `step_up_authorities` table sits dormant in existing databases. Nothing here needs minting anymore.
