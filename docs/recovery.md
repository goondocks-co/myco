# Recovery guide

Identify the server and the data you need to recover. Check the coverage of the backup before restoring. For a routine upgrade, follow [Update Myco](updates.md).

## Back up and restore

For a recent mistake or bad update on a hosted Deployment, Cloudflare Time Travel is the everyday database protection: it can put the database back to any minute within the last 30 days on Workers Paid, or 7 days on Free. Before an update changes an existing database's schema, Myco obtains and durably records a restore point; it refuses the schema change if that fails. Deleted stored objects are held for at least 30 days regardless of plan, preserving the bytes an older database names. Objects deleted before the hold was installed remain unavailable. [Cloudflare Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/), [plan limits](https://developers.cloudflare.com/d1/platform/limits/).

Time Travel restores the existing database in place. Myco does not yet coordinate it with writers, runners, Durable Objects or search; read [the database-only restore boundary](architecture/hosted-rewind.md) before using it. Its history belongs to the database and account: it is not a copy you hold elsewhere. Deleting a database loses its earlier Time Travel history, even if Cloudflare later undeletes the database within its separate seven-day window. [Cloudflare database undeletion](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/undelete/).

Use a complete copy you hold for losing the database or account, recovering beyond the available history, or moving to another Deployment. Keep it outside the source Deployment's account and keep its recovery credentials separately. Native Deployments have no Time Travel; their complete copies provide recovery.

Make a complete copy with the backup command for your target:

```bash
myco server backup --to <backup-directory>
myco server backup --target cloudflare --to <backup-directory>
```

The command snapshots the database, copies every stored object the snapshot names, and verifies the copy. It does not copy recovery credentials; keep the credentials it names separately. Repeat the same command to resume an interrupted backup. Until it completes, the source retains objects the snapshot needs, so storage can grow.


For manual hosted backups, a storage read key lets Myco copy objects directly from the Deployment’s bucket. Each Deployment needs its own key: in the Cloudflare account that holds this Deployment, open **R2 → Manage API tokens → Create Account API token**, choose **Object Read only**, and apply it only to this Deployment’s bucket. A key made in another account or for another bucket is refused. Run `myco server storage-key --target cloudflare` and enter the **Access Key ID** and **Secret Access Key** in the hidden prompts. You can also pipe the two values on separate lines in that order. Myco checks read access and keeps the key on this machine. An interactive backup offers to add one before the export. Without a key, the backup continues at about 200 stored objects a minute.

Each hosted backup pauses database requests while it exports the database: the dashboard and tools cannot read or save data, capture waits on members’ machines for later delivery, and larger databases take longer. The pause ends when the database export ends; the later download, local snapshot reconstruction and object copy do not keep the database paused. A backup that stops during the object copy says so; repeating the command then copies only the objects still missing, exports nothing and pauses nothing. This is a whole-database export, not a paged export. Capture already written to a member's spool remains there through retryable failures and is delivered on a later hook or drain after the Deployment answers again. A native backup copies the database and stored objects while the Deployment keeps serving. [Cloudflare export limitation](https://developers.cloudflare.com/d1/best-practices/import-export-data/#known-limitations).

**Settings → Advanced → Backups → Back up every** controls scheduled backups. Each hosted backup pauses database requests while it exports the database: the dashboard and tools cannot read or save data, capture waits on members’ machines for later delivery, and larger databases take longer. A hosted scheduled copy remains in the source account until an operator downloads it and turns it into a verified recovery artifact; it is not an independent copy the operator already holds. The schedule is optional, not a prerequisite for Time Travel. Choose its interval only with the export pause in mind.

To retain stored provider keys on restore, keep the original wrapping key separately from the backup. Native Deployments hold it in `<MYCO_HOME>/server/local/secrets.env`; new hosted Deployments write it to `<MYCO_HOME>/server/cloudflare/secrets.env` with owner-only permissions before sending it to Secrets Store. Never publish this file. Hosted Deployments created before this change have no wrapping key the operator can hold and restore with `--new-credentials`. The backup data itself remains restorable without that key.

Restore into a fresh Myco home and fresh resources. To replace a retired source, set `MYCO_HOME` to a new directory, then run the appropriate command:

```bash
myco server restore --target local --from <backup-directory> --secrets-from <credentials-file> --source-retired --yes
myco server restore --target cloudflare --from <backup-directory> --secrets-from <credentials-file> --account-id <account-id> --source-retired --yes
```

`--source-retired` confirms that the original serving instance has been retired. Replacement retains its identity and memberships; two addresses do not make those copies separate Mycos. If the source will remain serving, use `--fork` instead: it creates a separate Myco, keeps history and revokes copied credentials, invitations and active runs. The owner signs in again and reconnects machines.

With `--new-credentials`, omit `SECRET_WRAP_KEY` from the credentials file: restore installs a fresh key and removes the sealed credentials from its private copy before serving. It lists each credential name and where to enter it again; history is preserved. Supplying both the flag and a wrapping key is refused. Without this flag, the original key must open every stored credential.

After the new bucket exists, an interactive hosted restore offers a storage key for direct uploads. In Cloudflare, open **R2 → Manage API tokens → Create Account API token**, choose **Object Read & Write**, and scope it to the new bucket named by Myco. Enter the Access Key ID and Secret Access Key in the hidden prompts. To run unattended, pass `--storage-key-from <file>` with the two values on separate lines in that order. Before copying, Myco states the object count, the byte total and an estimated copy time with and without a key. Without a key it stops before importing the database; pass `--slow-object-copy` to accept Cloudflare’s rate-limited route, about 60 stored objects a minute. `--yes` alone does not accept it.

If the restore fails or is cancelled, the key stays in `<MYCO_HOME>/server/cloudflare/recovery-storage-key/key.json`. Rerun without `--storage-key-from` to reuse the key without a prompt. To discard the staged key, delete that file. The next run asks again on a terminal; without a key it stops unless `--slow-object-copy` is passed. If Cloudflare refuses the key, pass `--storage-key-from <file>` with a working key or delete the staged file to be asked again.

When the restore succeeds, Myco removes its staged copy. Any file supplied with `--storage-key-from` stays in place with its write key. You can delete the token in Cloudflare and run `myco server storage-key --target cloudflare` to add a read-only key for manual backups.

With `--new-signin`, only the original wrapping key is required when keeping stored credentials; combine `--new-signin --new-credentials` to omit `--secrets-from` entirely. Both paths work with `--fork` as well as replacement. For example: `myco server restore --target cloudflare --from <backup-directory> --new-credentials --new-signin --account-id <account-id> --source-retired --yes`. Then configure GitHub sign-in afterward with `myco server github-app --target local --url <address>` or `myco server github-app --target cloudflare --url <address>`. Hosted create re-runs preserve an existing Secrets Store key. Create and status report whether this machine holds the key file; they cannot verify it against Secrets Store. Keep that file for a restore that retains stored credentials. If it is absent and no independent copy exists, restore asks for stored credentials again with `--new-credentials`. Restore keeps its source and refuses an existing destination. For local recovery, start the restored server with `myco server install --target local`. Verify dashboard sign-in, projects, history, search and new capture before relying on the replacement.

### Remove an export made with an earlier version

Earlier versions could make a small export from the dashboard. Those files stay in the server's storage and every full backup copies them. To remove one, tell the database first; the server then deletes the file. Do not delete the file yourself: while the database still names it, every full backup fails because it is missing.

On a hosted Deployment, use its D1 database name for `DATABASE`. List the exports, then substitute the `id` of the one to remove for `ID` in both places:

```bash
wrangler d1 execute DATABASE --remote --command "SELECT id,key,datetime(created_at/1000,'unixepoch') AS made,pinned FROM backups ORDER BY created_at"
wrangler d1 execute DATABASE --remote --command "INSERT OR IGNORE INTO object_releases(physical,kind,created_at) SELECT key,'backup',unixepoch()*1000 FROM backups WHERE id='ID' AND NOT EXISTS (SELECT 1 FROM recovery_holds WHERE released_at IS NULL); DELETE FROM backups WHERE id='ID' AND EXISTS (SELECT 1 FROM object_releases WHERE physical=backups.key) RETURNING key"
```

On a self-hosted server, stop the service, open `sqlite3 myco.sqlite` in the **Directory** from `myco server status --target local`, run the same statements with `BEGIN IMMEDIATE;` before the removal and `COMMIT;` after it, exit SQLite and start the service.

The removal answers with the key it removed. If it answers with nothing, a full backup is under way: let it finish and run it again. The server deletes the file on its next housekeeping pass; a hosted one keeps it for 30 days first, like every deleted stored file. Full backups made earlier still hold the export.

## Update and recover an update

Run `myco server update --target local` as the user who runs the local service. Setup installs a separate, versioned program for the service. The first hand-run update of an existing service puts that copy in place. The command selects the newest eligible release on the server’s channel even when the service is down. Updating the machine with `myco update` leaves the service on its selected version.

If you run the server in a terminal without an installed service, stop it with Ctrl-C. Run `myco server update --target local` to migrate the volume with this machine’s program, then restart it with `myco server run --target local`.

For Cloudflare, run `myco server update --target cloudflare`. It installs the newest release on the server's channel, whichever version this machine runs. The first run binds this machine as the server's operator, so run it at a terminal; a script can run it once the machine is bound. Each run at a terminal also records where Node and Wrangler are, so updates that start by themselves use the same ones. If you move either, run the command once more. An update needs this machine's login to the server: if that has expired, the request is refused before anything changes. Run `myco login <address>`, then the update command; later releases are picked up by themselves again. Updating this machine alone does not update the Deployment. See [Updating Myco](updates.md) for member and runner updates.

**Before a local storage-format change, make and verify a full backup and keep its recovery credentials.** On a server that has never run `myco server update --target local`, make that backup before updating the machine with `myco update`: until the first run, a restart migrates the volume with the machine’s program. An older binary refuses newer storage. Local storage has no D1 Time Travel; recover into a fresh directory with a compatible backup or apply a forward fix.

A Cloudflare update that advances the schema uploads the candidate Worker, [stops the running jobs](updates.md#what-an-update-does-with-running-jobs), and holds writes while recording a D1 Time Travel bookmark, applying migrations, placing people in projects, and confirming the new Worker. The bookmark and update receipt are stored in `~/.myco/server/cloudflare/record.json`. Use the recovery command printed by the update or by `myco server status --target cloudflare` if it stops. For a Worker version that predates the fence declaration, the updating machine needs access to the hostname and a working GitHub sign-in redirect. Myco checks that sign-in before taking a claim and checks it twice under the claim. A Worker that continues redirecting under the claim cannot hold writes, so an update that advances the schema is refused before anything is changed. An unreadable or mixed answer ends the attempt and releases any claim it took. A code-only update needs no bookmark. Keep a full backup for disaster recovery too.

The first update to a release where members see only their own projects also places people: each person joins the projects their recorded work names, and every earlier machine sign-in and unused code ends. This happens once, takes about a minute while writes wait, and is the same on a local server, where `myco server update --target local` does it before the server answers. If it stops, run the same update again: it goes on from where it stopped, and the server does not answer until everyone is placed. Afterwards each machine signs in once with `myco login`; what it captured meanwhile is kept and sent. An administrator checks the result under **Settings › People and machines › Review who is in which project**. A restore of an older backup places people the same way.

Operate a hosted Deployment from one machine at a time. Overlapping commands can leave a Worker serving an incompatible schema, and the Deployment refuses writes until a matching version serves.

If Wrangler reports a migration error, the update checks the live schema before settling the result. Reaching the target confirms the migration was applied, so the update records completion and continues to the Worker. If an accepted release cannot serve, run `myco server update --target cloudflare` on the bound machine when a fixed release is published. The command can move the same attempt forward under its existing write hold, keeping the original recovery point. If the claim has already been released or has yet to be taken, the command starts a fresh update. With no newer release, it resumes the accepted release. A first update by hand installs this machine’s own Myco instead. If that release cannot finish it, run `myco update` when a fixed release is published, then run the same command: it takes over the attempt in the same way. Unattended recovery always resumes the accepted release.

If you choose to go back and the starting schema is still live, run `myco server rollback --target cloudflare`. At an intermediate schema, rolling back requires a Time Travel restore first. If the live schema is unavailable, check `myco server status --target cloudflare` for recovery advice when D1 answers again.

For a code rollback:

```bash
myco server rollback --target cloudflare
```

Bare rollback selects the version observed serving before the latest admitted update attempt, including a code-only update. If that earlier version could not be proved (including older operator records), it refuses and asks for `--version <id>`. Use `wrangler deployments list` to list the versions. For a code-only update it refuses if the predecessor is still serving or the current version cannot be proved. Repeating create clears the saved rollback target.

Rollback requires a Worker version proved to serve the live schema. To rewind a schema change, first run the printed Cloudflare Time Travel command, which restores D1 in place. Then run rollback from the machine that recorded the update. If Time Travel brought back the update's claim, rollback confirms the recorded predecessor and releases the claim. Durable Objects and the external vector index can still contain newer state:

```bash
myco server rollback --target cloudflare
```

A database restore discards writes after its bookmark and does not restore R2 objects. Hosted object deletion retains released bytes for at least 30 days; this cannot recover objects deleted before the retention policy was installed. The hold is 30 days regardless of the Cloudflare plan. See [hosted stored-data retention and database recovery](architecture/hosted-rewind.md) for what remains inconsistent after a database-only restore. Keep the restore output, including its undo bookmark. A complete recovery artifact is separate and may not exist for a hosted Deployment; verify which artifacts you hold and their coverage before choosing full recovery into fresh resources.

### Recover a self-hosted update

Run `myco server update --target local` as the service owner in its Myco home. If the service is down, run this command even while a runner update is pending. It runs a separate copy and checks the service’s release before retiring an unfinished request. If no newer release is available, it tries the same release again. If the release source is unreachable, it can use an eligible local copy that supports the volume’s schema. If startup still fails, run `myco server update --target local` again when a fixed release is published. Reinstalling keeps the selected version.

For a lost operator, retire the old service and stop its update processes. Keep a verified backup and set aside any journal from another volume. If necessary, run `myco server uninstall --target local` as the old owner and `myco server install --target local` as the new one. Run the update, then `myco login ADDRESS` and repeat the update at a terminal to bind.

Only a foreign maintenance claim requires offline repair.

1. Stop the service and all updates. Keep a verified backup. Work in the **Directory** from `myco server status --target local`.
2. Open `sqlite3 myco.sqlite` in that directory. Check the schema and claim before changing anything. Use a release that supports this schema. For a partially migrated database, restore a compatible backup to a fresh home first.

   ```sql
   SELECT key,value FROM schema_meta WHERE key IN ('version','maintenance_claim');
   ```

3. For an abandoned update claim only, substitute its owner and the checked schema below. Leave a `placement` claim for startup. If the claim is unfamiliar or the expected row is missing, stop and verify the copy.

   ```sql
   DELETE FROM schema_meta WHERE key='maintenance_claim' AND json_extract(value,'$.operation')='update' AND json_extract(value,'$.owner')='OWNER' AND (SELECT value FROM schema_meta WHERE key='version')='SCHEMA' RETURNING key;
   ```

4. Exit SQLite and run `myco server update --target local`.

### Release a hosted maintenance claim by hand

Use this procedure if the machine or receipt that owns the claim or an accepted update is gone, or the update directs you here because the live schema or traffic changed unexpectedly.

1. Establish that no Myco update or Wrangler process from this attempt is still running on the machine that took the claim. Stop other operators from making changes while you recover the Deployment.
2. Run `myco server status --target cloudflare`. Check that a single Worker version serves all traffic and that **Schema (live)** matches **Schema (serving Worker)**. If the Worker schema is unknown, verify the version's schema before proceeding. If traffic is split, first put all traffic on the version compatible with the live schema. If D1 is between releases, first use the update's printed Time Travel command to restore the recovery point, then confirm that the matching predecessor serves all traffic. If that command is gone with the machine or its record, restore by time instead, to a moment before the update took the claim: `wrangler d1 time-travel restore DATABASE --timestamp=TIMESTAMP`. That discards every write made after that moment, and it only reaches back as far as D1's Time Travel retention. Check both schema values again after any change.

   If no machine has the operator record, use `wrangler deployments status --name WORKER --json` and `wrangler versions view VERSION --name WORKER --json` with the recorded Worker name and serving version ID. Read `schema` from the serving version's Myco annotation, or establish it from that version's release artifacts. Read D1's stamp directly with `wrangler d1 execute DATABASE --remote --command "SELECT value FROM schema_meta WHERE key = 'version'"`. Continue once you can establish both schemas and confirm they match.

3. In the recorded Cloudflare account, use the Deployment's D1 database name for `DATABASE`. Substitute the matching live schema number for `SCHEMA`.

   ```bash
   wrangler d1 execute DATABASE --remote --command "DELETE FROM schema_meta WHERE key = 'maintenance_claim' AND (SELECT value FROM schema_meta WHERE key = 'version') = 'SCHEMA' RETURNING key"
   ```

4. End the update that machine had accepted, so another machine can bind, update or roll back. The database records updates from schema 909; skip this step on an earlier schema.

   ```bash
   wrangler d1 execute DATABASE --remote --command "UPDATE server_update_requests SET state = 'settled', result = 'abandoned', reason = 'abandoned', next_step = 'Start again.', reported_at = unixepoch() * 1000 WHERE state = 'accepted' RETURNING id"
   ```

   If the machine comes back, it finds the update ended and changes nothing.

5. Run status again to confirm the claim is clear and the schemas still match. If the `DELETE` returned no row and the claim remains, recheck the live schema and traffic before trying again.
