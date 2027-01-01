import { ID_SEGMENT, pathParams } from './api/path-ids.js';
import { handleAgentsList, handleAgentTest, handleCancelAgentTest, handleSaveAgents, handleStartAgentTest } from './api/agents.js';
import { SERVER_RELEASE } from './core/server-release.js';
import { handleServerUpdate, handleRequestServerUpdate, handleCancelServerUpdate, handleRequestServerLook } from './api/server-updates.js';
import { PROJECT_ID_SEGMENT } from '@goondocks/myco-shared/member-protocol';
import { TELEMETRY_BODY_BYTES } from './core/telemetry-policy.js';
import { handleSessionInvocations } from './api/telemetry-invocations.js';
import { telemetryKeysOperation, issueTelemetryKeyOperation, rotateTelemetryKeyOperation, revokeTelemetryKeyOperation, forgetTelemetryKeyOperation } from './api/telemetry-keys.js';
import { handleSporeCurationUndo, handleUndoCuration } from './api/curation-undo.js';
import { handleCurationAnswer, handleCurationCoverage } from './api/curation.js';
import { MAX_REPOSITORY_REQUEST_BYTES } from '@goondocks/myco-shared/repository';
import { handleSetup } from './api/setup.js';
import { handleLegacyHistory } from './api/legacy-history.js';
import { handleDeleteOwnSessions, handleOwnDeletionPreview, handleOwnSessionCount } from './api/own-sessions.js';
import { LEGACY_HISTORY_PATH, OWN_SESSION_COUNT_PATH, PROJECT_BY_REMOTE_PATH, SERVER_UPDATE_CONSENT_PATH, CAPTURE_FOLDERS_PATH } from '@goondocks/myco-shared/member-protocol';
import { handleDeviceApprove, handleDeviceDeny, handleDevicePoll, handleDevicePreview, handleDeviceStart, handleRunnerDevicePoll, handleRunnerDeviceStart } from './api/device.js';
import { handleAgentWorkCheck, handleRenameRunner, handleRecredentialRunner, handleRequestRunnerUpdate, handlePauseRunner, handleResumeRunner, handleRemoveRunner, handleRunnerDeviceApprove, handleListRunners, handleRemovedRunners, handleRunnerContact, handleRunnerRotate } from './api/runners.js';
import {
  handleCredentialMemberRole, handleCredentialRoles, handleMemberOwnership, handleMemberOwnershipPreview, handleMemberOwnershipTransfer, handleMemberRawClaim, handleMemberRawClaimPreview,
  handleMemberRole, handleOwnership, handleOwnershipPreview, handleOwnershipTransfer, handleRawClaim, handleRawClaimPreview,
} from './api/ownership.js';
import { handleCancelRun } from './api/run-cancel.js';
import { handleRunnerRuns } from './api/runner-runs.js';
import { handleFinishedRuns, handleRunHours } from './api/runs-page.js';
import { publicOperation, telemetryIngest, type AccountOperation, type EnrollmentOperation, type ProtocolOperation, type PublicOperation, type RunControlOperation, type RunnerOperation, type SessionOperation, type SignInOperation, type TelemetryOperation } from './auth/operation-handler.js';
import type { AuthorizationDeclaration } from './auth/authorization.js';
import type { RawResource } from './core/raw-resources.js';
import { handleProcessedBody } from './api/processed.js';
import { handleReleaseProvenance, handleRequestReleaseCheck, handleSaveReleaseProvenance } from './api/release-provenance.js';
import { handleApproveGitHubAccount, handleConnectByRemote, handleGitHubApp, handleGitHubAppInstallations, handleGitHubAppRepositories, handleRemoteProjects, handleWithdrawGitHubAccount } from './api/github-app.js';
import { handleGitHubAppInstalled } from './api/github-app-installed.js';
import { GITHUB_APP_INSTALLED_PATH } from '@goondocks/myco-shared/github-app-setup';
import { handleConnectRepositoryRemote, handleProjectRepositories, handleRepository, handleRepositoryRemote, handleSaveRepository, handleRemoveRepository } from './api/repositories.js';
import { handleProjectMap } from './api/canopy.js';
import { handlePlugins, handleRemovePlugin, handleSavePlugin } from './api/plugins.js';
import { handleMachineSettings, handleSetMachineSetting } from './api/machine-settings.js';
import { handleMachine, handleMachineActivity, handleMachines, handleRenameMachine, handleStopMachine } from './api/machines.js';
import { handleConnectUncaptured, handleDismissUncaptured, handleListUncaptured, handleRestoreUncaptured } from './api/uncaptured.js';
import { handleLink, handleLogout, handleMe } from './api/identity.js';
import { handleLinkGithub } from './auth/members.js';
import { handleCallback, handleLogin } from './auth/owner/routes.js';
import { handleArchiveProject, handleCreateProject, handleProjectRemoval, handleProjects, handleRemoveProject, handleUnarchiveProject, handleRenameProject } from './api/projects.js';
import { handleMemberStatus, handleStatus } from './api/status.js';
import { handleCreateMemberProject, handleMemberProjectByRemote, handleMemberProjectList, handleReportUncaptured, handleUncapturedState, handleResolveMemberProject } from './api/member-projects.js';
import { handleProvisionedHarnessReport } from './api/harness-health.js';
import { handleDiagnostics } from './api/diagnostics.js';
import { answerDecisionOperation, compareDecisionsOperation, decisionsOperation, decisionStateOperation } from './api/decision-models.js';
import { projectSearchOperation, acrossSearchOperation } from './api/search.js';
import { handleAddSearchQuestion, handlePlanAnswerSections, handleRemoveSearchQuestion, handleRequestSearchCheck, handleSearchCheck } from './api/search-check.js';
import { handleWake } from './api/wake.js';
import { handleStorageCleanup,handleSetStorageCleanup } from './api/storage-cleanup.js';
import { handleMaintenanceStatus, handleRunMaintenance } from './api/maintenance.js';
import { handleSetTitlingBackfill, handleTitlingBackfill } from './api/titling-backfill.js';
import { handleRereadJob, handleRereadTranscripts } from './api/transcript-reread.js';
import {
  handleDeleteSecret, handleProjectCapabilities, handleSecrets, handleSetProjectCapability,
  handleMemberSettings, handleEnableServerUpdates, handleSetCaptureFolders, handleRepairTaskDocument, handleResetSetting, handleChooseQuickJobs, handleSetEmbedding, handlePassedOverSources, handleEmbeddingSwitch, handleStartEmbeddingSwitch, handleEstimateEmbeddingSwitch, handleCancelEmbeddingSwitch, handleResumeEmbeddingSwitch, handleSetSecret, handleSetSetting, handleSetTaskTier, handleSettings,
} from './api/settings.js';
import { handleForgetUnsettledExport, handleRecoveryExportStatus, handleStartRecoveryExport } from './api/recovery.js';
import { handleBlobRead, handleBlobUpload } from './api/blobs.js';
import { handleGetSpore, handleListSpores, handleResolveSpore, handleSaveSpore } from './api/spores.js';
import { sporeEraseOperation } from './api/spore-erase.js';
import { handleRestoreSpore, handleRetireSpore } from './api/spore-retirement.js';
import { handlePromptContext, handleSessionContext, handleDiscardContext } from './api/recall.js';
import {
  handleProjectReleaseStates, handleProjectSpore, handleProjectSpores,
} from './api/intelligence.js';
import {
  handleClaimRun, handleEmbeddingStep, handleRegisterAgent, handleWriteReport, handleUpdateRun,
} from './api/runs.js';
import {
  handleCredentialActivity, handleCredentials, handleInvitations, handleIssueMemberLink, handleMembers, handleMintInvitation, handleRenameMember,
  handleRevokeCredential, handleRevokeInvitation, handleRevokeMember, handleSharing,
} from './api/access.js';
import { handleAddProjectMember, handleLeaveProject, handleOwnMemberships, handleRemoveProjectMember, handleCredentialAddProjectMember, handleDismissPlacement, handleMemberships, handlePlacement, handleProjectMembers, handleUnresolvedPlacements } from './api/memberships.js';
import { handleGrants, handleMintGrant, handleRevokeGrant, handleRotateGrant } from './api/grants.js';
import { CHILD_SEGMENTS, handleSessionDeletion, handleEndSession, handleProjectActivity, handleProjectSessions, handleSession, handleSessionChildren, handleSessionCommits, handleSessionArtifacts, handleSessionFamily, handleSessionTurn, handleSessionTurnToolCalls, handleSessionFiles, handleSessionTurns, handleSetPlanStatus, handleTitleSession, handleTombstoneSession, handleTranscript } from './api/sessions.js';
import { handleProjectRun, handleProjectRunCalls, handleProjectRunSteps, handleProjectRuns } from './api/agent-runs.js';
import { handleProjectPlan, handleProjectPlans } from './api/plans.js';
import { handleKpis } from './api/kpis.js';
import { handlePlansAcross, handleSessionsAcross, handleSporesAcross } from './api/lists-all.js';
import { handleTaskDescriptions, handleTaskNames, handleTaskStartPreview } from './api/task-descriptions.js';
import { handlePresence, handleWork, handleWorkNow } from './api/work.js';
import { handleDecideOwnSignal, handleDecideSignal, handleOwnSignalDecisions, handleOwnSignals, handleSignalDecisions, handleSignals, handleUndoDecision, handleUndoOwnDecision } from './api/signals.js';
import { storageOperation } from './api/storage-report.js';
import { MAX_BLOB_BYTES, MEMBER_ID_SEGMENT } from './constants.js';
import { handleJoin, handleReadInvitation } from './api/join.js';
import { handleRefresh } from './auth/refresh.js';
import { handleMemberCredentialRevoke } from './api/credential-revoke.js';
import { handleHarnessDispatch } from './api/harness.js';
import { handleEvents } from './api/events.js';
import { handleImportPlan } from './api/import.js';
import { handleMcp } from './mcp/http.js';
import { handleWorkerClaim, handleWorkerEnd, handleWorkerHandBack, handleWorkerLease, handleWorkerModels, handleWorkerRepository, handleWorkerSteps, handleWorkerTest } from './api/worker.js';

/**
 * Who a dashboard session route admits, as the route table states it. The route's authorization decides each request, and a
 * test holds every statement here to what the server answers:
 * - `admin`: a linked member whose role is admin. Every route that writes Deployment-wide state, or reads
 *   secrets, backups, maintenance or membership, is one.
 * - `member`: any linked member. A route that answers a member's own resources scopes itself to them
 *   inside its handler, as a credential revocation does.
 * - `account`: a signed-in GitHub account whether or not a member is linked to it: the two routes that
 *   link one, and the sign-out, so an account no member is linked to any longer can still clear its cookie.
 * The pipeline reads `account` alone, to serve those routes ahead of membership.
 */
type SessionAuthority = 'admin' | 'member' | 'account';

/** The key a member route answers under: `{<shape>: true|false, …}` on every outcome after authentication, refusals and 503s included. */
export type Shape = 'persisted' | 'stored' | 'refreshed' | 'answered';

/** `capture: false` marks a member route that is not a member's capture: it is answered on an archived Project, where a capture route is refused. Absent, the route is capture. No route, capture or not, is refused for the bytes a credential has stored. `scope: 'credential'` marks a route answered on the presented credential alone: no Project is read from the request or resolved, whatever header it carries. Only such a route may declare `admitsLapsed: true`, the credential routes where a credential past its own expiry still authenticates — refresh decides against the lineage ceiling, and self-revocation ends its authority; every other route refuses an expired credential. `mintsAuthority: true` marks a member route whose answer is an authority that can outlive the presented credential — a successor token, a person's place in a Project, a key that links a GitHub account and so opens the dashboard's session routes, where invitations, runtimes and grants are minted; a credential its issuer minted not to rotate is refused on every such route. */
export type Route = { authorization: AuthorizationDeclaration & { transport: 'http' } } & (
  | { method: string; path: string; auth: 'public'; bodyMode: 'none'; handler: PublicOperation }
  | { method: string; path: string; auth: 'member'; bodyMode: 'json'; shape: 'persisted'; capture: false; mintsAuthority?: never; handler: RunControlOperation; legacyRunRoute: true }
  | { method: 'POST'; path: '/mcp'; pattern?: never; auth: 'member'; bodyMode: 'json'; shape: 'answered'; capture: false; mintsAuthority?: never; protocol: ProtocolOperation; handler?: never; legacyRunRoute?: never }
  | { method: string; path: string; auth: 'member'; bodyMode: 'json'; shape: 'persisted'; capture?: false; mintsAuthority?: true; handler: SessionOperation; legacyRunRoute?: never }
  | { method: string; path: string; pattern?: RegExp; auth: 'member'; bodyMode: 'json'; shape: 'refreshed' | 'persisted'; capture: false; scope: 'credential'; admitsLapsed?: true; mintsAuthority?: true; credential: SessionOperation; handler?: never; legacyRunRoute?: never }
  | { method: string; path: string; pattern?: RegExp; auth: 'member'; bodyMode: 'json'; shape: 'persisted'; capture: false; scope: 'deployment'; maxBodyBytes?: number; mintsAuthority?: true; deployment: RunnerOperation; handler?: never; legacyRunRoute?: never }
  | { method: string; path: string; pattern: RegExp; auth: 'member'; bodyMode: 'stream'; shape: 'stored'; capture?: boolean; maxBodyBytes: number; handler: SessionOperation; legacyRunRoute?: true }
  | { method: string; path: string; auth: 'telemetry'; bodyMode: 'json'; maxBodyBytes: number; handler: TelemetryOperation }
  | { method: string; path: string; auth: 'auth'; unconfiguredSignIn?: 'json' | 'browser'; handler: SignInOperation }
  | { method: string; path: string; auth: 'enroll'; subject?: 'runner-registration'; handler: EnrollmentOperation }
  | { method: string; path: string; auth: 'runner'; bodyMode: 'json'; shape: 'persisted'; admitsLapsed?: true; runner: RunnerOperation }
  | { method: string; path: string; pattern?: RegExp; auth: 'session'; authority: Exclude<SessionAuthority, 'account'>; raw?: RawResource['kind']; maxBodyBytes?: number; handler: SessionOperation }
  | { method: string; path: string; pattern?: RegExp; auth: 'session'; authority: 'account'; unconfiguredSignIn?: 'json' | 'browser'; handler: AccountOperation });

const health = publicOperation(() => Response.json({ ok: true, release: SERVER_RELEASE },
  { headers: { 'cache-control': 'no-store' } }));

type ProjectPath = `${string}{projectId}${string}`;
export type CheckedRoute<R> = R extends { path: ProjectPath } ? R & { authorization: { source: { kind: 'path'; parameter?: never } } }
  : R extends { path: `/api/telemetry/keys/{keyId}${string}` } ? R & { authorization: { source: { kind: 'path'; parameter: 'keyId' } } } : R;

const ROUTE_DECLARATIONS = [
  ...(['/v1/traces', '/v1/logs', '/v1/metrics'] as const).map(path => ({ authorization: telemetryIngest.declaration, method: 'POST', path, auth: 'telemetry' as const, bodyMode: 'json' as const, maxBodyBytes: TELEMETRY_BODY_BYTES, handler: telemetryIngest })),
  { authorization: telemetryKeysOperation.declaration, method: 'GET', path: '/api/telemetry/keys', auth: 'session', authority: 'admin', handler: telemetryKeysOperation },
  { authorization: issueTelemetryKeyOperation.declaration, method: 'POST', path: '/api/telemetry/keys', auth: 'session', authority: 'admin', handler: issueTelemetryKeyOperation },
  { authorization: forgetTelemetryKeyOperation.declaration, method: 'DELETE', path: '/api/telemetry/keys/{keyId}', pattern: /^\/api\/telemetry\/keys\/(?<keyId>[A-Za-z0-9_-]{1,64})$/, auth: 'session', authority: 'admin', handler: forgetTelemetryKeyOperation },
  { authorization: revokeTelemetryKeyOperation.declaration, method: 'POST', path: '/api/telemetry/keys/{keyId}/revoke', pattern: /^\/api\/telemetry\/keys\/(?<keyId>[A-Za-z0-9_-]{1,64})\/revoke$/, auth: 'session', authority: 'admin', handler: revokeTelemetryKeyOperation },
  { authorization: rotateTelemetryKeyOperation.declaration, method: 'POST', path: '/api/telemetry/keys/{keyId}/rotate', pattern: /^\/api\/telemetry\/keys\/(?<keyId>[A-Za-z0-9_-]{1,64})\/rotate$/, auth: 'session', authority: 'admin', handler: rotateTelemetryKeyOperation },
  { authorization: handleDeviceStart.declaration, method: 'POST', path: '/auth/device/start', auth: 'enroll', handler: handleDeviceStart },
  { authorization: handleDevicePoll.declaration, method: 'POST', path: '/auth/device/poll', auth: 'enroll', handler: handleDevicePoll },
  { authorization: handleDevicePreview.declaration, method: 'POST', path: '/api/device/preview', auth: 'session', authority: 'member', handler: handleDevicePreview },
  { authorization: handleDeviceApprove.declaration, method: 'POST', path: '/api/device/approve', auth: 'session', authority: 'member', handler: handleDeviceApprove },
  { authorization: handleDeviceDeny.declaration, method: 'POST', path: '/api/device/deny', auth: 'session', authority: 'member', handler: handleDeviceDeny },
  { authorization: handleRunnerDeviceApprove.declaration, method: 'POST', path: '/api/device/approve-runner', auth: 'session', authority: 'admin', handler: handleRunnerDeviceApprove },
  { authorization: handleRunnerDeviceStart.declaration, method: 'POST', path: '/auth/runner/start', auth: 'enroll', subject: 'runner-registration', handler: handleRunnerDeviceStart },
  { authorization: handleRunnerDevicePoll.declaration, method: 'POST', path: '/auth/runner/poll', auth: 'enroll', subject: 'runner-registration', handler: handleRunnerDevicePoll },
  { authorization: handleRunnerContact.declaration, method: 'POST', path: '/runners/contact', auth: 'runner', bodyMode: 'json', shape: 'persisted', runner: handleRunnerContact },
  { authorization: handleRunnerRotate.declaration, method: 'POST', path: '/runners/rotate', auth: 'runner', bodyMode: 'json', shape: 'persisted', admitsLapsed: true, runner: handleRunnerRotate },
  { authorization: handleListRunners.declaration, method: 'GET', path: '/api/runners', auth: 'session', authority: 'member', handler: handleListRunners },
  { authorization: handleRemovedRunners.declaration, method: 'GET', path: '/api/runners/removed', auth: 'session', authority: 'member', handler: handleRemovedRunners },
  { authorization: handleAgentWorkCheck.declaration, method: 'GET', path: '/api/runners/check', auth: 'session', authority: 'admin', handler: handleAgentWorkCheck },
  { authorization: handleRunnerRuns.declaration, method: 'GET', path: '/api/runners/{runnerId}/runs',
    pattern: /^\/api\/runners\/(?<runnerId>[A-Za-z0-9._-]{1,64})\/runs$/, auth: 'session', authority: 'member', handler: handleRunnerRuns },
  { authorization: handleRequestRunnerUpdate.declaration, method: 'POST', path: '/api/runners/{runnerId}/update',
    pattern: /^\/api\/runners\/(?<runnerId>[A-Za-z0-9._-]{1,64})\/update$/, auth: 'session', authority: 'admin', handler: handleRequestRunnerUpdate },
  ...([['rename', handleRenameRunner], ['recredential', handleRecredentialRunner],
    ['pause', handlePauseRunner], ['resume', handleResumeRunner], ['remove', handleRemoveRunner]] as const).map(([action, handler]) => ({
    authorization: handler.declaration, method: 'POST', path: `/api/runners/{runnerId}/${action}`,
    pattern: new RegExp(`^/api/runners/(?<runnerId>[A-Za-z0-9._-]{1,64})/${action}$`), auth: 'session', authority: 'admin', handler,
  } as const)),
  { authorization: handleCancelRun.declaration, method: 'POST', path: '/api/projects/{projectId}/runs/{runId}/cancel', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/runs/(?<runId>${ID_SEGMENT})/cancel$`), auth: 'session', authority: 'member', handler: handleCancelRun },
  { authorization: handleProjectMap.declaration, method: 'GET', path: '/api/projects/{projectId}/canopy-map', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/canopy-map$`), auth: 'session', authority: 'member', handler: handleProjectMap },
  { authorization: projectSearchOperation.declaration, method: 'GET', path: '/api/projects/{projectId}/search', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/search$`), auth: 'session', authority: 'member', handler: projectSearchOperation },
  { authorization: handleSearchCheck.declaration, method: 'GET', path: '/api/projects/{projectId}/search-check', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/search-check$`), auth: 'session', authority: 'member', handler: handleSearchCheck },
  { authorization: handleRequestSearchCheck.declaration, method: 'POST', path: '/api/projects/{projectId}/search-check', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/search-check$`), auth: 'session', authority: 'member', handler: handleRequestSearchCheck },
  { authorization: handleAddSearchQuestion.declaration, method: 'POST', path: '/api/projects/{projectId}/search-check/questions', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/search-check/questions$`), auth: 'session', authority: 'member', handler: handleAddSearchQuestion },
  { authorization: handleRemoveSearchQuestion.declaration, method: 'DELETE', path: '/api/projects/{projectId}/search-check/questions/{id}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/search-check/questions/(?<id>${ID_SEGMENT})$`), auth: 'session', authority: 'member', handler: handleRemoveSearchQuestion },
  { authorization: handlePlanAnswerSections.declaration, method: 'GET', path: '/api/projects/{projectId}/search-check/plans/{planKey}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/search-check/plans/(?<planKey>${ID_SEGMENT})$`), auth: 'session', authority: 'member', handler: handlePlanAnswerSections },
  { authorization: health.declaration, method: 'GET', path: '/health', auth: 'public', bodyMode: 'none', handler: health },
  { authorization: handleHarnessDispatch.declaration, method: 'POST', path: '/api/harness/dispatch', auth: 'session', authority: 'member', handler: handleHarnessDispatch },
  { authorization: handleWake.declaration, method: 'POST', path: '/api/wake', auth: 'session', authority: 'admin', handler: handleWake },
  { authorization: handleStorageCleanup.declaration, method: 'GET', path: '/api/storage-cleanup', auth: 'session', authority: 'admin', handler: handleStorageCleanup },
  { authorization: handleSetStorageCleanup.declaration, method: 'PATCH', path: '/api/storage-cleanup', auth: 'session', authority: 'admin', handler: handleSetStorageCleanup },
  { authorization: storageOperation.declaration, method: 'GET', path: '/api/storage', auth: 'session', authority: 'admin', handler: storageOperation },
  { authorization: handleMaintenanceStatus.declaration, method: 'GET', path: '/api/maintenance', auth: 'session', authority: 'admin', handler: handleMaintenanceStatus },
  { authorization: handleRunMaintenance.declaration, method: 'POST', path: '/api/maintenance/{check}/run', pattern: /^\/api\/maintenance\/(?<check>[a-z]{1,32})\/run$/, auth: 'session', authority: 'admin', handler: handleRunMaintenance },
  { authorization: handleTitlingBackfill.declaration, method: 'GET', path: '/api/titling-backfill', auth: 'session', authority: 'admin', handler: handleTitlingBackfill },
  { authorization: handleSetTitlingBackfill.declaration, method: 'PUT', path: '/api/titling-backfill', auth: 'session', authority: 'admin', handler: handleSetTitlingBackfill },
  { authorization: handleRereadTranscripts.declaration, method: 'POST', path: '/api/transcripts/reread', auth: 'session', authority: 'admin', handler: handleRereadTranscripts },
  { authorization: handleRereadJob.declaration, method: 'GET', path: '/api/transcripts/reread/{jobId}', pattern: new RegExp(`^/api/transcripts/reread/(?<jobId>${ID_SEGMENT})$`), auth: 'session', authority: 'admin', handler: handleRereadJob },
  { authorization: handleEvents.declaration, method: 'POST', path: '/events', auth: 'member', bodyMode: 'json', shape: 'persisted', handler: handleEvents },
  { authorization: handleBlobUpload.declaration, method: 'POST', path: '/blobs/{sha256}', pattern: /^\/blobs\/(?<key>[0-9a-f]{64})$/, auth: 'member', bodyMode: 'stream', shape: 'stored', maxBodyBytes: MAX_BLOB_BYTES, handler: handleBlobUpload },
  { authorization: handleRefresh.declaration, method: 'POST', path: '/tokens/refresh', auth: 'member', bodyMode: 'json', shape: 'refreshed', capture: false, scope: 'credential', admitsLapsed: true, mintsAuthority: true, credential: handleRefresh },
  { authorization: handleMemberCredentialRevoke.declaration, method: 'POST', path: '/members/credential/revoke', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', admitsLapsed: true, credential: handleMemberCredentialRevoke },
  // #1148 — bounded import and backfill
  { authorization: handleImportPlan.declaration, method: 'POST', path: '/import/plan', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleImportPlan },
  { authorization: handleLegacyHistory.declaration, method: 'POST', path: LEGACY_HISTORY_PATH, auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleLegacyHistory },
  { authorization: handleOwnSessionCount.declaration, method: 'POST', path: OWN_SESSION_COUNT_PATH, auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleOwnSessionCount },
  // The retained runtime channel binds every operation to its dispatch credential,
  // Project, lifecycle and task capability at the pipeline. It is not member capture.
  { authorization: handleClaimRun.declaration, method: 'POST', path: '/runs/claim', auth: 'member', legacyRunRoute: true, bodyMode: 'json', shape: 'persisted', capture: false, handler: handleClaimRun },
  { authorization: handleUpdateRun.declaration, method: 'POST', path: '/runs/update', auth: 'member', legacyRunRoute: true, bodyMode: 'json', shape: 'persisted', capture: false, handler: handleUpdateRun },
  { authorization: handleWriteReport.declaration, method: 'POST', path: '/runs/report', auth: 'member', legacyRunRoute: true, bodyMode: 'json', shape: 'persisted', capture: false, handler: handleWriteReport },
  { authorization: handleEmbeddingStep.declaration, method: 'POST', path: '/runs/embedding-step', auth: 'member', legacyRunRoute: true, bodyMode: 'json', shape: 'persisted', capture: false, handler: handleEmbeddingStep },
  { authorization: handleSaveSpore.declaration, method: 'POST', path: '/spores/save', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleSaveSpore },
  { authorization: handleListSpores.declaration, method: 'POST', path: '/spores/list', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleListSpores },
  { authorization: handleGetSpore.declaration, method: 'POST', path: '/spores/get', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleGetSpore },
  { authorization: handleResolveSpore.declaration, method: 'POST', path: '/spores/resolve', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleResolveSpore },
  // What a prompt is served: the plan nudge and the session's unseen spores.
  // `capture: false`: this route answers a read of the Project's own intelligence.
  { authorization: handleDiscardContext.declaration, method: 'POST', path: '/context/discard', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleDiscardContext },
  { authorization: handlePromptContext.declaration, method: 'POST', path: '/context/prompt', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handlePromptContext },
  // What a starting session or a starting subagent is served: the Project's
  // instructions.
  { authorization: handleSessionContext.declaration, method: 'POST', path: '/context/session', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, handler: handleSessionContext },
  // The tool surface: the seven MCP tools over the Deployment for a member, the
  // read-only six for an External Agent grant, answered as JSON-RPC. `answered`
  // is its refusal shape — an error envelope, at 400 or 503.
  // #1151 — worker mode. Deployment-scoped: a worker claims from one queue
  // across every Project, so it names none and the pipeline resolves none. Only
  // an administrator is admitted: a claim answers with a minted run credential
  // and the Deployment's own harness credential.
  { authorization: handleWorkerClaim.declaration, method: 'POST', path: '/worker/claim', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'deployment', deployment: handleWorkerClaim },
  { authorization: handleWorkerTest.declaration, method: 'POST', path: '/worker/agent-tests/{testId}', pattern: /^\/worker\/agent-tests\/(?<testId>[A-Za-z0-9._-]{1,64})$/, auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'deployment', deployment: handleWorkerTest },
  { authorization: handleWorkerLease.declaration, method: 'POST', path: '/worker/lease', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'deployment', deployment: handleWorkerLease },
  { authorization: handleWorkerEnd.declaration, method: 'POST', path: '/worker/end', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'deployment', deployment: handleWorkerEnd },
  { authorization: handleWorkerHandBack.declaration, method: 'POST', path: '/worker/hand-back', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'deployment', deployment: handleWorkerHandBack },
  { authorization: handleWorkerSteps.declaration, method: 'POST', path: '/worker/steps', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'deployment', deployment: handleWorkerSteps },
  { authorization: handleWorkerRepository.declaration, method: 'POST', path: '/worker/repository', maxBodyBytes: MAX_REPOSITORY_REQUEST_BYTES, auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'deployment', deployment: handleWorkerRepository },
  { authorization: handleWorkerModels.declaration, method: 'POST', path: '/worker/models', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'deployment', deployment: handleWorkerModels },
  { authorization: handleMcp.declaration, method: 'POST', path: '/mcp', auth: 'member', bodyMode: 'json', shape: 'answered', capture: false, protocol: handleMcp },
  { authorization: handleReadInvitation.declaration, method: 'POST', path: '/members/invitation', auth: 'enroll', handler: handleReadInvitation },
  { authorization: handleJoin.declaration, method: 'POST', path: '/members/join', auth: 'enroll', handler: handleJoin },
  { authorization: handleLinkGithub.declaration, method: 'POST', path: '/members/link-github', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', mintsAuthority: true, credential: handleLinkGithub },
  // Deployment Settings as a member's CLI reads them: Deployment-wide, so no Project is read or created; writes stay on the dashboard's admin routes.
  { authorization: handleCreateMemberProject.declaration, method: 'POST', path: '/members/projects', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleCreateMemberProject },
  { authorization: handleResolveMemberProject.declaration, method: 'POST', path: '/members/projects/resolve', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleResolveMemberProject },
  { authorization: handleReportUncaptured.declaration, method: 'POST', path: '/members/uncaptured', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleReportUncaptured },
  { authorization: handleUncapturedState.declaration, method: 'POST', path: '/members/uncaptured/state', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleUncapturedState },
  { authorization: handleProvisionedHarnessReport.declaration, method: 'POST', path: '/members/harnesses/report', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleProvisionedHarnessReport },
  { authorization: handleMemberProjectList.declaration, method: 'POST', path: '/members/projects/list', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleMemberProjectList },
  { authorization: handleMemberProjectByRemote.declaration, method: 'POST', path: PROJECT_BY_REMOTE_PATH, auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleMemberProjectByRemote },
  { authorization: handleMemberSettings.declaration, method: 'POST', path: '/members/settings', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleMemberSettings },
  { authorization: handleEnableServerUpdates.declaration, method: 'POST', path: SERVER_UPDATE_CONSENT_PATH, auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleEnableServerUpdates },
  { authorization: handleSetCaptureFolders.declaration, method: 'POST', path: CAPTURE_FOLDERS_PATH, auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleSetCaptureFolders },
  // Deployment health as a member's `myco stats` reads it: Deployment-wide facts, the credential's own stored bytes and the transcript retention window, so no Project is read or created.
  { authorization: handleMemberStatus.declaration, method: 'POST', path: '/members/status', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleMemberStatus },
  { authorization: handleMemberRawClaimPreview.declaration, method: 'GET', path: '/members/raw-claims', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleMemberRawClaimPreview },
  { authorization: handleMemberRawClaim.declaration, method: 'POST', path: '/members/raw-claims', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleMemberRawClaim },
  { authorization: handleMemberOwnershipPreview.declaration, method: 'GET', path: '/members/ownership', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleMemberOwnershipPreview },
  { authorization: handleMemberOwnership.declaration, method: 'POST', path: '/members/ownership', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', mintsAuthority: true, credential: handleMemberOwnership },
  { authorization: handleMemberOwnershipTransfer.declaration, method: 'POST', path: '/members/ownership/transfer', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', mintsAuthority: true, credential: handleMemberOwnershipTransfer },
  { authorization: handleCredentialRoles.declaration, method: 'GET', path: '/members/roles', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', credential: handleCredentialRoles },
  { authorization: handleCredentialMemberRole.declaration, method: 'POST', path: '/members/roles', auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', mintsAuthority: true, credential: handleCredentialMemberRole },
  { authorization: handleCredentialAddProjectMember.declaration, method: 'PUT', path: '/members/projects/{projectId}/members/{memberId}', pattern: new RegExp(`^/members/projects/(?<projectId>${PROJECT_ID_SEGMENT})/members/(?<memberId>${MEMBER_ID_SEGMENT})$`), auth: 'member', bodyMode: 'json', shape: 'persisted', capture: false, scope: 'credential', mintsAuthority: true, credential: handleCredentialAddProjectMember },
  { authorization: handleAddProjectMember.declaration, method: 'PUT', path: '/api/projects/{projectId}/members/{memberId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/members/(?<memberId>${MEMBER_ID_SEGMENT})$`), auth: 'session', authority: 'admin', handler: handleAddProjectMember },
  { authorization: handleRemoveProjectMember.declaration, method: 'DELETE', path: '/api/projects/{projectId}/members/{memberId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/members/(?<memberId>${MEMBER_ID_SEGMENT})$`), auth: 'session', authority: 'admin', handler: handleRemoveProjectMember },
  { authorization: handleLeaveProject.declaration, method: 'DELETE', path: '/api/projects/{projectId}/membership', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/membership$`), auth: 'session', authority: 'member', handler: handleLeaveProject },
  { authorization: handleOwnMemberships.declaration, method: 'GET', path: '/api/memberships/mine', auth: 'session', authority: 'member', handler: handleOwnMemberships },
  { authorization: handleProjectMembers.declaration, method: 'GET', path: '/api/projects/{projectId}/members', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/members$`), auth: 'session', authority: 'admin', handler: handleProjectMembers },
  { authorization: handleMemberships.declaration, method: 'GET', path: '/api/memberships', auth: 'session', authority: 'admin', handler: handleMemberships },
  { authorization: handlePlacement.declaration, method: 'GET', path: '/api/placement', auth: 'session', authority: 'admin', handler: handlePlacement },
  { authorization: handleUnresolvedPlacements.declaration, method: 'GET', path: '/api/placement/unresolved', auth: 'session', authority: 'admin', handler: handleUnresolvedPlacements },
  { authorization: handleDismissPlacement.declaration, method: 'POST', path: '/api/placement/dismiss', auth: 'session', authority: 'admin', handler: handleDismissPlacement },
  { authorization: handleOwnershipTransfer.declaration, method: 'POST', path: '/api/ownership/transfer', auth: 'session', authority: 'admin', handler: handleOwnershipTransfer },
  { authorization: handleMemberRole.declaration, method: 'POST', path: '/api/members/{memberId}/role', pattern: new RegExp(`^/api/members/(?<memberId>${MEMBER_ID_SEGMENT})/role$`), auth: 'session', authority: 'admin', handler: handleMemberRole },
  { authorization: handleRawClaimPreview.declaration, method: 'GET', path: '/api/raw-claims', auth: 'session', authority: 'admin', handler: handleRawClaimPreview },
  { authorization: handleRawClaim.declaration, method: 'POST', path: '/api/raw-claims', auth: 'session', authority: 'admin', handler: handleRawClaim },
  { authorization: handleOwnershipPreview.declaration, method: 'GET', path: '/api/ownership', auth: 'session', authority: 'admin', handler: handleOwnershipPreview },
  { authorization: handleOwnership.declaration, method: 'POST', path: '/api/ownership', auth: 'session', authority: 'admin', handler: handleOwnership },
  { authorization: handleMe.declaration, method: 'GET', path: '/auth/me', auth: 'session', authority: 'account', unconfiguredSignIn: 'json', handler: handleMe },
  { authorization: handleLink.declaration, method: 'POST', path: '/auth/link', auth: 'session', authority: 'account', handler: handleLink },
  { authorization: handleServerUpdate.declaration, method: 'GET', path: '/api/server/update', auth: 'session', authority: 'admin', handler: handleServerUpdate },
  { authorization: handleRequestServerUpdate.declaration, method: 'POST', path: '/api/server/update', auth: 'session', authority: 'admin', handler: handleRequestServerUpdate },
  { authorization: handleRequestServerLook.declaration, method: 'POST', path: '/api/server/update/look', auth: 'session', authority: 'admin', handler: handleRequestServerLook },
  { authorization: handleCancelServerUpdate.declaration, method: 'POST', path: '/api/server/update/cancel', auth: 'session', authority: 'admin', handler: handleCancelServerUpdate },
  { authorization: handleStatus.declaration, method: 'GET', path: '/api/status', auth: 'session', authority: 'member', handler: handleStatus },
  { authorization: handleDiagnostics.declaration, method: 'GET', path: '/api/diagnostics', auth: 'session', authority: 'admin', handler: handleDiagnostics },
  { authorization: handleProjects.declaration, method: 'GET', path: '/api/projects', auth: 'session', authority: 'member', handler: handleProjects },
  { authorization: handleCreateProject.declaration, method: 'POST', path: '/api/projects', auth: 'session', authority: 'member', handler: handleCreateProject },
  { authorization: handleArchiveProject.declaration, method: 'POST', path: '/api/projects/{projectId}/archive', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/archive$`), auth: 'session', authority: 'admin', handler: handleArchiveProject },
  { authorization: handleUnarchiveProject.declaration, method: 'POST', path: '/api/projects/{projectId}/unarchive', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/unarchive$`), auth: 'session', authority: 'admin', handler: handleUnarchiveProject },
  { authorization: handleProjectRemoval.declaration, method: 'GET', path: '/api/projects/{projectId}/removal', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/removal$`), auth: 'session', authority: 'admin', handler: handleProjectRemoval },
  { authorization: handleRemoveProject.declaration, method: 'DELETE', path: '/api/projects/{projectId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})$`), auth: 'session', authority: 'admin', handler: handleRemoveProject },
  { authorization: handleRenameProject.declaration, method: 'PATCH', path: '/api/projects/{projectId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})$`), auth: 'session', authority: 'admin', handler: handleRenameProject },
  { authorization: handleProjectActivity.declaration, method: 'GET', path: '/api/projects/{projectId}/activity', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/activity$`), auth: 'session', authority: 'member', handler: handleProjectActivity },
  { authorization: handleProjectSessions.declaration, method: 'GET', path: '/api/projects/{projectId}/sessions', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions$`), auth: 'session', authority: 'member', handler: handleProjectSessions },
  { authorization: handleSession.declaration, method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})$`), auth: 'session', authority: 'member', handler: handleSession },
  { authorization: handleSessionChildren.declaration, method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/{child}', pattern: new RegExp(String.raw`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/(?<child>${CHILD_SEGMENTS.join('|')})$`), auth: 'session', authority: 'member', handler: handleSessionChildren },
  { authorization: handleSessionCommits.declaration, method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/commits', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/commits$`), auth: 'session', authority: 'member', handler: handleSessionCommits },
  { authorization: handleSessionArtifacts.declaration, method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/artifacts', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/artifacts$`), auth: 'session', authority: 'member', handler: handleSessionArtifacts },
  { authorization: handleSessionFamily.declaration, method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/family', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/family$`), auth: 'session', authority: 'member', handler: handleSessionFamily },
  { authorization: handleSessionInvocations.declaration, method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/invocations', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/invocations$`), auth: 'session', authority: 'member', handler: handleSessionInvocations },
  { authorization: handleTranscript.declaration, method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/transcript', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/transcript$`), auth: 'session', authority: 'member', raw: 'transcript', handler: handleTranscript },
  { authorization: handleSetPlanStatus.declaration, method: 'POST', path: '/api/projects/{projectId}/sessions/{sessionId}/plans/{planKey}/status', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/plans/(?<planKey>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/status$`), auth: 'session', authority: 'member', handler: handleSetPlanStatus },
  { authorization: handleTitleSession.declaration, method: 'POST', path: '/api/projects/{projectId}/sessions/{sessionId}/title', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/title$`), auth: 'session', authority: 'admin', handler: handleTitleSession },
  // #1147 — transcript-first ingest
  { authorization: handleTombstoneSession.declaration, method: 'POST', path: '/api/projects/{projectId}/sessions/{sessionId}/tombstone', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/tombstone$`), auth: 'session', authority: 'member', handler: handleTombstoneSession },
  { authorization: handleOwnDeletionPreview.declaration, method: 'GET', path: '/api/projects/{projectId}/own-sessions/deletion', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/own-sessions/deletion$`), auth: 'session', authority: 'member', handler: handleOwnDeletionPreview },
  { authorization: handleDeleteOwnSessions.declaration, method: 'POST', path: '/api/projects/{projectId}/own-sessions/deletion', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/own-sessions/deletion$`), auth: 'session', authority: 'member', handler: handleDeleteOwnSessions },
  { authorization: handleSessionDeletion.declaration, method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/deletion', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/deletion$`), auth: 'session', authority: 'admin', handler: handleSessionDeletion },
  { authorization: handleEndSession.declaration, method: 'POST', path: '/api/projects/{projectId}/sessions/{sessionId}/end', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/end$`), auth: 'session', authority: 'admin', handler: handleEndSession },
  // A session as turns: the list, one turn's body, and one turn's tool calls. A prompt id is member-minted under the envelope's id grammar.
  { authorization: handleSessionFiles.declaration, method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/files', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/files$`), auth: 'session', authority: 'member', handler: handleSessionFiles },
  { authorization: handleSessionTurns.declaration, method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/turns', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/turns$`), auth: 'session', authority: 'member', handler: handleSessionTurns },
  { authorization: handleSessionTurn.declaration, method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/turns/{promptId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/turns/(?<promptId>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`), auth: 'session', authority: 'member', handler: handleSessionTurn },
  { authorization: handleSessionTurnToolCalls.declaration, method: 'GET', path: '/api/projects/{projectId}/sessions/{sessionId}/turns/{promptId}/tool-calls', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/sessions/(?<sessionId>${ID_SEGMENT})/turns/(?<promptId>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/tool-calls$`), auth: 'session', authority: 'member', handler: handleSessionTurnToolCalls },
  { authorization: handleProcessedBody.declaration, method: 'GET', path: '/api/projects/{projectId}/processed/{kind}/{id}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/processed/(?<kind>prompt|response|plan|tool-input|tool-output|attachment)/(?<id>${ID_SEGMENT})$`), auth: 'session', authority: 'member', handler: handleProcessedBody },
  { authorization: handleBlobRead.declaration, method: 'GET', path: '/api/projects/{projectId}/blobs/{key}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/blobs/(?<key>[0-9a-f]{64})$`), auth: 'session', authority: 'member', raw: 'blob', handler: handleBlobRead },
  { authorization: handleMembers.declaration, method: 'GET', path: '/api/members', auth: 'session', authority: 'member', handler: handleMembers },
  { authorization: handleRevokeMember.declaration, method: 'POST', path: '/api/members/{memberId}/revoke', pattern: new RegExp(`^\\/api\\/members\\/(?<memberId>${MEMBER_ID_SEGMENT})\\/revoke$`), auth: 'session', authority: 'admin', handler: handleRevokeMember },
  { authorization: handleRenameMember.declaration, method: 'PATCH', path: '/api/members/{memberId}', pattern: new RegExp(`^/api/members/(?<memberId>${MEMBER_ID_SEGMENT})$`), auth: 'session', authority: 'admin', handler: handleRenameMember },
  { authorization: handleIssueMemberLink.declaration, method: 'POST', path: '/api/members/{memberId}/link-github', pattern: new RegExp(`^\\/api\\/members\\/(?<memberId>${MEMBER_ID_SEGMENT})\\/link-github$`), auth: 'session', authority: 'admin', handler: handleIssueMemberLink },
  { authorization: handleInvitations.declaration, method: 'GET', path: '/api/enrollment', auth: 'session', authority: 'admin', handler: handleInvitations },
  { authorization: handleMintInvitation.declaration, method: 'POST', path: '/api/enrollment', auth: 'session', authority: 'admin', handler: handleMintInvitation },
  { authorization: handleRevokeInvitation.declaration, method: 'POST', path: '/api/enrollment/{id}/revoke', pattern: /^\/api\/enrollment\/(?<id>[A-Za-z0-9._-]{1,64})\/revoke$/, auth: 'session', authority: 'admin', handler: handleRevokeInvitation },
  { authorization: handleCredentials.declaration, method: 'GET', path: '/api/credentials', auth: 'session', authority: 'member', handler: handleCredentials },
  { authorization: handleRevokeCredential.declaration, method: 'POST', path: '/api/credentials/{id}/revoke', pattern: /^\/api\/credentials\/(?<id>[A-Za-z0-9._-]{1,64})\/revoke$/, auth: 'session', authority: 'member', handler: handleRevokeCredential },
  { authorization: handleCredentialActivity.declaration, method: 'GET', path: '/api/credentials/{id}/activity', pattern: /^\/api\/credentials\/(?<id>[A-Za-z0-9._-]{1,64})\/activity$/, auth: 'session', authority: 'member', handler: handleCredentialActivity },
  { authorization: handleGrants.declaration, method: 'GET', path: '/api/projects/{projectId}/grants', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/grants$`), auth: 'session', authority: 'admin', handler: handleGrants },
  { authorization: handleMintGrant.declaration, method: 'POST', path: '/api/projects/{projectId}/grants', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/grants$`), auth: 'session', authority: 'admin', handler: handleMintGrant },
  { authorization: handleRotateGrant.declaration, method: 'POST', path: '/api/projects/{projectId}/grants/{grantId}/rotate', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/grants/(?<grantId>[A-Za-z0-9._-]{1,64})/rotate$`), auth: 'session', authority: 'admin', handler: handleRotateGrant },
  { authorization: handleRevokeGrant.declaration, method: 'POST', path: '/api/projects/{projectId}/grants/{grantId}/revoke', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/grants/(?<grantId>[A-Za-z0-9._-]{1,64})/revoke$`), auth: 'session', authority: 'admin', handler: handleRevokeGrant },
  { authorization: handlePlugins.declaration, method: 'GET', path: '/api/plugins', auth: 'session', authority: 'member', handler: handlePlugins },
  { authorization: handleSavePlugin.declaration, method: 'PUT', path: '/api/plugins', auth: 'session', authority: 'admin', handler: handleSavePlugin },
  { authorization: handleRemovePlugin.declaration, method: 'DELETE', path: '/api/plugins/{pluginId}', pattern: /^\/api\/plugins\/(?<pluginId>[a-z][a-z0-9-]{0,39})$/, auth: 'session', authority: 'admin', handler: handleRemovePlugin },
  { authorization: handleAgentsList.declaration, method: 'GET', path: '/api/agents', auth: 'session', authority: 'admin', handler: handleAgentsList },
  { authorization: handleSaveAgents.declaration, method: 'PUT', path: '/api/agents', auth: 'session', authority: 'admin', handler: handleSaveAgents },
  { authorization: handleStartAgentTest.declaration, method: 'POST', path: '/api/agents/tests', auth: 'session', authority: 'admin', handler: handleStartAgentTest },
  { authorization: handleAgentTest.declaration, method: 'GET', path: '/api/agents/tests/{testId}', pattern: /^\/api\/agents\/tests\/(?<testId>[A-Za-z0-9._-]{1,64})$/, auth: 'session', authority: 'admin', handler: handleAgentTest },
  { authorization: handleCancelAgentTest.declaration, method: 'DELETE', path: '/api/agents/tests/{testId}', pattern: /^\/api\/agents\/tests\/(?<testId>[A-Za-z0-9._-]{1,64})$/, auth: 'session', authority: 'admin', handler: handleCancelAgentTest },
  { authorization: handleRegisterAgent.declaration, method: 'PUT', path: '/api/agents/{agentId}', pattern: /^\/api\/agents\/(?<agentId>[A-Za-z0-9._-]{1,64})$/, auth: 'session', authority: 'admin', handler: handleRegisterAgent },
  { authorization: handleSporeCurationUndo.declaration, method: 'GET', path: '/api/projects/{projectId}/spores/{sporeId}/curation', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/spores/(?<sporeId>${ID_SEGMENT})/curation$`), auth: 'session', authority: 'admin', handler: handleSporeCurationUndo },
  { authorization: handleUndoCuration.declaration, method: 'POST', path: '/api/projects/{projectId}/curation/{unitId}/undo', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/curation/(?<unitId>${ID_SEGMENT})/undo$`), auth: 'session', authority: 'admin', handler: handleUndoCuration },
  { authorization: handleCurationCoverage.declaration, method: 'GET', path: '/api/projects/{projectId}/curation/coverage', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/curation/coverage$`), auth: 'session', authority: 'admin', handler: handleCurationCoverage },
  { authorization: handleCurationAnswer.declaration, method: 'GET', path: '/api/projects/{projectId}/curation/answers/{runId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/curation/answers/(?<runId>${ID_SEGMENT})$`), auth: 'session', authority: 'admin', handler: handleCurationAnswer },
  { authorization: handleProjectRuns.declaration, method: 'GET', path: '/api/projects/{projectId}/runs', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/runs$`), auth: 'session', authority: 'member', handler: handleProjectRuns },
  { authorization: handleProjectRun.declaration, method: 'GET', path: '/api/projects/{projectId}/runs/{runId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/runs/(?<runId>${ID_SEGMENT})$`), auth: 'session', authority: 'member', handler: handleProjectRun },
  { authorization: handleProjectRunCalls.declaration, method: 'GET', path: '/api/projects/{projectId}/runs/{runId}/calls', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/runs/(?<runId>${ID_SEGMENT})/calls$`), auth: 'session', authority: 'member', handler: handleProjectRunCalls },
  { authorization: handleProjectRunSteps.declaration, method: 'GET', path: '/api/projects/{projectId}/runs/{runId}/steps', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/runs/(?<runId>${ID_SEGMENT})/steps$`), auth: 'session', authority: 'member', handler: handleProjectRunSteps },
  { authorization: handleProjectPlans.declaration, method: 'GET', path: '/api/projects/{projectId}/plans', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/plans$`), auth: 'session', authority: 'member', handler: handleProjectPlans },
  { authorization: handleProjectPlan.declaration, method: 'GET', path: '/api/projects/{projectId}/plans/{planKey}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/plans/(?<planKey>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`), auth: 'session', authority: 'member', handler: handleProjectPlan },
  { authorization: handleProjectSpores.declaration, method: 'GET', path: '/api/projects/{projectId}/spores', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/spores$`), auth: 'session', authority: 'member', handler: handleProjectSpores },
  { authorization: handleProjectSpore.declaration, method: 'GET', path: '/api/projects/{projectId}/spores/{sporeId}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/spores/(?<sporeId>${ID_SEGMENT})$`), auth: 'session', authority: 'member', handler: handleProjectSpore },
  ...([['retire', handleRetireSpore], ['restore', handleRestoreSpore]] as const).map(([change, handler]) => ({
    authorization: handler.declaration, method: 'POST', path: `/api/projects/{projectId}/spores/{sporeId}/${change}`,
    pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/spores/(?<sporeId>${ID_SEGMENT})/${change}$`), auth: 'session', authority: 'admin', handler,
  } as const)),
  { authorization: sporeEraseOperation.declaration, method: 'POST', path: '/api/projects/{projectId}/spores/{sporeId}/erase', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/spores/(?<sporeId>${ID_SEGMENT})/erase$`), auth: 'session', authority: 'admin', handler: sporeEraseOperation },
  { authorization: handleProjectReleaseStates.declaration, method: 'GET', path: '/api/projects/{projectId}/release-states', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/release-states$`), auth: 'session', authority: 'member', handler: handleProjectReleaseStates },
  { authorization: handleStartRecoveryExport.declaration, method: 'POST', path: '/api/recovery/exports', auth: 'session', authority: 'admin', handler: handleStartRecoveryExport },
  { authorization: handleRecoveryExportStatus.declaration, method: 'GET', path: '/api/recovery/exports', auth: 'session', authority: 'admin', handler: handleRecoveryExportStatus },
  { authorization: handleForgetUnsettledExport.declaration, method: 'POST', path: '/api/recovery/exports/forget-unsettled', auth: 'session', authority: 'admin', handler: handleForgetUnsettledExport },
  { authorization: handleKpis.declaration, method: 'GET', path: '/api/kpis', auth: 'session', authority: 'admin', handler: handleKpis },
  // Today (#1518): the three lists across Projects, Myco's work over a window, and what needs an administrator.
  { authorization: handleSessionsAcross.declaration, method: 'GET', path: '/api/sessions', auth: 'session', authority: 'member', handler: handleSessionsAcross },
  { authorization: handleSporesAcross.declaration, method: 'GET', path: '/api/spores', auth: 'session', authority: 'member', handler: handleSporesAcross },
  { authorization: handlePlansAcross.declaration, method: 'GET', path: '/api/plans', auth: 'session', authority: 'member', handler: handlePlansAcross },
  { authorization: acrossSearchOperation.declaration, method: 'GET', path: '/api/search', auth: 'session', authority: 'member', handler: acrossSearchOperation },
  { authorization: handleTaskNames.declaration, method: 'GET', path: '/api/tasks/names', auth: 'session', authority: 'member', handler: handleTaskNames },
  { authorization: handleTaskStartPreview.declaration, method: 'GET', path: '/api/tasks/start', auth: 'session', authority: 'member', handler: handleTaskStartPreview },
  { authorization: handleTaskDescriptions.declaration, method: 'GET', path: '/api/tasks', auth: 'session', authority: 'member', handler: handleTaskDescriptions },
  { authorization: handleSetup.declaration, method: 'GET', path: '/api/setup', auth: 'session', authority: 'member', handler: handleSetup },
  { authorization: handleWork.declaration, method: 'GET', path: '/api/work', auth: 'session', authority: 'member', handler: handleWork },
  { authorization: handleWorkNow.declaration, method: 'GET', path: '/api/work/now', auth: 'session', authority: 'member', handler: handleWorkNow },
  { authorization: handleRunHours.declaration, method: 'GET', path: '/api/runs/hours', auth: 'session', authority: 'member', handler: handleRunHours },
  { authorization: handleFinishedRuns.declaration, method: 'GET', path: '/api/runs/finished', auth: 'session', authority: 'member', handler: handleFinishedRuns },
  { authorization: handleSharing.declaration, method: 'GET', path: '/api/sharing', auth: 'session', authority: 'member', handler: handleSharing },
  { authorization: handlePresence.declaration, method: 'GET', path: '/api/presence', auth: 'session', authority: 'member', handler: handlePresence },
  { authorization: handleSignals.declaration, method: 'GET', path: '/api/signals', auth: 'session', authority: 'admin', handler: handleSignals },
  { authorization: handleSignalDecisions.declaration, method: 'GET', path: '/api/signals/decisions', auth: 'session', authority: 'admin', handler: handleSignalDecisions },
  { authorization: handleDecideSignal.declaration, method: 'POST', path: '/api/signals/decisions', auth: 'session', authority: 'admin', handler: handleDecideSignal },
  { authorization: handleUndoDecision.declaration, method: 'POST', path: '/api/signals/decisions/{id}/undo', pattern: new RegExp(`^/api/signals/decisions/(?<id>${ID_SEGMENT})/undo$`), auth: 'session', authority: 'admin', handler: handleUndoDecision },
  { authorization: handleOwnSignals.declaration, method: 'GET', path: '/api/signals/mine', auth: 'session', authority: 'member', handler: handleOwnSignals },
  { authorization: handleOwnSignalDecisions.declaration, method: 'GET', path: '/api/machines/{machineId}/signals/decisions', pattern: /^\/api\/machines\/(?<machineId>[A-Za-z0-9._-]{1,64})\/signals\/decisions$/, auth: 'session', authority: 'member', handler: handleOwnSignalDecisions },
  { authorization: handleDecideOwnSignal.declaration, method: 'POST', path: '/api/machines/{machineId}/signals/decisions', pattern: /^\/api\/machines\/(?<machineId>[A-Za-z0-9._-]{1,64})\/signals\/decisions$/, auth: 'session', authority: 'member', handler: handleDecideOwnSignal },
  { authorization: handleUndoOwnDecision.declaration, method: 'POST', path: '/api/machines/{machineId}/signals/decisions/{id}/undo', pattern: new RegExp(`^/api/machines/(?<machineId>[A-Za-z0-9._-]{1,64})/signals/decisions/(?<id>${ID_SEGMENT})/undo$`), auth: 'session', authority: 'member', handler: handleUndoOwnDecision },
  { authorization: handleGitHubApp.declaration, method: 'GET', path: '/api/github-app', auth: 'session', authority: 'admin', handler: handleGitHubApp },
  { authorization: handleGitHubAppInstallations.declaration, method: 'GET', path: '/api/github-app/installations', auth: 'session', authority: 'admin', handler: handleGitHubAppInstallations },
  { authorization: handleProjectRepositories.declaration, method: 'GET', path: '/api/repositories', auth: 'session', authority: 'admin', handler: handleProjectRepositories },
  { authorization: handleConnectByRemote.declaration, method: 'POST', path: '/api/github-app/connect', auth: 'session', authority: 'admin', handler: handleConnectByRemote },
  { authorization: handleRemoteProjects.declaration, method: 'GET', path: '/api/github-app/remote-projects', auth: 'session', authority: 'admin', handler: handleRemoteProjects },
  { authorization: handleGitHubAppRepositories.declaration, method: 'GET', path: '/api/github-app/installations/{installationId}/repositories', pattern: /^\/api\/github-app\/installations\/(?<installationId>[A-Za-z0-9._-]{1,64})\/repositories$/, auth: 'session', authority: 'admin', handler: handleGitHubAppRepositories },
  { authorization: handleApproveGitHubAccount.declaration, method: 'POST', path: '/api/github-app/accounts', auth: 'session', authority: 'admin', handler: handleApproveGitHubAccount },
  { authorization: handleWithdrawGitHubAccount.declaration, method: 'DELETE', path: '/api/github-app/accounts/{accountId}', pattern: /^\/api\/github-app\/accounts\/(?<accountId>[A-Za-z0-9._-]{1,64})$/, auth: 'session', authority: 'admin', handler: handleWithdrawGitHubAccount },
  { authorization: handleSettings.declaration, method: 'GET', path: '/api/settings', auth: 'session', authority: 'admin', handler: handleSettings },
  { authorization: handleSetSetting.declaration, method: 'PUT', path: '/api/settings/{leaf}', pattern: /^\/api\/settings\/(?<leaf>[A-Za-z0-9._-]{1,96})$/, auth: 'session', authority: 'admin', handler: handleSetSetting },
  { authorization: handleRepairTaskDocument.declaration, method: 'POST', path: '/api/settings/agent.tasks/repair', auth: 'session', authority: 'admin', handler: handleRepairTaskDocument },
  { authorization: handleSetTaskTier.declaration, method: 'PATCH', path: '/api/settings/agent.tasks', auth: 'session', authority: 'admin', handler: handleSetTaskTier },
  { authorization: handleSetEmbedding.declaration, method: 'PUT', path: '/api/embedding', auth: 'session', authority: 'admin', handler: handleSetEmbedding },
  { authorization: decisionStateOperation.declaration, method: 'GET', path: '/api/decision-models', auth: 'session', authority: 'admin', handler: decisionStateOperation },
  { authorization: decisionsOperation.declaration, method: 'GET', path: '/api/decisions', auth: 'session', authority: 'admin', handler: decisionsOperation },
  { authorization: compareDecisionsOperation.declaration, method: 'POST', path: '/api/decisions/compare', auth: 'session', authority: 'admin', handler: compareDecisionsOperation },
  { authorization: answerDecisionOperation.declaration, method: 'PUT', path: '/api/decisions/{decisionId}/answer', pattern: /^\/api\/decisions\/(?<decisionId>[A-Za-z0-9_-]{1,64})\/answer$/, auth: 'session', authority: 'admin', handler: answerDecisionOperation },
  { authorization: handleChooseQuickJobs.declaration, method: 'PUT', path: '/api/quick-jobs/answerer', auth: 'session', authority: 'admin', handler: handleChooseQuickJobs },
  { authorization: handleEmbeddingSwitch.declaration, method: 'GET', path: '/api/embedding/switch', auth: 'session', authority: 'admin', handler: handleEmbeddingSwitch },
  { authorization: handlePassedOverSources.declaration, method: 'GET', path: '/api/embedding/passed-over', auth: 'session', authority: 'admin', handler: handlePassedOverSources },
  { authorization: handleStartEmbeddingSwitch.declaration, method: 'POST', path: '/api/embedding/switch', auth: 'session', authority: 'admin', handler: handleStartEmbeddingSwitch },
  { authorization: handleEstimateEmbeddingSwitch.declaration, method: 'POST', path: '/api/embedding/switch/estimate', auth: 'session', authority: 'admin', handler: handleEstimateEmbeddingSwitch },
  { authorization: handleCancelEmbeddingSwitch.declaration, method: 'DELETE', path: '/api/embedding/switch/{switchId}', pattern: /^\/api\/embedding\/switch\/(?<switchId>[A-Za-z0-9_-]{1,64})$/, auth: 'session', authority: 'admin', handler: handleCancelEmbeddingSwitch },
  { authorization: handleResumeEmbeddingSwitch.declaration, method: 'POST', path: '/api/embedding/switch/{switchId}/resume', pattern: /^\/api\/embedding\/switch\/(?<switchId>[A-Za-z0-9_-]{1,64})\/resume$/, auth: 'session', authority: 'admin', handler: handleResumeEmbeddingSwitch },
  { authorization: handleResetSetting.declaration, method: 'DELETE', path: '/api/settings/{leaf}', pattern: /^\/api\/settings\/(?<leaf>[A-Za-z0-9._-]{1,96})$/, auth: 'session', authority: 'admin', handler: handleResetSetting },
  { authorization: handleSecrets.declaration, method: 'GET', path: '/api/secrets', auth: 'session', authority: 'admin', handler: handleSecrets },
  { authorization: handleSetSecret.declaration, method: 'PUT', path: '/api/secrets/{name}', pattern: /^\/api\/secrets\/(?<name>[a-z0-9_-]{1,32})$/, auth: 'session', authority: 'admin', handler: handleSetSecret },
  { authorization: handleDeleteSecret.declaration, method: 'DELETE', path: '/api/secrets/{name}', pattern: /^\/api\/secrets\/(?<name>[a-z0-9_-]{1,32})$/, auth: 'session', authority: 'admin', handler: handleDeleteSecret },
  { authorization: handleProjectCapabilities.declaration, method: 'GET', path: '/api/projects/{projectId}/capabilities', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/capabilities$`), auth: 'session', authority: 'member', handler: handleProjectCapabilities },
  { authorization: handleRepository.declaration, method: 'GET', path: '/api/projects/{projectId}/repository', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/repository$`), auth: 'session', authority: 'admin', handler: handleRepository },
  { authorization: handleRepositoryRemote.declaration, method: 'GET', path: '/api/projects/{projectId}/repository/remote', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/repository/remote$`), auth: 'session', authority: 'admin', handler: handleRepositoryRemote },
  { authorization: handleConnectRepositoryRemote.declaration, method: 'POST', path: '/api/projects/{projectId}/repository/remote', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/repository/remote$`), auth: 'session', authority: 'admin', handler: handleConnectRepositoryRemote },
  { authorization: handleSaveRepository.declaration, method: 'PUT', path: '/api/projects/{projectId}/repository', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/repository$`), auth: 'session', authority: 'admin', handler: handleSaveRepository },
  { authorization: handleRemoveRepository.declaration, method: 'DELETE', path: '/api/projects/{projectId}/repository', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/repository$`), auth: 'session', authority: 'admin', handler: handleRemoveRepository },
  { authorization: handleReleaseProvenance.declaration, method: 'GET', path: '/api/projects/{projectId}/release-provenance', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/release-provenance$`), auth: 'session', authority: 'admin', handler: handleReleaseProvenance },
  { authorization: handleSaveReleaseProvenance.declaration, method: 'PUT', path: '/api/projects/{projectId}/release-provenance', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/release-provenance$`), auth: 'session', authority: 'admin', handler: handleSaveReleaseProvenance },
  { authorization: handleRequestReleaseCheck.declaration, method: 'POST', path: '/api/projects/{projectId}/release-provenance/check', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/release-provenance/check$`), auth: 'session', authority: 'admin', handler: handleRequestReleaseCheck },
  { authorization: handleSetProjectCapability.declaration, method: 'PUT', path: '/api/projects/{projectId}/capabilities/{capability}', pattern: new RegExp(`^/api/projects/(?<projectId>${PROJECT_ID_SEGMENT})/capabilities/(?<capability>[a-z_]{1,32})$`), auth: 'session', authority: 'admin', handler: handleSetProjectCapability },
  // A machine's own settings (#1393): any member may ask, and the handlers answer only the member who claims the machine.
  { authorization: handleMachines.declaration, method: 'GET', path: '/api/machines', auth: 'session', authority: 'member', handler: handleMachines },
  { authorization: handleMachine.declaration, method: 'GET', path: '/api/machines/{machineId}', pattern: /^\/api\/machines\/(?<machineId>[A-Za-z0-9._-]{1,64})$/, auth: 'session', authority: 'member', handler: handleMachine },
  { authorization: handleMachineActivity.declaration, method: 'GET', path: '/api/machines/{machineId}/activity', pattern: /^\/api\/machines\/(?<machineId>[A-Za-z0-9._-]{1,64})\/activity$/, auth: 'session', authority: 'member', handler: handleMachineActivity },
  { authorization: handleStopMachine.declaration, method: 'POST', path: '/api/machines/{machineId}/stop', pattern: /^\/api\/machines\/(?<machineId>[A-Za-z0-9._-]{1,64})\/stop$/, auth: 'session', authority: 'member', handler: handleStopMachine },
  { authorization: handleListUncaptured.declaration, method: 'GET', path: '/api/uncaptured', auth: 'session', authority: 'member', handler: handleListUncaptured },
  { authorization: handleConnectUncaptured.declaration, method: 'POST', path: '/api/uncaptured/{machineId}/{rootKey}/connect', pattern: /^\/api\/uncaptured\/(?<machineId>[A-Za-z0-9._-]{1,64})\/(?<rootKey>[0-9a-f]{16,64})\/connect$/, auth: 'session', authority: 'member', handler: handleConnectUncaptured },
  { authorization: handleDismissUncaptured.declaration, method: 'POST', path: '/api/uncaptured/{machineId}/{rootKey}/dismiss', pattern: /^\/api\/uncaptured\/(?<machineId>[A-Za-z0-9._-]{1,64})\/(?<rootKey>[0-9a-f]{16,64})\/dismiss$/, auth: 'session', authority: 'member', handler: handleDismissUncaptured },
  { authorization: handleRestoreUncaptured.declaration, method: 'POST', path: '/api/uncaptured/{machineId}/{rootKey}/restore', pattern: /^\/api\/uncaptured\/(?<machineId>[A-Za-z0-9._-]{1,64})\/(?<rootKey>[0-9a-f]{16,64})\/restore$/, auth: 'session', authority: 'member', handler: handleRestoreUncaptured },
  { authorization: handleRenameMachine.declaration, method: 'PATCH', path: '/api/machines/{machineId}', pattern: /^\/api\/machines\/(?<machineId>[A-Za-z0-9._-]{1,64})$/, auth: 'session', authority: 'member', handler: handleRenameMachine },
  { authorization: handleMachineSettings.declaration, method: 'GET', path: '/api/machines/{machineId}/settings', pattern: /^\/api\/machines\/(?<machineId>[A-Za-z0-9._-]{1,64})\/settings$/, auth: 'session', authority: 'member', handler: handleMachineSettings },
  { authorization: handleSetMachineSetting.declaration, method: 'PUT', path: '/api/machines/{machineId}/settings/{leaf}', pattern: /^\/api\/machines\/(?<machineId>[A-Za-z0-9._-]{1,64})\/settings\/(?<leaf>[A-Za-z0-9._]{1,96})$/, auth: 'session', authority: 'member', handler: handleSetMachineSetting },
  { authorization: handleLogin.declaration, method: 'GET', path: '/auth/login', auth: 'auth', unconfiguredSignIn: 'browser', handler: handleLogin },
  { authorization: handleCallback.declaration, method: 'GET', path: '/auth/callback', auth: 'auth', handler: handleCallback },
  { authorization: handleGitHubAppInstalled.declaration, method: 'GET', path: GITHUB_APP_INSTALLED_PATH, auth: 'auth', handler: handleGitHubAppInstalled },
  { authorization: handleLogout.declaration, method: 'POST', path: '/auth/logout', auth: 'session', authority: 'account', handler: handleLogout },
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
  return ROUTES.filter((r) => r.authorization.subjects.includes('grant')).map((r) => `${r.method} ${r.path}`).sort();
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
  /** The path's named segments, ids decoded. */
  params: Record<string, string>;
  /** False where an id segment names no id a record can have: only a signed-in person's routes take such ids, and they answer that the record is not there. */
  named: boolean;
}

/** Exact method and path match for path routes; pattern routes capture their named segments, ids decoded. */
export function matchRoute(method: string, pathname: string): RouteMatch | null {
  for (const route of ROUTES) {
    if (route.method !== method) continue;
    const pattern = 'pattern' in route ? route.pattern : undefined;
    if (pattern !== undefined) {
      const m = pattern.exec(pathname);
      if (m) return { route, ...pathParams(m.groups ?? {}) };
    } else if (route.path === pathname) {
      return { route, params: {}, named: true };
    }
  }
  return null;
}
