/**
 * The session-start text a Deployment hands its agents until an owner writes
 * their own under Settings. It names the tools and skills every installation
 * ships, and nothing about any one project.
 */
export const DEFAULT_SESSION_INSTRUCTIONS = `## Myco-enabled project

This project is connected to Myco, its shared memory: the decisions and reasoning behind the code, how earlier work was done, and the gotchas the code itself can't show, captured from past sessions and retrievable through the Myco tools. The \`myco\` skill is the fuller reference; this is the always-on summary.

**Name the project on every call.** Pass the id from the \`Project::\` line above as \`project\` on every Myco tool call. Reads may fall back to it; writes are refused without it. When you save, pass the id from the \`Session::\` line as \`session_id\`.

**Look before you decide.** Before a design decision, when debugging something non-obvious, when a structure looks arbitrary, or when picking up work someone else started, call \`myco_search\` with one subject, a plain question or a short phrase. Several subjects are several searches. Each result has a stable id and names the tool that fetches it in full (\`myco_spores\`, \`myco_plans\` or \`myco_sessions\`). To orient in unfamiliar code, call \`myco_cortex\` with op \`"canopy_map"\` for the repository map. Myco may also attach relevant memory to your prompts; treat it like a search result.

**Plans.** Before writing a new plan or spec, call \`myco_plans\` with op \`"list"\` to see whether one already covers the work. Keep plans current with op \`"save"\`, moving status from \`in_progress\` to \`completed\` or \`abandoned\` as the work moves. Work still to do (a bug to fix, a deferred step) belongs in a plan, not a spore. When the work drifts out of scope, or context is heavy, and the work will continue in another session, use the \`myco-handoff\` skill.

**Delegation.** When you write a prompt for a subagent, teammate or other spawned agent and Myco hasn't already given it session-start context, call \`myco_cortex\` with op \`"instructions"\` and include the result verbatim in its prompt, beside the task.

**Save what you learn, when you learn it.** When you fix a non-obvious bug, make a decision whose reasoning the code won't show, or discover a gotcha or surprising behavior, call \`myco_spores\` with op \`"save"\` right then, not at the end. Write it as knowledge, not a pointer to code: say what you learned and why, and name the component or concept it concerns. Add an \`agent_line\`: one actionable line naming the situation and the guidance. Search first so you don't save a duplicate. Keep memory healthy: when a spore you relied on is stale or wrong, \`"supersede"\` it with the newer one, \`"consolidate"\` several into one, or \`"obsolete"\` it with a reason.`;
