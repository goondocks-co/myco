# Myco

Myco connects project activity to durable collective intelligence. Its domain separates machine-side participation from the server authority that owns project knowledge.

## Deployment and participation

**Member Installation**:
The machine-side Myco boundary that participates in one or more projects and connects them to a Myco Server. It owns no vault or user interface.
_Avoid_: Local Myco, local server

**Member Service**:
A former resident part of a Member Installation, retired in 2.0. A member machine keeps nothing running for Myco unless it is registered as a runner or runs a server: helpers that hooks start, `myco update` and `myco doctor` keep symbionts healthy and assets current.
_Avoid_: Daemon, local daemon

**Managed Asset Reconciliation**:
The idempotent, machine-wide maintenance performed by a Member Installation on install, update, repair, and relevant symbiont changes, and by the helpers its hooks start. It upgrades configuration and schema revisions, launchers/runtime pins, hook and MCP registrations, skill registrations/symlinks, and generated assets for the global installation and every locally registered Project through the canonical writer for each resource. A failure in one Project is reported and retried without hiding it or preventing healthy Projects from converging.
_Avoid_: Treating this as one-time migration work, updating only the current Project, or adding a second writer in update code

**Myco Server**:
The knowledge authority that owns project vaults, user and agent surfaces, and intelligence within a Deployment.
_Avoid_: Daemon, Grove

**Self-hosted Server**:
A Myco Server operated by the user on supported container infrastructure.
_Avoid_: Local server, local Myco

**Cloud-hosted Server**:
A Myco Server operated on Myco's supported managed-cloud infrastructure.
_Avoid_: Cloud Myco

**Deployment**:
One Myco Server authority containing one or more projects. It is the isolation boundary that replaces the Grove boundary in Myco 2.0.
_Avoid_: Grove, instance

**Project**:
A portable body of collective project intelligence whose identity and history survive movement between Deployments. Checkouts of the same Git project contribute member sessions and derived knowledge to the same Project; sharing is inherent in membership of the Deployment, not a separate product operation.
_Avoid_: Treating each checkout, member, or Deployment-local database row as a separate Project

**Project Binding**:
The association from a Git project in a Member Runtime to one Deployment. It determines which server resolves the Project, receives capture, and serves project intelligence. An explicit Project Binding overrides the Default Deployment; it does not create a different kind of Project or sharing relationship.
_Avoid_: Grove binding, Team attachment

**Default Deployment**:
The Deployment selected during setup for safe Git projects that do not yet have an explicit Project Binding.
_Avoid_: Default Grove, inferred server

**Myco Setup**:
The rerunnable post-install conductor invoked with `myco setup`. It observes the selected Deployment's machine state and calls the same operations as the standalone commands. Creating a Cloudflare or loopback-native Deployment, joining one and registering an always-on runner are guided today; legacy migration uses its standalone operator commands. Setup stores answers and fingerprints of consented plans, never credentials or completion flags. The installer supplies the CLI; member capture needs no resident service.
_Avoid_: Treating package installation alone as server provisioning or multiplying setup behavior across separate project-server commands

**Setup Observation**:
A non-mutating, identity-scoped account of an applicable setup step: absent, incomplete, complete or unavailable. An unavailable observation stops setup; saved answers do not prove progress.
_Avoid_: Completion flags, treating an unreadable resource as absent

**Setup Consent**:
Approval of the exact displayed plan, recorded as its canonical SHA-256 fingerprint. A changed plan requires fresh consent. Cloudflare login handoffs and stopping a local service require approval each time. Choosing a role or saving an answer does not authorize a service installation.
_Avoid_: Persisting owner links or credentials, treating saved answers as blanket approval

**Server Provisioning**:
The independent `myco server ...` operator workflow that creates, updates, inspects, rotates, backs up, adopts, restores, or removes a Deployment. Myco Setup may invoke the same underlying provisioning implementation, but server operation does not depend on running member setup.
_Avoid_: Inventing a separate `myco-server` user-facing CLI or making server lifecycle depend on member setup

**Access Grant**:
A revocable, rotatable authorization issued by a Deployment for a bounded actor and capability scope. The authorization mechanism is a design decision; the domain requires distinct member and external-agent scopes regardless of whether the mechanism uses tokens, identity, approval, or a combination.
_Avoid_: Reusing a full member credential as an external read-only MCP key

**Enrollment Authority**:
A secret or equivalent authority created during Server Provisioning that permits a person to join a Deployment. Joining exchanges that authority for an individually attributable Member Credential; the enrollment authority is not the credential used for ordinary member requests.
_Avoid_: Having every member permanently share the provisioning secret

**Member Credential**:
An individually attributable credential issued when a member joins a Deployment. It grants the member’s role-based Member Access while allowing the server to preserve member identity and revoke or rotate one member's credential independently.
_Avoid_: Using runtime or machine identity as the member's human identity

**Membership Authority (2.0)**:
Live members share capture and intelligence in the Projects they are in; admins see every Project and additionally manage settings (including provider credentials), enrollment, external-agent grants and ordinary administration, and the owner alone transfers ownership, grants or revokes admin roles, administers another admin's membership, and re-admits a person who was removed or is held after a restore. Re-admitting gives back their place, Projects and GitHub account; nothing they had before works again: every credential, invitation, link and telemetry key that ended stays ended, and a browser signed in before the re-admission signs in again. A member deletes a session that is theirs alone: every part of it came through their own credentials and machines, and nobody else edited a plan of it. Any other is an admin's to delete. Own-runtime enrollment, machine and credential controls, and raw capture follow their resource-specific ownership rules; server infrastructure lifecycle remains an operator concern.
_Avoid_: Treating a joined member as an administrator or deriving authority from runtime location

**Project Membership (2.0)**:
A person's place in one Project, held by a live member who created it or was added to it by an admin, until they leave or an admin takes them out. It opens that Project's shared intelligence to them, and nothing of any other Project. An admin sees every Project without one.
A person who names a repository that another Project holds is told it is held, never by which Project. An admin is told who and which Project.
_Avoid_: Deployment-wide sharing, or telling a member the name, id or people of a Project they are not in

**Member Access**:
The product access granted to a live member by Membership Authority. A member's checkout contributes to a Project they are in.
_Avoid_: Treating a member's checkout as a private copy or bypassing an operation's role policy

**Member Runtime**:
An environment acting on behalf of a member, whether a persistent Member Installation or an ephemeral sandbox. Runtime location and lifetime are execution metadata, not member identity or authorization scope.
_Avoid_: Treating a sandbox as a separate user or weaker membership class

**Member Registry**:
Machine-local configuration that stores Deployment memberships separately from Project Bindings. A Deployment membership carries the server URL, member identity, and Member Credential; a Project Binding selects one registered Deployment and resolved Project identity.
_Avoid_: Copying a full member credential into every project record

**Project Resolution**:
The automatic process applied after selecting a Deployment: use a portable Project ID when available; otherwise match a normalized Git remote; otherwise create a server-assigned Project identity for the local Git repository. The resolved identity is retained in the member registry, while committed project identity remains the portable path across remotes and machines.
_Avoid_: Using a filesystem path as durable Project identity

**Project Reassignment**:
A server operation for correcting duplicate Project identities. It reassigns authoritative project data from a retired Project ID to the surviving ID, resolves identical key collisions idempotently, removes rebuildable derived intelligence and embeddings affected by the change, deletes the retired Project, and lets normal processing rebuild the combined intelligence.
_Avoid_: Inventing a semantic content-merging workflow, preview system, alias product, or member-side command family for a rare identity correction

**Feature Preservation**:
The governing 2.0 migration rule: replacing local daemon and server infrastructure does not change Myco's major feature set. Every existing capability receives an explicit keep, replace, or intentional-drop decision and an owning surface; infrastructure omission is never a reason to lose functionality.
_Avoid_: Treating a thinner member or a different server target as permission to drop unassigned features

**External Agent Access**:
A project-scoped, read-only Access Grant for an independently hosted cloud agent configured only with Myco MCP access, such as a Copilot review agent. It permits the external read-only MCP surface for its authorized Project and no capture or administrative operations.
_Avoid_: Conflating an MCP-only cloud agent with a member-operated sandbox

**Sandbox Runtime**:
An ephemeral Member Runtime provisioned with the member's normal server access and coding-agent credentials. Its agent acts on behalf of that member, and its sessions are attributed to the member; only the execution environment is temporary.
_Avoid_: Issuing a sandbox-specific reduced access role or recording the sandbox as a separate user

## Migration vocabulary

**Grove (1.4)**:
The legacy physical database boundary that groups projects in Myco 1.4. It names migration source state and is not a Myco 2.0 product concept.
_Avoid_: Using Grove as a synonym for Deployment

**Team / Team Host (1.4)**:
The legacy collaboration and remote-hosting mechanism. It names migration source state and is not a separate Myco 2.0 product concept; collaboration occurs naturally when members of a Deployment contribute work from equivalent Git checkouts to the same Project.
_Avoid_: Carrying Team forward as a second tenancy or binding model

**Archived Project (1.4)**:
Legacy project data explicitly archived before the 2.0 upgrade. Archived Projects are outside the migration set; the 2.0 migration carries active project intelligence only.
_Avoid_: Recreating archived 1.4 projects in 2.0

**Legacy Removal Boundary**:
The 1.4 binary owns removal of the installed 1.4 service and integrations. Its ordinary `myco remove --yes` path preserves the entire Myco home and captured Grove data; `--purge` deletes that data and is forbidden during migration. The 2.0 installer may orchestrate the existing command before replacing the binary but does not reimplement legacy teardown.
_Avoid_: Porting 1.4 uninstall logic into 2.0 or using `--purge` during cutover

## Supported server targets

**Self-hosted Deployment**:
A production Deployment served by the native Bun binary or plain server image, with embedded SQLite and local blob and vector storage. Agent work runs on registered runners, including runners on cloud VMs; deterministic embedding work runs in the server process.
_Avoid_: Requiring a separate database service or using a development server as the production runtime

**Cloudflare Deployment**:
A production Deployment using the same server product contract with Cloudflare adapters such as D1, R2, Vectorize, and platform-native scheduling or wake mechanisms.
_Avoid_: Treating the Cloudflare target as a different product

## Configuration and intelligence

**Deployment Settings**:
Server-wide settings for intelligence providers, schedules, retention, server behavior, and protected provider credentials. Management follows Membership Authority; provider credentials stay write-only and masked.
_Avoid_: Applying Deployment Settings to only the currently selected Project

**Member Settings**:
Machine-local settings for capture, symbionts, spool behavior, local logs, and member preferences.
_Avoid_: Storing machine behavior on the server

**Project Intelligence**:
The project-scoped knowledge produced from every member's contributed work: sessions, Cortex, spores, skills, instructions, Canopy, embeddings, and notifications. Member and runtime identity remain attribution; there is no private per-member intelligence layer.
_Avoid_: Blending unrelated Projects or partitioning collective knowledge by contributor

**Intelligence Provider**:
The provider used by the server-side Myco agent and embedding pipeline. Supported 2.0 credentials include subscription/OAuth flows such as the Claude SDK and API keys for OpenAI-compatible providers. Native Cloudflare harness/provider integration is a follow-up rather than a 2.0 release blocker.
_Avoid_: Making one provider's credential shape part of the Project model
