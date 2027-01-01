# Dashboard conventions

The Deployment's dashboard (`packages/myco-server/ui/`) is one React app on TanStack Query. These are the patterns a
new page follows. Each one has a gate.

## Build from the design system

Controls and patterns come from `ui/src/design` (`Card`, `ListRow`, `HealthDot`, `StatusChip`, `ReadState`, …),
imported through `ui/src/design/index.ts`. A missing primitive is added there, never inside a feature folder.
Copy is in the reader's words.

## Live data: one heartbeat, marks, and nothing else on a clock

`ui/src/lib/live.ts` is the only place a refresh interval is set. Every query declares how fresh it must be by
spreading `live(...)` into its options; `usePaged` takes the same declaration as its required `freshness` option.

| Freshness | Use it for | What it costs |
|---|---|---|
| `{ follows: ['runs' \| 'sessions' \| 'knowledge' \| 'recovery' \| 'fleet' \| 'attention' \| 'updates' \| 'mine'] }` | Any read that shows what is happening now: Today, Myco's work, the session list, Knowledge's spores and plans, backups and automatic recovery, status, Needs you, runners | Re-read only when the heartbeat says that mark moved. Never by the clock. |
| `{ follows, until: (data) => instant }` | A read that also goes stale by time alone: the live sessions group, whose first session falls quiet at the `liveUntil` the server sent for it | As `follows`, and once more at `until`, captured or not. |
| `{ whileMoving: (data) => boolean }` | One read of work in motion: a running run, an embedding switch, or KPI historical measurement in the building state | Every `MOVING_MS` (10 s) while its own answer says it moves. `quick` is every `QUICK_MS` (2 s), for a check a person just asked for. |
| `'heavy'` | An aggregate read that waits for a person to request another observation | Read once when shown. No clock, no tab-return refetch, no heartbeat. Only a person asks again. |
| `'still'` | A past window; what only a person changes here (settings, members); or a child a parent re-reads when its revision moves (a session's turns, files and commits, through `useFollowLive`) | Never re-read on its own. |

**The heartbeat** is `GET /api/work/now`, read by `LiveRefresh` (`ui/src/hooks/use-live.tsx`). It is mounted once, in
the shell, for the page's scope: the project in the path, or every project. It is read every `TICK_MS` (30 s), or every
`RUNNING_TICK_MS` (10 s) while something runs, and never while the tab is hidden. Its answer carries `marks`:

- `runs` moves when a run starts, finishes, queues or fails.
- `sessions` moves when capture arrives.
- `knowledge` moves when a spore is written, edited, retired or deleted (the per-project spore revision the spore triggers keep in `spore_curation_changes`, one row per project) or a plan changes.
- `recovery` moves when a backup attempt starts, advances or settles (the producer status the heartbeat already reads for the backup wait).
- `fleet` moves when a runner comes, goes, pauses, takes a run or reports another release. For an administrator it also moves when any machine reports another release, through one revision the report itself advances, so the heartbeat reads no machine for it.
- `attention` moves when a signal no other mark covers appears or clears.
- `updates` moves when a server update is asked for, moves or ends, a look for a release is asked for or made, a release is seen, or the channel or automatic switch changes, and at most every ten minutes for the operator machine's contact. An administrator's alone, as `recovery` and `attention` are.
- `mine` moves when one of the reader's own machines reports its agents, or when they claim or give up a machine.

When a mark moves, `LiveRefresh` invalidates only the open queries that follow it.

It also carries `viewerScope`, a digest of the viewer's role and the Projects they may read, as `/auth/me` gives it. One
that differs from the last `/auth/me` asks that again, and an answer for another scope drops every cached query.

It also names the `release` that answers. When that changes, every open read but the heavy ones is read again.

**While an update holds the server**, a signed-in request is answered 503 with the reason code `server_updating`. Every
read made with `fetchJson` or `fetchText` that meets it waits in one place (`ui/src/lib/update-wait.ts`), whatever its own retry rule:
one probe asks for the whole tab, at the pace `Retry-After` names and only in view, and the reads ask again once the
server answers. A change is refused at once and never sent again. No other 503 is treated as an update. Once the wait
ends, every other open read but the heavy ones is read again too, whether or not the release changed. The 503 names the
server's target, so the page's notice gives the exact command to run.

**After a change**, the reads it moves are asked again. A change that was made waits for them, so the page does not show
the value it replaced; that wait ends as soon as an update holds the server. A refusal never waits, and neither does an
answer shown once, such as a new key. `thenRead` (`ui/src/lib/query-client.ts`) is that rule for one change.

**Per-tick read budget.** A visible page makes one heartbeat read per tick. That read is a set of bounded seeks with
a read budget. The following figures are historical measurements on a store with 25,000 finished runs,
5,000 queued runs, 5,000 sessions, an active budget governor with 2,000 attempts in its spend window, and a failed run
with 2,000 successful calls: about 70–110 rows for one project, and about 590–680 for every project. The respective ceilings in that measurement were
about 320 and 1,430. The heartbeat never reads the spend window: the budget wait comes from the holds the governor
records on queue heads (`readBudgetHolds`), and a failed run's refusal is one seek on the failed-call index.

A page may add at most one `whileMoving` read, and only for a single record in motion. Follower reads run only when
their mark moves, never every tick. A heavy read never runs on a tick. A page must not fire several heavy reads in
parallel on any trigger. On the owner's Deployment, the measures on Is Myco helping? alone read about 4M rows beside eight other
reads, exceeded D1's per-database time budget, and made the other panels fail.

**Fetch traffic is not a person.** Every read `fetchJson` makes carries `x-myco-automatic: 1`, and the server leaves
no activity stamp for it (`core/activity.ts`). A person's presence travels apart, as `GET /api/presence`, sent when
the page opens and on a key, pointer, scroll or the tab coming back into view, at most once a minute
(`watchPresence`). Polling therefore never keeps the Deployment awake, and never starves work that waits for an idle
Deployment.

## Activity: one read model, many scopes, one component

"What is Myco doing now" is answered by one server module, `packages/myco-server/src/read/work-now.ts` (`readWorkNow`). It takes a scope:
one project, or every visible project. Across every project it reads per-project work for at most 25: those with
something running, queued or failed among the Deployment's latest 100 finished runs first, then the rest. When it
reads fewer than it covers, `projects` says so and the panel offers each project's own page. It answers:

- **Running now:** each live run with its task, machine, model, start, and latest step. The step is worded by
  `@goondocks/myco-shared/step-words`, the same function the run panel uses.
- **Waiting:** queued and due work, each with the server's own reason. Reasons come from a queued run's stored holder
  (`holdSentence`), the fleet's current wait (`fleetWaits`, the rule the queue and claim decide by), learning's status
  line (`learningStatusLine`, also shown on Health's “Learning from them” line), the curation daily limit, the code map's schedule, the rolling
  budget, and a backup holding the database.
- **Stuck or failing:** failures with the failing run's own refusal text, a failing curation group with when Myco tries
  again, and due work no machine takes. What Myco tries again by itself is marked `retrying` and shown apart. An item
  clears when a later run of the same task succeeds, the group is decided, or a machine takes the work.

The dashboard renders it with one component, `features/now/WorkNow.tsx`. It appears at the top of Myco's work for a
project or every project. The UI never decides why something waits. It prints
`why`. A new reason is added in `read/work-now.ts`, next to the fact that decides it.

## Signals

A signal is something about the server that is not as it should be, or that is worth knowing. The server decides which are
open and how each stands, `GET /api/signals` answers them, and every view reads that one answer:

- **needs a person**: a person has a step to take, and the signal names it. Only these are in **Needs you** and in the count
  beside Health.
- **repairing**: Myco is putting it right by itself. Health says so on the line it affects.
- **noted**: nobody has a step to take. It is said where it belongs, on its Health line or on the page it concerns.

| Part | Where | What it does |
|---|---|---|
| Declaration | `src/core/signals/declared/<area>.ts` | Reads whether the signal is open, and says what it affects, how long Myco repairs it by itself and which step ends it otherwise |
| Standing | `src/core/signals/standing.ts` | The one place that decides how an open signal stands |
| Repairs | `src/core/signals/repairs.ts` | What Myco can do once a person says yes, each by asking the part that owns the work, and how each went |
| Decisions | `src/core/signals/decisions.ts` | Where a person says yes or no to a signal, and the record of it |
| Answer | `src/core/signals/answer.ts` | Runs every check, and names the ones that could not be read |
| Words | `ui/src/features/signals/words.ts`, `decision-words.ts` | What each signal says, where its step is taken and what each choice does; decides nothing |

To add one: name its facts in `SignalFacts` (`@goondocks/myco-shared/signals`), declare it in its area, and give it words.
The types refuse a kind that lacks any of the three. A declaration also says whether what it affects stops working
altogether (`stops`), which is what makes a Health line answer No, and may say what is open for one Project
(`checkProject`), which that Project’s own pages then show. Open signals are read from current state and never stored.
Its `about` names the facts that tell one signal of a kind from another, and that name is its key.
A person's agent reads the same answer with `myco_cortex` op `signals`, and `myco doctor` names what needs them.

A signal about somebody's machine is that person's (`whose`): only they are asked about it and only they decide, at
`GET /api/signals/mine` and `/api/machines/{machineId}/signals/decisions`. An administrator is told of it on Health.
Every other signal is the administrators'.

A repair is run, spaced and counted by the part of Myco that owns it. The declaration says only how far it has come and when
it is handed over: after a number of tries (`tries`, `upTo`), after a time since the first (`since`, `lastsMs`), or never
while it goes on (`goesOn`). Past that the signal needs a person, even where the repair goes on, and it clears by itself if
that works after all. The types refuse a repair that is handed over without a step. Time alone can open, clear or hand over
a signal, so every answer says when an open page reads it again (`readAgainAt`).

A person answers a signal that needs them in one of four ways. The declaration says which it offers, and the server refuses
any other:

- **approve**: Myco does the repair (`approve`). What it will do is said before the yes. While it runs the signal is
  repairing, and if it fails the signal needs a person again and says so. Only the signal's own check clears it.
- **do**: the step is the person's own, by its link. Nothing is recorded; the signal clears when its check passes.
- **leave**: it is noted, and asks again only when `worse` says so: it got worse than when it was left, or it ended since and
  this is a new occurrence.
- **turn off**: the capability that raises it is turned off for its Project (`turnsOff`).

`POST /api/signals/decisions` takes a decision and `GET /api/signals/decisions` answers the newest with what came of each;
Health shows them. A decision about a signal of a Project is taken, and taken back, under that Project in `?project=`. It is
about what the person was told: a signal carries what a decision would keep (`seen`), the decision sends it back, and one that
is not so any more is refused. It is kept before its effect starts and only as the next one about its signal, so of two people who decide at once one does, and
nothing is started that is not on record. Whether a repair still runs is read from the part that owns it, so one that
stopped part way asks again.

The newest no can be taken back, and turns work on again only while its switch is as the decision left it; a yes cannot,
since what it started has run. A repair a person approves is one
Myco may not do by itself: it spends beyond the ordinary, changes who has access, overwrites something, or undoes what
someone chose.

Nothing else may ask a person for something the server needs. A Project’s work page lists that Project’s own stuck runs, and
sets apart the ones Myco tries again by itself; it says nothing about logins, runners or the budget, which are signals.

Repositories a machine does not capture yet are a member's own, so they have their own read, `GET /api/uncaptured`. One whose folders are gone while its sessions still wait on the machine is listed once, by its remote: connecting it gives the remote a Project, and the machine sends the sessions there.
`core/waiting-folders.ts` decides which of them need a person: Needs you asks for those alone, and a machine's page for all.
