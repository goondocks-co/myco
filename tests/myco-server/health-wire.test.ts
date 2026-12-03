/**
 * Health's wire shapes, as the dashboard declares them, match the server's.
 *
 * `features/admin/health/wire.ts` declares what Health reads of the measures,
 * backups, store checks, housekeeping and automatic recovery; this file holds
 * each to the server's own declaration. The assertions are types: `npm run
 * typecheck:tests` fails when a shape drifts, and the one runtime expectation
 * keeps the file a test Bun collects.
 */
import { describe, expect, it } from 'bun:test';
import type * as Ui from '../../packages/myco-server/ui/src/features/admin/health/wire.ts';
import type { MachineHarnessHealth } from '../../packages/myco-server/ui/src/features/today/wire.ts';
import type { provisionedHarnessHealth } from '../../packages/myco-server/src/core/harness-health.ts';
import type { KpiReport, KpiAnswer } from '../../packages/myco-server/src/db/insights/kpis';
import type { ReadRestoreOutcome } from '../../packages/myco-server/src/core/restore-job.ts';
import type { ListedBackup } from '../../packages/myco-server/src/db/storage/backup-list.ts';
import type { BackupsAnswer, CreateBackupAnswer, RestorePreviewAnswer } from '../../packages/myco-server/src/api/backups.ts';
import type { MaintenanceCheckStatus, MaintenanceOutcome } from '../../packages/myco-server/src/core/store-maintenance.ts';
import type { TickReport } from '../../packages/myco-server/src/core/tick.ts';
import type { RecoverySchedule } from '../../packages/myco-server/src/core/recovery-schedule.ts';
import type { RecoveryProducerStatus } from '../../packages/myco-server/src/core/recovery-producer.ts';
import type { RecoveryUnsupportedAnswer } from '../../packages/myco-server/src/api/recovery.ts';

/** True only when each type is assignable to the other. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** True when what the server sends carries every field the dashboard reads, typed as it reads it. */
type Reads<Server, Dashboard> = [Server] extends [Dashboard] ? true : false;

/** `POST /api/backups/{id}/restore`: the body `handleRestoreBackup` answers. */
type RestoreAnswer = { applied: true } & ReadRestoreOutcome;
/** `GET /api/recovery/exports`: the producer's status with the schedule, or that it could not be read; or that the Deployment runs no producer. */
type RecoveryAnswer = (RecoveryProducerStatus & { supported: true; recoverable: false; schedule: RecoverySchedule | { unreadable: string } }) | RecoveryUnsupportedAnswer;

const SAME: [
  Same<Ui.KpiReport, KpiReport>,
  Same<Ui.KpiAnswer, KpiAnswer>,
  Same<MachineHarnessHealth, Awaited<ReturnType<typeof provisionedHarnessHealth>>[number]>,
] = [true, true, true];

const READS: [
  Reads<ListedBackup, Ui.BackupRow>,
  Reads<BackupsAnswer, Ui.BackupsAnswer>,
  Reads<CreateBackupAnswer, Ui.CreateBackupAnswer>,
  Reads<RestorePreviewAnswer, Ui.RestorePreview>,
  Reads<RestoreAnswer, Ui.RestoreOutcome>,
  Reads<MaintenanceOutcome, Ui.MaintenanceOutcome>,
  Reads<MaintenanceCheckStatus, Ui.CheckStatus>,
  Reads<{ checks: MaintenanceCheckStatus[] }, Ui.MaintenanceAnswer>,
  Reads<TickReport, Ui.TickReport>,
  Reads<RecoverySchedule, Ui.RecoverySchedule>,
  Reads<RecoveryAnswer, Ui.RecoveryStatus>,
  Reads<RecoveryUnsupportedAnswer, Ui.RecoveryUnsupported>,
] = [true, true, true, true, true, true, true, true, true, true, true, true];

describe("Health's wire shapes", () => {
  it('are held to the server declarations by the tests typecheck', () => {
    expect([...SAME, ...READS].every(Boolean)).toBe(true);
  });
});
