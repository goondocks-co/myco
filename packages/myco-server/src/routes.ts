import { PROJECT_ID_SEGMENT } from '@goondocks/myco-shared/member-protocol';
import { TELEMETRY_BODY_BYTES } from './core/telemetry-policy.js';
import { receiveTelemetry } from './core/telemetry-receiver.js';
import { handleSessionInvocations } from './api/telemetry-invocations.js';
import { TELEMETRY_INGEST_POLICY } from './auth/telemetry-policy.js';
import { handleTelemetryKeys, handleIssueTelemetryKey, handleRevokeTelemetryKey, handleForgetTelemetryKey } from './api/telemetry-keys.js';
import { handleSporeCurationUndo, handleUndoCuration } from './api/curation-undo.js';
import { handleCurationAnswer, handleCurationCoverage } from './api/curation.js';
import { MAX_REPOSITORY_REQUEST_BYTES } from '@goondocks/myco-shared/repository';
import { handleSetup } from './api/setup.js';
import { handleLegacyHistory } from './api/legacy-history.js';
import { LEGACY_HISTORY_PATH, PROJECT_BY_REMOTE_PATH } from '@goondocks/myco-shared/member-protocol';
import { handleDeviceStart, handleDevicePoll, handleDevicePreview, handleDeviceApprove, handleDeviceDeny, handleRunnerDeviceStart, handleRunnerDevicePoll, handleRunnerDeviceApprove } from './auth/device.js';
import { handleAgentPayers, handleAgentSignIn, handleAgentWorkCheck, handleRunnerCredentialChoice, handleRenameRunner, handleRecredentialRunner, handleRequestRunnerUpdate, handleControlRunner, handleListRunners, handleRemovedRunners, handleRunnerContact, handleRunnerRotate } from './api/runners.js';
import { handleCredentialRoles, handleOwnershipTransfer, handleMemberOwnershipTransfer, handleMemberRole, handleCredentialMemberRole } from './api/ownership.js';
import { handleCancelRun } from './api/run-cancel.js';
import { handleRunnerRuns } from './api/runner-runs.js';
import { handleFinishedRuns, handleRunHours } from './api/runs-page.js';
import { memberRevocationAction, httpPolicy, invitationAction, runDispatchAction, RUN_CANCEL_POLICY } from './auth/http-authorization.js';
import type { AuthorizationDeclaration } from './auth/authorization.js';
import { handleRawClaimPreview, handleRawClaim, handleMemberRawClaimPreview, handleMemberRawClaim, handleOwnershipPreview, handleOwnership, handleMemberOwnershipPreview, handleMemberOwnership } from './api/raw-claims.js';
import type { RawAction, RawResource } from './core/raw-resources.js';
import { handleProcessedBody } from './api/processed.js';
import { handleReleaseProvenance, handleRequestReleaseCheck, handleSaveReleaseProvenance } from './api/release-provenance.js';
import { handleApproveGitHubAccount, handleConnectByRemote, handleGitHubApp, handleGitHubAppInstallations, handleGitHubAppRepositories, handleRemoteProjects, handleWithdrawGitHubAccount } from './api/github-app.js';
import { handleGitHubAppInstalled } from './api/github-app-installed.js';
import { GITHUB_APP_INSTALLED_PATH } from '@goondocks/myco-shared/github-app-setup';
import { handleConnectRepositoryRemote, handleProjectRepositories, handleRepository, handleRepositoryRemote, handleSaveRepository, handleRemoveRepository } from './api/repositories.js';
import { handleProjectMap } from './api/canopy.js';
import { handleMachineSettings, handleSetMachineSetting } from './api/machine-settings.js';
import { handleMachine, handleMachineActivity, handleMachines, handleRenameMachine, handleStopMachine } from './api/machines.js';
import { handleConnectUncaptured, handleDismissUncaptured, handleListUncaptured, handleRestoreUncaptured } from './api/uncaptured.js';
import type { ServerEnv } from './core/adapters.js';
import type { CredentialContext, RunnerContext, UnboundMemberContext } from './context.js';
import type { AuthContext, DeploymentContext, GrantContext, OwnerContext, RouteContext, RunContext, SessionContext, StreamContext } from './context.js';
import { handleLink, handleMe } from './api/identity.js';
import { handleLinkGithub } from './auth/members.js';
import { clearCookie } from './auth/owner/cookie.js';
import { handleCallback, handleLogin } from './auth/owner/routes.js';
import { handleArchiveProject, handleCreateProject, handleProjects, handleUnarchiveProject, handleRenameProject } from './api/projects.js';
import { handleMemberStatus, handleStatus } from './api/status.js';
import { handleCreateMemberProject, handleMemberProjectByRemote, handleMemberProjectList, handleReportUncaptured, handleUncapturedState, handleResolveMemberProject } from './api/member-projects.js';
import { handleProvisionedHarnessReport } from './api/harness-health.js';
import { handleDiagnostics } from './api/diagnostics.js';
import { decisionStateOperation } from './api/decision-models.js';
import { projectSearchOperation, acrossSearchOperation } from './api/search.js';
import { handleWake } from './api/wake.js';
import { handleStorageCleanup,handleSetStorageCleanup } from './api/storage-cleanup.js';
import { handleMaintenanceStatus, handleRunMaintenance } from './api/maintenance.js';
import { handleSetTitlingBackfill, handleTitlingBackfill } from './api/titling-backfill.js';
import { handleRereadJob, handleRereadTranscripts } from './api/transcript-reread.js';
import {
  handleDeleteSecret, handleProjectCapabilities, handleSecrets, handleSetProjectCapability,
  handleMemberSettings, handleRepairTaskDocument, handleResetSetting, handleChooseQuickJobs, handleSetEmbedding, handlePassedOverSources, handleEmbeddingSwitch, handleStartEmbeddingSwitch, handleEstimateEmbeddingSwitch, handleCancelEmbeddingSwitch, handleResumeEmbeddingSwitch, handleSetSecret, handleSetSetting, handleSetTaskTier, handleSettings,
} from './api/settings.js';
import {
  handleBackupArtifact, handleCreateBackup, handleListBackups,
  handleVerifyBackup, handlePinBackup,
  handleContinueRestore, handleStopRestore, handleRestoreBackup, handleRestorePreview, handleRestoreProgress, handleRestoreUpload,
} from './api/backups.js';
import { handleForgetUnsettledExport, handleRecoveryExportStatus, handleStartRecoveryExport } from './api/recovery.js';
import { MAX_UPLOAD_BODY_BYTES } from './core/backup.js';
import { handleBlobRead } from './api/blobs.js';
import { handleGetSpore, handleListSpores, handleResolveSpore, handleSaveSpore } from './api/spores.js';
import { handleRestoreSpore, handleRetireSpore } from './api/spore-retirement.js';
import { handlePromptContext, handleSessionContext, handleDiscardContext } from './api/recall.js';
import {
  handleProjectReleaseStates, handleProjectSpore, handleProjectSpores,
} from './api/intelligence.js';
import {
  handleAgents, handleClaimRun, handleRegisterAgent, handleWriteReport, handleUpdateRun,
} from './api/runs.js';
import { handleEmbeddingStep } from './api/embedding-task.js';
import {
  handleCredentialActivity, handleCredentials, handleInvitations, handleIssueMemberLink, handleMembers, handleMintInvitation,
  handleRevokeCredential, handleRevokeInvitation, handleRevokeMember,
} from './api/access.js';
import { handleGrants, handleMintGrant, handleRevokeGrant, handleRotateGrant } from './api/grants.js';
import { CHILD_SEGMENTS, handleSessionDeletion, handleEndSession, handleProjectActivity, handleProjectSessions, handleSession, handleSessionChildren, handleSessionCommits, handleSessionArtifacts, handleSessionFamily, handleSessionTurn, handleSessionTurnToolCalls, handleSessionFiles, handleSessionTurns, handleSetPlanStatus, handleTitleSession, handleTombstoneSession, handleTranscript } from './api/sessions.js';
import { handleProjectRun, handleProjectRunCalls, handleProjectRunSteps, handleProjectRuns } from './api/agent-runs.js';
import { handleProjectPlan, handleProjectPlans } from './api/plans.js';
import { handleKpis } from './api/kpis.js';
import { handlePlansAcross, handleSessionsAcross, handleSporesAcross } from './api/lists-all.js';
import { handleTaskDescriptions, handleTaskNames, handleTaskStartPreview } from './api/task-descriptions.js';
import { handlePresence, handleWork, handleWorkNow } from './api/work.js';
import { handleAttention } from './api/attention.js';
import { storageOperation } from './api/storage-report.js';
import { MAX_BLOB_BYTES, MEMBER_ID_SEGMENT } from './constants.js';
import { handleJoin } from './auth/join.js';
import { handleRefresh } from './auth/refresh.js';
import { handleMemberCredentialRevoke } from './api/credential-revoke.js';
import { handleBlob } from './ingest/blobs.js';
import { handleHarnessDispatch } from './api/harness.js';
import { handleEvents } from './ingest/events.js';
import { handleImportPlan } from './api/import.js';
import { handleGrantMcp, handleMcp, handleRunMcp, handleUnboundMcp } from './mcp/http.js';
import { handleWorkerClaim, handleWorkerEnd, handleWorkerLease, handleWorkerModels, handleWorkerRepository, handleWorkerSteps } from './api/worker.js';

/** Public handlers receive the request only; they cannot reach storage or bindings. */
export type PublicHandler = (request: Request) => Promise<Response>;
/** Member handlers on json routes receive the bindings and the consumed request as context; the request stream is spent by the pipeline. */
export type MemberHandler = (env: ServerEnv, ctx: RouteContext) => Promise<Response>;
/** Protocol handlers without a default Project; tool dispatch must resolve one before any project operation. */
type UnboundMemberHandler = (env: ServerEnv, ctx: UnboundMemberContext) => Promise<Response>;

type CredentialHandler = (env: ServerEnv, ctx: CredentialContext) => Promise<Response>;
/** Grant handlers answer a json route reached over an External Agent grant: the grant's Project and the consumed body, nothing of a member. A route declares one to admit grants at all. */
type GrantHandler = (env: ServerEnv, ctx: GrantContext) => Promise<Response>;
/** Run handlers answer a json route reached over a run's credential: the run, its Project and the consumed body. A route declares one to serve the run principal at all; the retained runtime channel declares `legacyRunRoute` and resolves its dispatch principal at the pipeline. */
type RunHandler = (env: ServerEnv, ctx: RunContext) => Promise<Response>;
/** Deployment handlers answer a route scoped to the whole Deployment rather than to one Project: a worker's claim, lease and end. A route declares one to be reached at all, and the pipeline admits the subjects its declaration names: an administrator's legacy worker, and a runner where the declaration names one. */
type DeploymentHandler = (env: ServerEnv, ctx: DeploymentContext) => Promise<Response>;
/** Member handlers on stream routes receive the unread request; the handler alone consumes the body. */
type StreamHandler = (env: ServerEnv, request: Request, ctx: StreamContext) => Promise<Response>;
/** Auth handlers require no credential but do need the owner configuration and outbound fetch. They receive a narrowed context and never an `ServerEnv`, so a credential-free route still cannot reach storage or bindings by type. */
export type AuthHandler = (request: Request, ctx: AuthContext) => Promise<Response>;
/** Owner handlers run only after a valid session of a linked member the route's authority admits; they receive the bindings and the resolved session. */
type OwnerHandler = (env: ServerEnv, ctx: OwnerContext) => Promise<Response>;

/** Session handlers run after a valid session whether or not its account is a member; exactly the routes that serve a signed-in non-member carry them. */
type SessionHandler = (env: ServerEnv, ctx: SessionContext) => Promise<Response>;
/** Live runner credentials reach contact and rotation handlers. The pipeline answers a removed runner before either handler runs. */
type RunnerHandler = (env: ServerEnv, ctx: RunnerContext) => Promise<Response>;
/** Enroll handlers present an enrollment authority rather than a credential, so they reach storage without an authenticated member. They receive the unread request and consume its body themselves, within the bound the pipeline enforces. */
type EnrollHandler = (env: ServerEnv, request: Request, now: number, source: string) => Promise<Response>;

/** The key a member route answers under: `{<shape>: true|false, …}` on every outcome after authentication, refusals and 503s included. */
export type Shape = 'persisted' | 'stored' | 'refreshed' | 'answered';

/** `capture: false` marks a member route that is not a member's capture: it is answered on an archived Project, where a capture route is refused. Absent, the route is capture. `createProject: false` keeps a read from creating a missing Project. No route, capture or not, is refused for the bytes a credential has stored. `scope: 'credential'` marks a route answered on the presented credential alone: no Project is read from the request or resolved, whatever header it carries. Only such a route may declare `admitsLapsed: true`, the credential routes where a credential past its own expiry still authenticates — refresh decides against the lineage ceiling, and self-revocation ends its authority; every other route refuses an expired credential. `mintsAuthority: true` marks a member route whose answer is an authority that can outlive the presented credential — a successor token, a key that links a GitHub account and so opens the dashboard's session routes, where invitations, runtimes and grants are minted; a credential its issuer minted not to rotate is refused on every such route. */
export type Route = { authorization: AuthorizationDeclaration & { transport: 'http' } } & (
  | { method: string; path: string; auth: 'public'; bodyMode: 'none'; handler: PublicHandler }
  | ({ method: string; path: string; auth: 'member'; bodyMode: 'json'; shape: Exclude<Shape, 'stored'>; capture?: boolean; createProject?: false; mintsAuthority?: true; handler: MemberHandler; grant?: GrantHandler; run?: RunHandler; legacyRunRoute?: true }
    & ({ unbound?: never } | { shape: 'answered'; capture: false; unbound: UnboundMemberHandler }))
  | { method: string; path: string; auth: 'member'; bodyMode: 'json'; shape: 'refreshed' | 'persisted'; capture: false; scope: 'credential'; admitsLapsed?: true; mintsAuthority?: true; credential: CredentialHandler; handler?: never; grant?: never; run?: never; legacyRunRoute?: never }
  | { method: string; path: string; auth: 'member'; bodyMode: 'json'; shape: 'persisted'; capture: false; scope: 'deployment'; maxBodyBytes?: number; mintsAuthority?: true; deployment: DeploymentHandler; handler?: never; grant?: never; run?: never; legacyRunRoute?: never }
  | { method: string; path: string; pattern: RegExp; auth: 'member'; bodyMode: 'stream'; shape: 'stored'; capture?: boolean; maxBodyBytes: number; handler: StreamHandler; legacyRunRoute?: true }
  | { method: string; path: string; auth: 'telemetry'; bodyMode: 'json'; maxBodyBytes: number; handler: (env: ServerEnv, request: Request, now: number, source: string, declaration: AuthorizationDeclaration) => Promise<Response> }
  | { method: string; path: string; auth: 'auth'; unconfiguredSignIn?: 'json' | 'browser'; handler: AuthHandler }
  | { method: string; path: string; auth: 'enroll'; subject?: 'enrollment' | 'runner-registration'; handler: EnrollHandler }
  | { method: string; path: string; auth: 'runner'; bodyMode: 'json'; shape: 'persisted'; admitsLapsed?: true; runner: RunnerHandler }
  | { method: string; path: string; pattern?: RegExp; auth: 'session'; authority: 'admin' | 'member'; raw?: { resource: RawResource['kind']; action: RawAction }; maxBodyBytes?: number; handler: OwnerHandler }
  | { method: string; path: string; pattern?: RegExp; auth: 'session'; authority: 'account'; unconfiguredSignIn?: 'json' | 'browser'; handler: SessionHandler });

/**
 * Who a dashboard session route admits, declared on the route and enforced by the pipeline alone:
 * - `admin`: a linked member whose role is admin. Every route that writes Deployment-wide state, or reads
 *   secrets, backups, maintenance or membership, is one.
 * - `member`: any linked member. A route that answers a member's own resources scopes itself to them
 *   inside its handler, as a credential revocation does.
 * - `account`: a signed-in GitHub account whether or not a member is linked to it: the two routes that
 *   link one, and the sign-out, so an account no member is linked to any longer can still clear its cookie.
 * The pipeline admits a route declaring anything but `member` or `account` as `admin`.
 */
export const SESSION_AUTHORITIES = ['admin', 'member', 'account'] as const;

async function health(): Promise<Response> {
  return Response.json({ ok: true });
}

type ProjectPath = `${string}{projectId}${string}`;
type CheckedRoute<R> = R extends { path: ProjectPath } ? R & { authorization: { source: { kind: 'path' } } } : R;

const ROUTE_DECLARATIONS = [
  ...(['/v1/traces', '/v1/logs', '/v1/metrics'] as const).map(path => ({ authorization: TELEMETRY_INGEST_POLICY, method: 'POST', path, auth: 'telemetry' as const, bodyMode: 'json' as const, maxBodyBytes: TELEMETRY_BODY_BYTES, handler: receiveTelemetry })),
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment'), method: 'GET', path: '/api/telemetry/keys', auth: 'session', authority: 'admin', handler: handleTelemetryKeys },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment'), method: 'POST', path: '/api/telemetry/keys', auth: 'session', authority: 'admin', handler: handleIssueTelemetryKey },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment'), method: 'DELETE', path: '/api/telemetry/keys/{keyId}', pattern: /^\/api\/telemetry\/keys\/(?<keyId>[A-Za-z0-9_-]{1,64})$/, auth: 'session', authority: 'admin', handler: handleForgetTelemetryKey },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment'), method: 'POST', path: '/api/telemetry/keys/{keyId}/revoke', pattern: /^\/api\/telemetry\/keys\/(?<keyId>[A-Za-z0-9_-]{1,64})\/revoke$/, auth: 'session', authority: 'admin', handler: handleRevokeTelemetryKey },
  { authorization: httpPolicy({ kind: 'none' }, 'protocol', 'protocol', 'protocol', ['enrollment']), method: 'POST', path: '/auth/device/start', auth: 'enroll', handler: handleDeviceStart },
  { authorization: httpPolicy({ kind: 'none' }, 'protocol', 'protocol', 'protocol', ['enrollment']), method: 'POST', path: '/auth/device/poll', auth: 'enroll', handler: handleDevicePoll },
  { authorization: httpPolicy({ kind: 'self' }, 'directory', 'read', 'deployment'), method: 'POST', path: '/api/device/preview', auth: 'session', authority: 'member', handler: handleDevicePreview },
  { authorization: httpPolicy({ kind: 'self' }, 'enrollment', 'enroll.self', 'self-enrollment'), method: 'POST', path: '/api/device/approve', auth: 'session', authority: 'member', handler: handleDeviceApprove },
  { authorization: httpPolicy({ kind: 'self' }, 'directory', 'read', 'deployment'), method: 'POST', path: '/api/device/deny', auth: 'session', authority: 'member', handler: handleDeviceDeny },
  { authorization: httpPolicy({ kind: 'server' }, 'runner', 'admin', 'deployment'), method: 'POST', path: '/api/device/approve-runner', auth: 'session', authority: 'admin', handler: handleRunnerDeviceApprove },
  { authorization: httpPolicy({ kind: 'none' }, 'protocol', 'protocol', 'protocol', ['runner-registration']), method: 'POST', path: '/auth/runner/start', auth: 'enroll', subject: 'runner-registration', handler: handleRunnerDeviceStart },
  { authorization: httpPolicy({ kind: 'none' }, 'protocol', 'protocol', 'protocol', ['runner-registration']), method: 'POST', path: '/auth/runner/poll', auth: 'enroll', subject: 'runner-registration', handler: handleRunnerDevicePoll },
  { authorization: httpPolicy({ kind: 'self' }, 'runner', 'read', 'runner', ['runner']), method: 'POST', path: '/runners/contact', auth: 'runner', bodyMode: 'json', shape: 'persisted', runner: handleRunnerContact },
  { authorization: httpPolicy({ kind: 'self' }, 'runner', 'edit', 'runner', ['runner']), method: 'POST', path: '/runners/rotate', auth: 'runner', bodyMode: 'json', shape: 'persisted', admitsLapsed: true, runner: handleRunnerRotate },
  { authorization: httpPolicy({ kind: 'set', selector: 'mine' }, 'runner', 'read', 'deployment'), method: 'GET', path: '/api/runners', auth: 'session', authority: 'member', handler: handleListRunners },
  { authorization: httpPolicy({ kind: 'set', selector: 'mine' }, 'runner', 'read', 'deployment'), method: 'GET', path: '/api/runners/removed', auth: 'session', authority: 'member', handler: handleRemovedRunners },
  { authorization: httpPolicy({ kind: 'server' }, 'runner', 'admin', 'deployment'), method: 'GET', path: '/api/runners/check', auth: 'session', authority: 'admin', handler: handleAgentWorkCheck },
  { authorization: httpPolicy({ kind: 'server' }, 'runner', 'admin', 'deployment'), method: 'GET', path: '/api/runners/agents', auth: 'session', authority: 'admin', handler: handleAgentPayers },
  { authorization: httpPolicy({ kind: 'server' }, 'runner', 'admin', 'deployment'), method: 'POST', path: '/api/runners/sign-in', auth: 'session', authority: 'admin', handler: handleAgentSignIn },
  { authorization: httpPolicy({ kind: 'set', selector: 'mine' }, 'runner', 'read', 'deployment'), method: 'GET', path: '/api/runners/{runnerId}/runs',
    pattern: /^\/api\/runners\/(?<runnerId>[A-Za-z0-9._-]{1,64})\/runs$/, auth: 'session', authority: 'member', handler: handleRunnerRuns },
  { authorization: httpPolicy({ kind: 'server' }, 'runner', 'admin', 'runner'), method: 'POST', path: '/api/runners/{runnerId}/update',
    pattern: /^\/api\/runners\/(?<runnerId>[A-Za-z0-9._-]{1,64})\/update$/, auth: 'session', authority: 'admin', handler: handleRequestRunnerUpdate },
  ...([['sign-in', handleRunnerCredentialChoice], ['rename', handleRenameRunner], ['recredential', handleRecredentialRunner]] as const).map(([action, handler]) => ({
    authorization: httpPolicy({ kind: 'server' }, 'runner', 'admin', 'runner'), method: 'POST', path: `/api/runners/{runnerId}/${action}`,
    pattern: new RegExp(`^/api/runners/(?<runnerId>[A-Za-z0-9._-]{1,64})/${action}$`), auth: 'session', authority: 'admin', handler,
  } as const)),
  ...(['pause', 'resume', 'remove'] as const).map((control) => ({
    authorization: httpPolicy({ kind: 'server' }, 'runner', 'admin', 'runner'), method: 'POST', path: `/api/runners/{runnerId}/${control}`,
    pattern: new RegExp(`^/api/runners/(?<runnerId>[A-Za-z0-9._-]{1,64})/${control}$`), auth: 'session', authority: 'admin', handler: handleControlRunner(control),
  } as const)),
  { authorization: RUN_CANCEL_POLICY, method: 'POST', path: '/api/projects/{projectId}/runs/{runId}/cancel', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/runs/(?<runId>[^/]{1,384})/cancel$`), auth: 'session', authority: 'member', handler: handleCancelRun },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/canopy-map', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/canopy-map$`), auth: 'session', authority: 'member', handler: handleProjectMap },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/search', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/search$`), auth: 'session', authority: 'member', handler: projectSearchOperation },
  { authorization: httpPolicy({ kind: 'none' }, 'protocol', 'protocol', 'protocol', ['public']), method: 'GET', path: '/health', auth: 'public', bodyMode: 'none', handler: health },
  { authorization: httpPolicy({ kind: 'body', operation: 'dispatch' }, 'run', runDispatchAction, 'project', ['member']), method: 'POST', path: '/api/harness/dispatch', auth: 'session', authority: 'member', handler: handleHarnessDispatch },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/wake', auth: 'session', authority: 'admin', handler: handleWake },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/storage-cleanup', auth: 'session', authority: 'admin', handler: handleStorageCleanup },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'PATCH', path: '/api/storage-cleanup', auth: 'session', authority: 'admin', handler: handleSetStorageCleanup },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/storage', auth: 'session', authority: 'admin', handler: storageOperation },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/maintenance', auth: 'session', authority: 'admin', handler: handleMaintenanceStatus },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/maintenance/{check}/run', pattern: /^\/api\/maintenance\/(?<check>[a-z]{1,32})\/run$/, auth: 'session', authority: 'admin', handler: handleRunMaintenance },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/titling-backfill', auth: 'session', authority: 'admin', handler: handleTitlingBackfill },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'PUT', path: '/api/titling-backfill', auth: 'session', authority: 'admin', handler: handleSetTitlingBackfill },
  { authorization: httpPolicy({ kind: 'oneOrServer', selector: 'reread' }, 'settings', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/transcripts/reread', auth: 'session', authority: 'admin', handler: handleRereadTranscripts },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/transcripts/reread/{jobId}', pattern: /^\/api\/transcripts\/reread\/(?<jobId>[^/]{1,64})$/, auth: 'session', authority: 'admin', handler: handleRereadJob },
  { authorization: httpPolicy({ kind: 'header', operation: 'register' }, 'processed', 'capture', 'project', ['member']), method: 'POST', path: '/events', auth: 'member', bodyMode: 'json', shape: 'persisted', handler: handleEvents },
  { authorization: httpPolicy({ kind: 'header', operation: 'register' }, 'raw', 'append', 'project', ['member']), method: 'POST', path: '/blobs/{sha256}', pattern: /^\/blobs\/(?<key>[0-9a-f]{64})$/, auth: 'member', bodyMode: 'stream', shape: 'stored', maxBodyBytes: MAX_BLOB_BYTES, handler: handleBlob },
  { authorization: httpPolicy({ kind: 'self' }, 'credential', 'edit', 'credential', ['member']), method: 'POST', path: '/tokens/refresh', auth: 'member', bodyMode: 'json', shape: 'refreshed', capture: false, scope: 'credential', admitsLapsed: true, mintsAuthority: true, credential: handleRefresh },
  { authorization: httpPolicy({ kind: 'self' }, 'credential', 'edit', 'credential', ['member']), method: 'POST', path: '/members/credential/revoke', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', admitsLapsed: true, credential: handleMemberCredentialRevoke },
  // #1148 — bounded import and backfill
  { authorization: httpPolicy({ kind: 'header', operation: 'register' }, 'plan', 'capture', 'project', ['member']), method: 'POST', path: '/import/plan', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleImportPlan },
  { authorization: httpPolicy({ kind: 'header', operation: 'existing' }, 'processed', 'read', 'project', ['member']), method: 'POST', path: LEGACY_HISTORY_PATH, auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, createProject: false, handler: handleLegacyHistory },
  // The retained runtime channel binds every operation to its dispatch credential,
  // Project, lifecycle and task capability at the pipeline. It is not member capture.
  { authorization: httpPolicy({ kind: 'heldRun' }, 'run', 'execute', 'run', ['run']), method: 'POST', path: '/runs/claim', auth: 'member', legacyRunRoute: true, bodyMode: 'json', shape: 'persisted', capture: false, handler: handleClaimRun },
  { authorization: httpPolicy({ kind: 'heldRun' }, 'run', 'execute', 'run', ['run']), method: 'POST', path: '/runs/update', auth: 'member', legacyRunRoute: true, bodyMode: 'json', shape: 'persisted', capture: false, handler: handleUpdateRun },
  { authorization: httpPolicy({ kind: 'heldRun' }, 'run', 'execute', 'run', ['run']), method: 'POST', path: '/runs/report', auth: 'member', legacyRunRoute: true, bodyMode: 'json', shape: 'persisted', capture: false, handler: handleWriteReport },
  { authorization: httpPolicy({ kind: 'heldRun' }, 'run', 'execute', 'run', ['run']), method: 'POST', path: '/runs/embedding-step', auth: 'member', legacyRunRoute: true, bodyMode: 'json', shape: 'persisted', capture: false, handler: handleEmbeddingStep },
  { authorization: httpPolicy({ kind: 'header', operation: 'existing' }, 'spore', 'edit', 'project', ['member']), method: 'POST', path: '/spores/save', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleSaveSpore },
  { authorization: httpPolicy({ kind: 'header', operation: 'existing' }, 'spore', 'read', 'project', ['member']), method: 'POST', path: '/spores/list', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleListSpores },
  { authorization: httpPolicy({ kind: 'header', operation: 'existing' }, 'spore', 'read', 'project', ['member']), method: 'POST', path: '/spores/get', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleGetSpore },
  { authorization: httpPolicy({ kind: 'header', operation: 'existing' }, 'spore', 'edit', 'project', ['member']), method: 'POST', path: '/spores/resolve', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleResolveSpore },
  // What a prompt is served: the plan nudge and the session's unseen spores.
  // `capture: false`: this route answers a read of the Project's own intelligence.
  { authorization: httpPolicy({ kind: 'header', operation: 'existing' }, 'processed', 'read', 'project', ['member']), method: 'POST', path: '/context/discard', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleDiscardContext },
  { authorization: httpPolicy({ kind: 'header', operation: 'existing' }, 'processed', 'read', 'project', ['member']), method: 'POST', path: '/context/prompt', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handlePromptContext },
  // What a starting session or a starting subagent is served: the Project's
  // instructions.
  { authorization: httpPolicy({ kind: 'header', operation: 'existing' }, 'processed', 'read', 'project', ['member']), method: 'POST', path: '/context/session', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleSessionContext },
  // The tool surface: the seven MCP tools over the Deployment for a member, the
  // read-only six for an External Agent grant, answered as JSON-RPC. `answered`
  // is its refusal shape — an error envelope, at 400 or 503.
  // #1151 — worker mode. Deployment-scoped: a worker claims from one queue
  // across every Project, so it names none and the pipeline resolves none. Only
  // an administrator is admitted: a claim answers with a minted run credential
  // and the Deployment's own harness credential.
  { authorization: httpPolicy({ kind: 'runnerClaim' }, 'queue', 'claim', 'deployment', ['runner']), method: 'POST', path: '/worker/claim', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'deployment', deployment: handleWorkerClaim },
  { authorization: httpPolicy({ kind: 'lease', evidence: 'current' }, 'queue', 'lease', 'deployment', ['runner']), method: 'POST', path: '/worker/lease', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'deployment', deployment: handleWorkerLease },
  { authorization: httpPolicy({ kind: 'lease', evidence: 'current' }, 'queue', 'lease', 'deployment', ['runner']), method: 'POST', path: '/worker/end', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'deployment', deployment: handleWorkerEnd },
  { authorization: httpPolicy({ kind: 'lease', evidence: 'observedAttempt' }, 'queue', 'lease', 'deployment', ['runner']), method: 'POST', path: '/worker/steps', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'deployment', deployment: handleWorkerSteps },
  { authorization: httpPolicy({ kind: 'lease', evidence: 'current' }, 'queue', 'lease', 'deployment', ['runner']), method: 'POST', path: '/worker/repository', maxBodyBytes: MAX_REPOSITORY_REQUEST_BYTES, auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'deployment', deployment: handleWorkerRepository },
  { authorization: httpPolicy({ kind: 'self' }, 'queue', 'lease', 'deployment', ['runner']), method: 'POST', path: '/worker/models', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'deployment', deployment: handleWorkerModels },
  { authorization: httpPolicy({ kind: 'none' }, 'protocol', 'protocol', 'protocol', ['member', 'run', 'grant']), method: 'POST', path: '/mcp', auth: 'member', bodyMode: 'json', shape: 'answered', capture: false, handler: handleMcp, grant: handleGrantMcp, run: handleRunMcp, unbound: handleUnboundMcp },
  { authorization: httpPolicy({ kind: 'none' }, 'protocol', 'protocol', 'protocol', ['enrollment']), method: 'POST', path: '/members/join', auth: 'enroll', handler: handleJoin },
  { authorization: httpPolicy({ kind: 'self', target: 'bootstrapHeader' }, 'member', 'bootstrap', 'member', ['member']), method: 'POST', path: '/members/link-github', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, mintsAuthority: true, handler: handleLinkGithub },
  // Deployment Settings as a member's CLI reads them: Deployment-wide, so no Project is read or created; writes stay on the dashboard's admin routes.
  { authorization: httpPolicy({ kind: 'place', intent: 'joinCreate' }, 'project', 'create', 'deployment', ['member']), method: 'POST', path: '/members/projects', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleCreateMemberProject },
  { authorization: httpPolicy({ kind: 'place', intent: 'machineResolve' }, 'processed', 'read', 'deployment', ['member']), method: 'POST', path: '/members/projects/resolve', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleResolveMemberProject },
  { authorization: httpPolicy({ kind: 'own' }, 'machine-settings', 'capture', 'machine', ['member']), method: 'POST', path: '/members/uncaptured', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleReportUncaptured },
  { authorization: httpPolicy({ kind: 'own' }, 'machine-settings', 'capture', 'machine', ['member']), method: 'POST', path: '/members/uncaptured/state', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleUncapturedState },
  { authorization: httpPolicy({ kind: 'own' }, 'machine-settings', 'capture', 'machine', ['member']), method: 'POST', path: '/members/harnesses/report', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleProvisionedHarnessReport },
  { authorization: httpPolicy({ kind: 'set', selector: 'mine' }, 'processed', 'read', 'deployment', ['member']), method: 'POST', path: '/members/projects/list', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleMemberProjectList },
  { authorization: httpPolicy({ kind: 'body', operation: 'lookup' }, 'processed', 'read', 'deployment', ['member']), method: 'POST', path: PROJECT_BY_REMOTE_PATH, auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleMemberProjectByRemote },
  { authorization: httpPolicy({ kind: 'own' }, 'settings', 'read', 'deployment', ['member']), method: 'POST', path: '/members/settings', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleMemberSettings },
  // Deployment health as a member's `myco stats` reads it: Deployment-wide facts, the credential's own stored bytes and the transcript retention window, so no Project is read or created.
  { authorization: httpPolicy({ kind: 'self' }, 'processed', 'read', 'deployment', ['member']), method: 'POST', path: '/members/status', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleMemberStatus },
  { authorization: httpPolicy({ kind: 'server' }, 'raw', 'owner', 'deployment', ['member']), method: 'GET', path: '/members/raw-claims', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleMemberRawClaimPreview },
  { authorization: httpPolicy({ kind: 'server' }, 'raw', 'owner', 'deployment', ['member']), method: 'POST', path: '/members/raw-claims', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleMemberRawClaim },
  { authorization: httpPolicy({ kind: 'server' }, 'member', 'read', 'deployment', ['member']), method: 'GET', path: '/members/ownership', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleMemberOwnershipPreview },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'POST', path: '/members/ownership', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', mintsAuthority: true, credential: handleMemberOwnership },
  { authorization: httpPolicy({ kind: 'server' }, 'member', 'owner', 'deployment'), method: 'POST', path: '/members/ownership/transfer', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', mintsAuthority: true, credential: handleMemberOwnershipTransfer },
  { authorization: httpPolicy({ kind: 'server' }, 'member', 'read', 'deployment'), method: 'GET', path: '/members/roles', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleCredentialRoles },
  { authorization: httpPolicy({ kind: 'server' }, 'member', 'owner', 'deployment'), method: 'POST', path: '/members/roles', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', mintsAuthority: true, credential: handleCredentialMemberRole },
  { authorization: httpPolicy({ kind: 'server' }, 'member', 'owner', 'deployment'), method: 'POST', path: '/api/ownership/transfer', auth: 'session', authority: 'admin', handler: handleOwnershipTransfer },
  { authorization: httpPolicy({ kind: 'server' }, 'member', 'owner', 'member'), method: 'POST', path: '/api/members/{memberId}/role', pattern: new RegExp(`^/api/members/(?<memberId>${MEMBER_ID_SEGMENT})/role$`), auth: 'session', authority: 'admin', handler: handleMemberRole },
  { authorization: httpPolicy({ kind: 'server' }, 'raw', 'owner', 'deployment', ['member']), method: 'GET', path: '/api/raw-claims', auth: 'session', authority: 'admin', handler: handleRawClaimPreview },
  { authorization: httpPolicy({ kind: 'server' }, 'raw', 'owner', 'deployment', ['member']), method: 'POST', path: '/api/raw-claims', auth: 'session', authority: 'admin', handler: handleRawClaim },
  { authorization: httpPolicy({ kind: 'server' }, 'member', 'read', 'deployment', ['member']), method: 'GET', path: '/api/ownership', auth: 'session', authority: 'member', handler: handleOwnershipPreview },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/ownership', auth: 'session', authority: 'admin', handler: handleOwnership },
  { authorization: httpPolicy({ kind: 'self' }, 'protocol', 'protocol', 'protocol', ['account', 'member']), method: 'GET', path: '/auth/me', auth: 'session', authority: 'account', unconfiguredSignIn: 'json', handler: handleMe },
  { authorization: httpPolicy({ kind: 'self' }, 'protocol', 'protocol', 'protocol', ['account', 'member']), method: 'POST', path: '/auth/link', auth: 'session', authority: 'account', handler: handleLink },
  { authorization: httpPolicy({ kind: 'set', selector: 'mine' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/status', auth: 'session', authority: 'member', handler: handleStatus },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/diagnostics', auth: 'session', authority: 'admin', handler: handleDiagnostics },
  { authorization: httpPolicy({ kind: 'set', selector: 'mine' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/projects', auth: 'session', authority: 'member', handler: handleProjects },
  { authorization: httpPolicy({ kind: 'place', intent: 'dashboardCreate' }, 'settings', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/projects', auth: 'session', authority: 'admin', handler: handleCreateProject },
  { authorization: httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project', ['member']), method: 'POST', path: '/api/projects/{projectId}/archive', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/archive$`), auth: 'session', authority: 'admin', handler: handleArchiveProject },
  { authorization: httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project', ['member']), method: 'POST', path: '/api/projects/{projectId}/unarchive', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/unarchive$`), auth: 'session', authority: 'admin', handler: handleUnarchiveProject },
  { authorization: httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project', ['member']), method: 'PATCH', path: '/api/projects/{projectId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})$`), auth: 'session', authority: 'admin', handler: handleRenameProject },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/activity', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/activity$`), auth: 'session', authority: 'member', handler: handleProjectActivity },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/sessions', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions$`), auth: 'session', authority: 'member', handler: handleProjectSessions },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})$`), auth: 'session', authority: 'member', handler: handleSession },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/{child}', pattern: new RegExp(String.raw`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/(?<child>${CHILD_SEGMENTS.join('|')})$`), auth: 'session', authority: 'member', handler: handleSessionChildren },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/commits', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/commits$`), auth: 'session', authority: 'member', handler: handleSessionCommits },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/artifacts', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/artifacts$`), auth: 'session', authority: 'member', handler: handleSessionArtifacts },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/family', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/family$`), auth: 'session', authority: 'member', handler: handleSessionFamily },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/invocations', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/invocations$`), auth: 'session', authority: 'member', handler: handleSessionInvocations },
  { authorization: httpPolicy({ kind: 'path' }, 'raw-index', 'enumerate', 'raw', ['member']), method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/transcript', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/transcript$`), auth: 'session', authority: 'member', raw: { resource: 'transcript', action: 'enumerate' }, handler: handleTranscript },
  { authorization: httpPolicy({ kind: 'path' }, 'plan', 'status', 'project', ['member']), method: 'POST', path: '/api/projects/{projectId}/sessions/{sessionId}/plans/{planKey}/status', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/plans/(?<planKey>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/status$`), auth: 'session', authority: 'member', handler: handleSetPlanStatus },
  { authorization: httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project', ['member']), method: 'POST', path: '/api/projects/{projectId}/sessions/{sessionId}/title', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/title$`), auth: 'session', authority: 'admin', handler: handleTitleSession },
  // #1147 — transcript-first ingest
  { authorization: httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project', ['member']), method: 'POST', path: '/api/projects/{projectId}/sessions/{sessionId}/tombstone', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/tombstone$`), auth: 'session', authority: 'admin', handler: handleTombstoneSession },
  { authorization: httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/deletion', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/deletion$`), auth: 'session', authority: 'admin', handler: handleSessionDeletion },
  { authorization: httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project', ['member']), method: 'POST', path: '/api/projects/{projectId}/sessions/{sessionId}/end', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/end$`), auth: 'session', authority: 'admin', handler: handleEndSession },
  // A session as turns: the list, one turn's body, and one turn's tool calls. A prompt id is member-minted under the envelope's id grammar.
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/files', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/files$`), auth: 'session', authority: 'member', handler: handleSessionFiles },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/turns', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/turns$`), auth: 'session', authority: 'member', handler: handleSessionTurns },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/turns/{promptId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/turns/(?<promptId>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`), auth: 'session', authority: 'member', handler: handleSessionTurn },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/turns/{promptId}/tool-calls', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>[^/]{1,384})/turns/(?<promptId>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/tool-calls$`), auth: 'session', authority: 'member', handler: handleSessionTurnToolCalls },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/processed/{kind}/{id}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/processed/(?<kind>prompt|response|plan|tool-input|tool-output|attachment)/(?<id>[^/]{1,384})$`), auth: 'session', authority: 'member', handler: handleProcessedBody },
  { authorization: httpPolicy({ kind: 'path' }, 'raw', 'read', 'raw', ['member']), method: 'GET', path: '/api/projects/{projectId}/blobs/{key}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/blobs/(?<key>[0-9a-f]{64})$`), auth: 'session', authority: 'member', raw: { resource: 'blob', action: 'read' }, handler: handleBlobRead },
  { authorization: httpPolicy({ kind: 'server' }, 'directory', 'read', 'deployment', ['member']), method: 'GET', path: '/api/members', auth: 'session', authority: 'member', handler: handleMembers },
  { authorization: httpPolicy({ kind: 'server' }, 'member', memberRevocationAction, 'member', ['member']), method: 'POST', path: '/api/members/{memberId}/revoke', pattern: new RegExp(`^\\/api\\/members\\/(?<memberId>${MEMBER_ID_SEGMENT})\\/revoke$`), auth: 'session', authority: 'admin', handler: handleRevokeMember },
  { authorization: httpPolicy({ kind: 'server' }, 'member', 'admin', 'member', ['member']), method: 'POST', path: '/api/members/{memberId}/link-github', pattern: new RegExp(`^\\/api\\/members\\/(?<memberId>${MEMBER_ID_SEGMENT})\\/link-github$`), auth: 'session', authority: 'admin', handler: handleIssueMemberLink },
  { authorization: httpPolicy({ kind: 'server' }, 'enrollment', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/enrollment', auth: 'session', authority: 'admin', handler: handleInvitations },
  { authorization: httpPolicy({ kind: 'body', operation: 'enrollment' }, 'enrollment', invitationAction, 'enrollment'), method: 'POST', path: '/api/enrollment', auth: 'session', authority: 'admin', handler: handleMintInvitation },
  { authorization: httpPolicy({ kind: 'server' }, 'enrollment', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/enrollment/{id}/revoke', pattern: /^\/api\/enrollment\/(?<id>[A-Za-z0-9._-]{1,64})\/revoke$/, auth: 'session', authority: 'admin', handler: handleRevokeInvitation },
  { authorization: httpPolicy({ kind: 'own' }, 'credential', 'read', 'deployment', ['member']), method: 'GET', path: '/api/credentials', auth: 'session', authority: 'member', handler: handleCredentials },
  { authorization: httpPolicy({ kind: 'self' }, 'credential', 'edit', 'credential', ['member']), method: 'POST', path: '/api/credentials/{id}/revoke', pattern: /^\/api\/credentials\/(?<id>[A-Za-z0-9._-]{1,64})\/revoke$/, auth: 'session', authority: 'member', handler: handleRevokeCredential },
  { authorization: httpPolicy({ kind: 'own' }, 'credential', 'read', 'credential', ['member']), method: 'GET', path: '/api/credentials/{id}/activity', pattern: /^\/api\/credentials\/(?<id>[A-Za-z0-9._-]{1,64})\/activity$/, auth: 'session', authority: 'member', handler: handleCredentialActivity },
  { authorization: httpPolicy({ kind: 'path' }, 'grant', 'admin', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/grants', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/grants$`), auth: 'session', authority: 'admin', handler: handleGrants },
  { authorization: httpPolicy({ kind: 'path' }, 'grant', 'admin', 'project', ['member']), method: 'POST', path: '/api/projects/{projectId}/grants', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/grants$`), auth: 'session', authority: 'admin', handler: handleMintGrant },
  { authorization: httpPolicy({ kind: 'path' }, 'grant', 'admin', 'project', ['member']), method: 'POST', path: '/api/projects/{projectId}/grants/{grantId}/rotate', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/grants/(?<grantId>[A-Za-z0-9._-]{1,64})/rotate$`), auth: 'session', authority: 'admin', handler: handleRotateGrant },
  { authorization: httpPolicy({ kind: 'path' }, 'grant', 'admin', 'project', ['member']), method: 'POST', path: '/api/projects/{projectId}/grants/{grantId}/revoke', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/grants/(?<grantId>[A-Za-z0-9._-]{1,64})/revoke$`), auth: 'session', authority: 'admin', handler: handleRevokeGrant },
  { authorization: httpPolicy({ kind: 'set', selector: 'mine' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/agents', auth: 'session', authority: 'member', handler: handleAgents },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'PUT', path: '/api/agents/{agentId}', pattern: /^\/api\/agents\/(?<agentId>[A-Za-z0-9._-]{1,64})$/, auth: 'session', authority: 'admin', handler: handleRegisterAgent },
  { authorization: httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/spores/{sporeId}/curation', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/spores/(?<sporeId>[^/]{1,192})/curation$`), auth: 'session', authority: 'admin', handler: handleSporeCurationUndo },
  { authorization: httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project', ['member']), method: 'POST', path: '/api/projects/{projectId}/curation/{unitId}/undo', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/curation/(?<unitId>[^/]{1,192})/undo$`), auth: 'session', authority: 'admin', handler: handleUndoCuration },
  { authorization: httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/curation/coverage', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/curation/coverage$`), auth: 'session', authority: 'admin', handler: handleCurationCoverage },
  { authorization: httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/curation/answers/{runId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/curation/answers/(?<runId>[^/]{1,192})$`), auth: 'session', authority: 'admin', handler: handleCurationAnswer },
  { authorization: httpPolicy({ kind: 'path' }, 'run', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/runs', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/runs$`), auth: 'session', authority: 'member', handler: handleProjectRuns },
  { authorization: httpPolicy({ kind: 'path' }, 'run', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/runs/{runId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/runs/(?<runId>[^/]{1,384})$`), auth: 'session', authority: 'member', handler: handleProjectRun },
  { authorization: httpPolicy({ kind: 'path' }, 'run', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/runs/{runId}/calls', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/runs/(?<runId>[^/]{1,384})/calls$`), auth: 'session', authority: 'member', handler: handleProjectRunCalls },
  { authorization: httpPolicy({ kind: 'path' }, 'run', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/runs/{runId}/steps', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/runs/(?<runId>[^/]{1,384})/steps$`), auth: 'session', authority: 'member', handler: handleProjectRunSteps },
  { authorization: httpPolicy({ kind: 'path' }, 'plan', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/plans', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/plans$`), auth: 'session', authority: 'member', handler: handleProjectPlans },
  { authorization: httpPolicy({ kind: 'path' }, 'plan', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/plans/{planKey}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/plans/(?<planKey>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`), auth: 'session', authority: 'member', handler: handleProjectPlan },
  { authorization: httpPolicy({ kind: 'path' }, 'spore', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/spores', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/spores$`), auth: 'session', authority: 'member', handler: handleProjectSpores },
  { authorization: httpPolicy({ kind: 'path' }, 'spore', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/spores/{sporeId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/spores/(?<sporeId>[^/]{1,192})$`), auth: 'session', authority: 'member', handler: handleProjectSpore },
  ...(['retire', 'restore'] as const).map((change) => ({
    authorization: httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project', ['member']), method: 'POST', path: `/api/projects/{projectId}/spores/{sporeId}/${change}`,
    pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/spores/(?<sporeId>[^/]{1,192})/${change}$`), auth: 'session', authority: 'admin',
    handler: change === 'retire' ? handleRetireSpore : handleRestoreSpore,
  } as const)),
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/release-states', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/release-states$`), auth: 'session', authority: 'member', handler: handleProjectReleaseStates },
  { authorization: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/recovery/exports', auth: 'session', authority: 'admin', handler: handleStartRecoveryExport },
  { authorization: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/recovery/exports', auth: 'session', authority: 'admin', handler: handleRecoveryExportStatus },
  { authorization: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/recovery/exports/forget-unsettled', auth: 'session', authority: 'admin', handler: handleForgetUnsettledExport },
  { authorization: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/backups', auth: 'session', authority: 'admin', handler: handleCreateBackup },
  { authorization: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/backups', auth: 'session', authority: 'admin', handler: handleListBackups },
  { authorization: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/backups/{backupId}/restore-preview', pattern: /^\/api\/backups\/(?<backupId>[A-Za-z0-9._-]{1,64})\/restore-preview$/, auth: 'session', authority: 'admin', handler: handleRestorePreview },
  { authorization: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/backups/{backupId}/restore', pattern: /^\/api\/backups\/(?<backupId>[A-Za-z0-9._-]{1,64})\/restore$/, auth: 'session', authority: 'admin', handler: handleRestoreBackup },
  { authorization: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/backups/{backupId}/pin', pattern: /^\/api\/backups\/(?<backupId>[A-Za-z0-9._-]{1,64})\/pin$/, auth: 'session', authority: 'admin', handler: handlePinBackup },
  { authorization: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/backups/{backupId}/verify', pattern: /^\/api\/backups\/(?<backupId>[A-Za-z0-9._-]{1,64})\/verify$/, auth: 'session', authority: 'admin', handler: handleVerifyBackup },
  { authorization: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/backups/{backupId}/artifact', pattern: /^\/api\/backups\/(?<backupId>[A-Za-z0-9._-]{1,64})\/artifact$/, auth: 'session', authority: 'admin', handler: handleBackupArtifact },
  { authorization: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/backups/restores/{restoreId}', pattern: /^\/api\/backups\/restores\/(?<restoreId>[A-Za-z0-9._-]{1,64})$/, auth: 'session', authority: 'admin', handler: handleRestoreProgress },
  { authorization: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/backups/restores/{restoreId}/stop', pattern: /^\/api\/backups\/restores\/(?<restoreId>[A-Za-z0-9._-]{1,64})\/stop$/, auth: 'session', authority: 'admin', handler: handleStopRestore },
  { authorization: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/backups/restores/{restoreId}/continue', pattern: /^\/api\/backups\/restores\/(?<restoreId>[A-Za-z0-9._-]{1,64})\/continue$/, auth: 'session', authority: 'admin', handler: handleContinueRestore },
  { authorization: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/backups/restore-upload', auth: 'session', authority: 'admin', maxBodyBytes: MAX_UPLOAD_BODY_BYTES, handler: handleRestoreUpload },
  { authorization: httpPolicy({ kind: 'server' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/kpis', auth: 'session', authority: 'member', handler: handleKpis },
  // Today (#1518): the three lists across Projects, Myco's work over a window, and what needs an administrator.
  { authorization: httpPolicy({ kind: 'set', selector: 'namedOrMine' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/sessions', auth: 'session', authority: 'member', handler: handleSessionsAcross },
  { authorization: httpPolicy({ kind: 'set', selector: 'namedOrMine' }, 'spore', 'read', 'deployment', ['member']), method: 'GET', path: '/api/spores', auth: 'session', authority: 'member', handler: handleSporesAcross },
  { authorization: httpPolicy({ kind: 'set', selector: 'namedOrMine' }, 'plan', 'read', 'deployment', ['member']), method: 'GET', path: '/api/plans', auth: 'session', authority: 'member', handler: handlePlansAcross },
  { authorization: httpPolicy({ kind: 'set', selector: 'namedOrMine' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/search', auth: 'session', authority: 'member', handler: acrossSearchOperation },
  { authorization: httpPolicy({ kind: 'set', selector: 'namedOrMine' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/tasks/names', auth: 'session', authority: 'member', handler: handleTaskNames },
  { authorization: httpPolicy({ kind: 'query' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/tasks/start', auth: 'session', authority: 'member', handler: handleTaskStartPreview },
  { authorization: httpPolicy({ kind: 'set', selector: 'namedOrMine' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/tasks', auth: 'session', authority: 'member', handler: handleTaskDescriptions },
  { authorization: httpPolicy({ kind: 'own' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/setup', auth: 'session', authority: 'member', handler: handleSetup },
  { authorization: httpPolicy({ kind: 'set', selector: 'namedOrMine' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/work', auth: 'session', authority: 'member', handler: handleWork },
  { authorization: httpPolicy({ kind: 'set', selector: 'namedOrMine' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/work/now', auth: 'session', authority: 'member', handler: handleWorkNow },
  { authorization: httpPolicy({ kind: 'set', selector: 'namedOrMine' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/runs/hours', auth: 'session', authority: 'member', handler: handleRunHours },
  { authorization: httpPolicy({ kind: 'set', selector: 'namedOrMine' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/runs/finished', auth: 'session', authority: 'member', handler: handleFinishedRuns },
  { authorization: httpPolicy({ kind: 'self' }, 'processed', 'read', 'deployment', ['member']), method: 'GET', path: '/api/presence', auth: 'session', authority: 'member', handler: handlePresence },
  { authorization: httpPolicy({ kind: 'oneOrServer', selector: 'attention' }, 'settings', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/attention', auth: 'session', authority: 'admin', handler: handleAttention },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/github-app', auth: 'session', authority: 'admin', handler: handleGitHubApp },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/github-app/installations', auth: 'session', authority: 'admin', handler: handleGitHubAppInstallations },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/repositories', auth: 'session', authority: 'admin', handler: handleProjectRepositories },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/github-app/connect', auth: 'session', authority: 'admin', handler: handleConnectByRemote },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/github-app/remote-projects', auth: 'session', authority: 'admin', handler: handleRemoteProjects },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/github-app/installations/{installationId}/repositories', pattern: /^\/api\/github-app\/installations\/(?<installationId>[A-Za-z0-9._-]{1,64})\/repositories$/, auth: 'session', authority: 'admin', handler: handleGitHubAppRepositories },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/github-app/accounts', auth: 'session', authority: 'admin', handler: handleApproveGitHubAccount },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'DELETE', path: '/api/github-app/accounts/{accountId}', pattern: /^\/api\/github-app\/accounts\/(?<accountId>[A-Za-z0-9._-]{1,64})$/, auth: 'session', authority: 'admin', handler: handleWithdrawGitHubAccount },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'read', 'deployment', ['member']), method: 'GET', path: '/api/settings', auth: 'session', authority: 'member', handler: handleSettings },
  { authorization: httpPolicy({ kind: 'oneOrServer', selector: 'setting' }, 'settings', 'admin', 'deployment', ['member']), method: 'PUT', path: '/api/settings/{leaf}', pattern: /^\/api\/settings\/(?<leaf>[A-Za-z0-9._-]{1,96})$/, auth: 'session', authority: 'admin', handler: handleSetSetting },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/settings/agent.tasks/repair', auth: 'session', authority: 'admin', handler: handleRepairTaskDocument },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'PATCH', path: '/api/settings/agent.tasks', auth: 'session', authority: 'admin', handler: handleSetTaskTier },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'PUT', path: '/api/embedding', auth: 'session', authority: 'admin', handler: handleSetEmbedding },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/decision-models', auth: 'session', authority: 'admin', handler: decisionStateOperation },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'PUT', path: '/api/quick-jobs/answerer', auth: 'session', authority: 'admin', handler: handleChooseQuickJobs },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'read', 'deployment', ['member']), method: 'GET', path: '/api/embedding/switch', auth: 'session', authority: 'member', handler: handleEmbeddingSwitch },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'read', 'deployment', ['member']), method: 'GET', path: '/api/embedding/passed-over', auth: 'session', authority: 'member', handler: handlePassedOverSources },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/embedding/switch', auth: 'session', authority: 'admin', handler: handleStartEmbeddingSwitch },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/embedding/switch/estimate', auth: 'session', authority: 'admin', handler: handleEstimateEmbeddingSwitch },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'DELETE', path: '/api/embedding/switch/{switchId}', pattern: /^\/api\/embedding\/switch\/(?<switchId>[A-Za-z0-9_-]{1,64})$/, auth: 'session', authority: 'admin', handler: handleCancelEmbeddingSwitch },
  { authorization: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment', ['member']), method: 'POST', path: '/api/embedding/switch/{switchId}/resume', pattern: /^\/api\/embedding\/switch\/(?<switchId>[A-Za-z0-9_-]{1,64})\/resume$/, auth: 'session', authority: 'admin', handler: handleResumeEmbeddingSwitch },
  { authorization: httpPolicy({ kind: 'server', selector: 'forbidProject' }, 'settings', 'admin', 'deployment', ['member']), method: 'DELETE', path: '/api/settings/{leaf}', pattern: /^\/api\/settings\/(?<leaf>[A-Za-z0-9._-]{1,96})$/, auth: 'session', authority: 'admin', handler: handleResetSetting },
  { authorization: httpPolicy({ kind: 'server' }, 'secret', 'admin', 'deployment', ['member']), method: 'GET', path: '/api/secrets', auth: 'session', authority: 'admin', handler: handleSecrets },
  { authorization: httpPolicy({ kind: 'server' }, 'secret', 'admin', 'deployment', ['member']), method: 'PUT', path: '/api/secrets/{name}', pattern: /^\/api\/secrets\/(?<name>[a-z0-9_-]{1,32})$/, auth: 'session', authority: 'admin', handler: handleSetSecret },
  { authorization: httpPolicy({ kind: 'server' }, 'secret', 'admin', 'deployment', ['member']), method: 'DELETE', path: '/api/secrets/{name}', pattern: /^\/api\/secrets\/(?<name>[a-z0-9_-]{1,32})$/, auth: 'session', authority: 'admin', handler: handleDeleteSecret },
  { authorization: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/capabilities', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/capabilities$`), auth: 'session', authority: 'member', handler: handleProjectCapabilities },
  { authorization: httpPolicy({ kind: 'path' }, 'secret', 'admin', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/repository', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/repository$`), auth: 'session', authority: 'admin', handler: handleRepository },
  { authorization: httpPolicy({ kind: 'path' }, 'secret', 'admin', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/repository/remote', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/repository/remote$`), auth: 'session', authority: 'admin', handler: handleRepositoryRemote },
  { authorization: httpPolicy({ kind: 'path' }, 'secret', 'admin', 'project', ['member']), method: 'POST', path: '/api/projects/{projectId}/repository/remote', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/repository/remote$`), auth: 'session', authority: 'admin', handler: handleConnectRepositoryRemote },
  { authorization: httpPolicy({ kind: 'path' }, 'secret', 'admin', 'project', ['member']), method: 'PUT', path: '/api/projects/{projectId}/repository', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/repository$`), auth: 'session', authority: 'admin', handler: handleSaveRepository },
  { authorization: httpPolicy({ kind: 'path' }, 'secret', 'admin', 'project', ['member']), method: 'DELETE', path: '/api/projects/{projectId}/repository', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/repository$`), auth: 'session', authority: 'admin', handler: handleRemoveRepository },
  { authorization: httpPolicy({ kind: 'path' }, 'secret', 'admin', 'project', ['member']), method: 'GET', path: '/api/projects/{projectId}/release-provenance', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/release-provenance$`), auth: 'session', authority: 'admin', handler: handleReleaseProvenance },
  { authorization: httpPolicy({ kind: 'path' }, 'secret', 'admin', 'project', ['member']), method: 'PUT', path: '/api/projects/{projectId}/release-provenance', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/release-provenance$`), auth: 'session', authority: 'admin', handler: handleSaveReleaseProvenance },
  { authorization: httpPolicy({ kind: 'path' }, 'secret', 'admin', 'project', ['member']), method: 'POST', path: '/api/projects/{projectId}/release-provenance/check', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/release-provenance/check$`), auth: 'session', authority: 'admin', handler: handleRequestReleaseCheck },
  { authorization: httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project', ['member']), method: 'PUT', path: '/api/projects/{projectId}/capabilities/{capability}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/capabilities/(?<capability>[a-z_]{1,32})$`), auth: 'session', authority: 'admin', handler: handleSetProjectCapability },
  // A machine's own settings (#1393): any member may ask, and the handlers answer only the member who claims the machine.
  { authorization: httpPolicy({ kind: 'own' }, 'machine', 'read', 'deployment', ['member']), method: 'GET', path: '/api/machines', auth: 'session', authority: 'member', handler: handleMachines },
  { authorization: httpPolicy({ kind: 'own' }, 'machine', 'read', 'deployment', ['member']), method: 'GET', path: '/api/machines/{machineId}', pattern: /^\/api\/machines\/(?<machineId>[A-Za-z0-9._-]{1,64})$/, auth: 'session', authority: 'member', handler: handleMachine },
  { authorization: httpPolicy({ kind: 'own' }, 'machine', 'read', 'machine', ['member']), method: 'GET', path: '/api/machines/{machineId}/activity', pattern: /^\/api\/machines\/(?<machineId>[A-Za-z0-9._-]{1,64})\/activity$/, auth: 'session', authority: 'member', handler: handleMachineActivity },
  { authorization: httpPolicy({ kind: 'self' }, 'credential', 'edit', 'machine', ['member']), method: 'POST', path: '/api/machines/{machineId}/stop', pattern: /^\/api\/machines\/(?<machineId>[A-Za-z0-9._-]{1,64})\/stop$/, auth: 'session', authority: 'member', handler: handleStopMachine },
  { authorization: httpPolicy({ kind: 'own' }, 'machine', 'read', 'deployment', ['member']), method: 'GET', path: '/api/uncaptured', auth: 'session', authority: 'member', handler: handleListUncaptured },
  { authorization: httpPolicy({ kind: 'place', intent: 'connect' }, 'machine-settings', 'claimant.edit', 'machine', ['member']), method: 'POST', path: '/api/uncaptured/{machineId}/{rootKey}/connect', pattern: /^\/api\/uncaptured\/(?<machineId>[A-Za-z0-9._-]{1,64})\/(?<rootKey>[0-9a-f]{16,64})\/connect$/, auth: 'session', authority: 'member', handler: handleConnectUncaptured },
  { authorization: httpPolicy({ kind: 'self' }, 'machine-settings', 'claimant.edit', 'machine', ['member']), method: 'POST', path: '/api/uncaptured/{machineId}/{rootKey}/dismiss', pattern: /^\/api\/uncaptured\/(?<machineId>[A-Za-z0-9._-]{1,64})\/(?<rootKey>[0-9a-f]{16,64})\/dismiss$/, auth: 'session', authority: 'member', handler: handleDismissUncaptured },
  { authorization: httpPolicy({ kind: 'self' }, 'machine-settings', 'claimant.edit', 'machine', ['member']), method: 'POST', path: '/api/uncaptured/{machineId}/{rootKey}/restore', pattern: /^\/api\/uncaptured\/(?<machineId>[A-Za-z0-9._-]{1,64})\/(?<rootKey>[0-9a-f]{16,64})\/restore$/, auth: 'session', authority: 'member', handler: handleRestoreUncaptured },
  { authorization: httpPolicy({ kind: 'self' }, 'machine', 'edit', 'machine', ['member']), method: 'PATCH', path: '/api/machines/{machineId}', pattern: /^\/api\/machines\/(?<machineId>[A-Za-z0-9._-]{1,64})$/, auth: 'session', authority: 'member', handler: handleRenameMachine },
  { authorization: httpPolicy({ kind: 'own' }, 'machine-settings', 'claimant.read', 'machine', ['member']), method: 'GET', path: '/api/machines/{machineId}/settings', pattern: /^\/api\/machines\/(?<machineId>[A-Za-z0-9._-]{1,64})\/settings$/, auth: 'session', authority: 'member', handler: handleMachineSettings },
  { authorization: httpPolicy({ kind: 'own' }, 'machine-settings', 'claimant.edit', 'machine', ['member']), method: 'PUT', path: '/api/machines/{machineId}/settings/{leaf}', pattern: /^\/api\/machines\/(?<machineId>[A-Za-z0-9._-]{1,64})\/settings\/(?<leaf>[A-Za-z0-9._]{1,96})$/, auth: 'session', authority: 'member', handler: handleSetMachineSetting },
  { authorization: httpPolicy({ kind: 'none' }, 'protocol', 'protocol', 'protocol', ['public']), method: 'GET', path: '/auth/login', auth: 'auth', unconfiguredSignIn: 'browser', handler: handleLogin },
  { authorization: httpPolicy({ kind: 'none' }, 'protocol', 'protocol', 'protocol', ['public']), method: 'GET', path: '/auth/callback', auth: 'auth', handler: handleCallback },
  { authorization: httpPolicy({ kind: 'none' }, 'protocol', 'protocol', 'protocol', ['public']), method: 'GET', path: GITHUB_APP_INSTALLED_PATH, auth: 'auth', handler: handleGitHubAppInstalled },
  { authorization: httpPolicy({ kind: 'self' }, 'protocol', 'protocol', 'protocol', ['account', 'member']), method: 'POST', path: '/auth/logout', auth: 'session', authority: 'account', handler: async () => new Response(null, { status: 204, headers: { 'set-cookie': clearCookie() } }) },
] as const satisfies readonly Route[];

/** Each HTTP entry point shares the named read refusal boundary. */
export const ROUTES: readonly Route[] = ROUTE_DECLARATIONS satisfies readonly CheckedRoute<typeof ROUTE_DECLARATIONS[number]>[];

/** A 1.4.x wire route the server does not serve; each names the event kinds (or the blob route) that carry the same capture in 2.0, or says what it carried is gone. A retired path is unmatched and answers 401 like any other absent path. */
interface RetiredRoute {
  method: string;
  path: string;
  replacedBy: readonly string[];
  /** What the route carried is dropped rather than replaced, and by which child. */
  dropped?: string;
}

export const RETIRED_ROUTES: readonly RetiredRoute[] = [
  { method: 'GET', path: '/api/projects/{projectId}/cortex/instructions', replacedBy: [], dropped: 'instructions are instance-level settings injected for every Project; generated instruction rows are retired (#1170)' },
  { method: 'GET', path: '/api/projects/{projectId}/skills', replacedBy: [], dropped: 'generated skills and candidate review are retired; shipped skills remain on myco_skills (#1170)' },
  { method: 'GET', path: '/api/projects/{projectId}/skills/{skillId}', replacedBy: [], dropped: 'generated skills and candidate review are retired; shipped skills remain on myco_skills (#1170)' },
  { method: 'GET', path: '/api/projects/{projectId}/skill-candidates', replacedBy: [], dropped: 'generated skills and candidate review are retired; shipped skills remain on myco_skills (#1170)' },
  { method: 'PATCH', path: '/api/projects/{projectId}/skill-candidates/{candidateId}', replacedBy: [], dropped: 'generated skills and candidate review are retired; shipped skills remain on myco_skills (#1170)' },
  { method: 'GET', path: '/api/projects/{projectId}/digests', replacedBy: [], dropped: 'generated digests and their stored history are retired (#1170)' },
  { method: 'GET', path: '/api/projects/{projectId}/digests/{tier}/revisions', replacedBy: [], dropped: 'generated digests and their stored history are retired (#1170)' },
  { method: 'POST', path: '/sessions/register', replacedBy: ['session.start'] },
  { method: 'POST', path: '/sessions/unregister', replacedBy: ['session.end'] },
  { method: 'POST', path: '/events/stop', replacedBy: ['response'] },
  { method: 'POST', path: '/events/sync-transcript-prompts', replacedBy: ['prompt'] },
  { method: 'POST', path: '/routed-capture/transcript', replacedBy: ['POST /blobs/{sha256}', 'transcript.segment'] },
  { method: 'POST', path: '/routed-capture/plan', replacedBy: ['plan'] },
  { method: 'POST', path: '/context/subagent', replacedBy: ['subagent.start'] },
  { method: 'POST', path: '/runs/cortex-instructions', replacedBy: ['PUT /api/settings/{leaf}'] },
  { method: 'POST', path: '/runs/instruction', replacedBy: ['POST /worker/claim'] },
  { method: 'POST', path: '/runs/digest', replacedBy: [], dropped: 'generated digests are retired (#1170)' },
  { method: 'POST', path: '/runs/digest-write', replacedBy: [], dropped: 'generated digests and their stored history are retired (#1170)' },
  { method: 'POST', path: '/runs/get', replacedBy: ['GET /api/projects/{projectId}/runs/{runId}'] },
  { method: 'POST', path: '/runs/failed', replacedBy: ['POST /runs/update', 'POST /worker/end'] },
  { method: 'POST', path: '/runs/resume-admission', replacedBy: [], dropped: 'a failed run is never resumed in 2.0; a fresh run is dispatched' },
  { method: 'POST', path: '/runs/supersede', replacedBy: [], dropped: 'a failed run is never resumed in 2.0, so none is superseded' },
  { method: 'POST', path: '/runs/reports', replacedBy: ['GET /api/projects/{projectId}/runs/{runId}'] },
  { method: 'POST', path: '/runs/events', replacedBy: [], dropped: "a run's calls are recorded by the Deployment as the run makes them" },
  { method: 'POST', path: '/runs/repository', replacedBy: ['POST /worker/repository'] },
  { method: 'POST', path: '/runs/canopy-map', replacedBy: ['myco_run_map'] },
  { method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/lineage', replacedBy: ['GET /api/projects/{projectId}/sessions/{sessionId}/family'] },
  { method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/activity', replacedBy: ['GET /api/projects/{projectId}/sessions/{sessionId}/family'] },
];

/** Reserved protocol paths without a matching route answer JSON 404 before authentication. */
export const UNSERVED_PATHS = ['/.well-known/*', '/register'] as const;

/**
 * Every path the server owns: live routes, retired routes and reserved protocol
 * paths. An exact path stays exact; a path with further segments becomes
 * `/<first>/*`, which owns the paths under `/<first>/` and never `/<first>` itself. A static shell served
 * beside the server hands these paths to it and answers the rest, so a
 * dashboard page may sit at `/sessions` while the server keeps `/sessions/…`.
 */
export function ownedPathPatterns(): string[] {
  const out = new Set<string>(UNSERVED_PATHS);
  for (const { path } of [...ROUTES, ...RETIRED_ROUTES]) {
    const segments = path.split('/').filter((s) => s.length > 0);
    out.add(segments.length === 1 ? `/${segments[0]}` : `/${segments[0]}/*`);
  }
  return [...out].sort();
}

/**
 * True when a pattern from `ownedPathPatterns()` covers this path, read as the
 * edge reads `run_worker_first`: `*` matches any run of characters and the
 * pattern spans the whole path, so `/x/*` covers `/x/` and below but not `/x`.
 */
export function isOwnedPath(pathname: string, patterns: readonly string[] = ownedPathPatterns()): boolean {
  return patterns.some((p) => (p.endsWith('/*') ? pathname.startsWith(p.slice(0, -1)) : pathname === p));
}

/** A browser opening an address as a page: a GET that asks for HTML. */
function asksForPage(request: Request): boolean {
  return request.method === 'GET' && (request.headers.get('accept') ?? '').includes('text/html');
}

/**
 * True when the dashboard shell answers a request on a path the server owns: a page request that no route serves,
 * outside the reserved protocol paths. The browser then shows the dashboard's not-found page, or sign-in, instead of
 * an API refusal. A request that does not ask for a page gets the server's own answer.
 */
export function shellAnswers(request: Request, pathname: string): boolean {
  return asksForPage(request) && matchRoute(request.method, pathname) === null && !isOwnedPath(pathname, UNSERVED_PATHS);
}

/** Every route that admits an External Agent grant, as `METHOD path`. */
export function grantRoutes(): string[] {
  return ROUTES.filter((r) => r.auth === 'member' && r.bodyMode === 'json' && r.grant !== undefined).map((r) => `${r.method} ${r.path}`).sort();
}

/** The methods the routes `admitted` admits serve at this path, sorted and distinct; empty when none does. */
export function methodsServing(pathname: string, admitted: (route: Route) => boolean): string[] {
  const out = new Set<string>();
  for (const route of ROUTES) {
    if (!admitted(route)) continue;
    const pattern = 'pattern' in route ? route.pattern : undefined;
    if (pattern !== undefined ? pattern.test(pathname) : route.path === pathname) out.add(route.method);
  }
  return [...out].sort();
}

interface RouteMatch {
  route: Route;
  params: Record<string, string>;
}

/** Exact method and path match for path routes; pattern routes capture their named segments. */
export function matchRoute(method: string, pathname: string): RouteMatch | null {
  for (const route of ROUTES) {
    if (route.method !== method) continue;
    const pattern = 'pattern' in route ? route.pattern : undefined;
    if (pattern !== undefined) {
      const m = pattern.exec(pathname);
      if (m) return { route, params: { ...m.groups } };
    } else if (route.path === pathname) {
      return { route, params: {} };
    }
  }
  return null;
}
