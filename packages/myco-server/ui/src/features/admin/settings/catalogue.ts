import { HOSTED_BACKUP_PAUSE_NOTICE } from '@goondocks/myco-shared/backup-words';
import { STORAGE_PLAN_LIMITS } from '@goondocks/myco-shared/storage-terms';
import { JOB_SIZES } from '@goondocks/myco-shared/execution-profile';
import { decisionProvider, storagePlan } from '@goondocks/myco-shared/vocabulary';
import { SHARING_TERMS_LEAF, SHARING_TERMS_MAX_CHARS } from '@goondocks/myco-shared/sharing';
import { QUICK_JOBS_PROVIDERS } from '@goondocks/myco-shared/settings-contract';

/**
 * Every Deployment setting the dashboard edits, grouped for the page and placed
 * on Agents, on Titles and search, on People and machines, or in one of the groups folded under Advanced.
 *
 * The server stores any JSON under a leaf; the shape a person can enter comes
 * from here. A leaf added to the server is added here too, unless another page edits it; nothing
 * checks that.
 */
import type { SettingsSectionId } from '../../../routes/nav';

/** The decision model asked first, chosen with **Move first** in the list of them. */
export const FIRST_DECISION_MODEL = 'decisions.first_model';

/** How a setting is edited. */
export type LeafKind = 'toggle' | 'number' | 'text' | 'textarea' | 'select' | 'json' | 'patterns'
  | 'embedding-provider' | 'embedding-model' | 'embedding-endpoint';

export interface LeafField {
  leaf: string;
  label: string;
  kind: LeafKind;
  options?: readonly (string | number)[];
  optionLabels?: Readonly<Record<string, string>>;
  min?: number;
  /** Offers an explicit null override that removes the limit. */
  unlimited?: boolean;
  max?: number;
  /**
   * Characters a `textarea` accepts. The browser counts UTF-16 units and the
   * leaf's rule counts UTF-8 bytes, so text outside the Basic Multilingual
   * Plane reaches the server over its byte ceiling and is refused there. The
   * field is a courtesy; the write is the gate.
   */
  maxLength?: number;
  step?: number;
  unit?: string;
  note?: string;
  /** What the row says while nothing is chosen, where that needs asking for. */
  unset?: string;
  /** Shown, never edited. */
  readOnly?: boolean;
  /** A configured value can be cleared to restore the server's built-in value. */
  resettable?: boolean;
}

/** The groups folded under Advanced, in page order. */
export const ADVANCED_FOLDS = [
  { id: 'pace', label: 'Pace', summary: 'How many jobs run at once, how large each job is, how often code maps and release checks run, and how long a session sits quiet before it gets a title.' },
  { id: 'sessions-given', label: 'What sessions are given', summary: 'The instructions each session starts with, and how much memory is attached to each prompt.' },
  { id: 'new-and-past', label: 'New repositories and past sessions', summary: 'Whether a new repository gets a project by itself, how much history a new machine brings, and whether that history gets titles.' },
  { id: 'kept', label: 'How long things are kept', summary: 'How long captured event text stays in the database, and how long the record of each task is kept.' },
  { id: 'backups', label: 'Backups', summary: 'How this server is backed up, how often it backs itself up, and what it keeps.' },
  { id: 'upkeep', label: 'Upkeep', summary: 'How search is keeping up, housekeeping and the routine checks on the database; housekeeping and each check can be run now.' },
  { id: 'owner-actions', label: 'Owner actions', summary: 'Transfer ownership of this server. Take ownership of raw data that has no known uploader.' },
] as const;
export type AdvancedFoldId = (typeof ADVANCED_FOLDS)[number]['id'];

export interface LeafGroup {
  /** The group's anchor on its section, and the `?tab=` an older link to it carries. */
  id: string;
  /** The section of Settings the group sits in. */
  section: SettingsSectionId;
  /** The Advanced group it is folded in, where its section is Advanced. */
  fold?: AdvancedFoldId;
  label: string;
  note: string;
  leaves: readonly LeafField[];
}

/** A reasoning tier as the size of the jobs it serves, as a label. */
export const SIZE_WORDS: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(JOB_SIZES).map(([tier, size]) => [tier, `${size.charAt(0).toUpperCase()}${size.slice(1)}`]));

export const LEAF_GROUPS: readonly LeafGroup[] = [
  {
    id: 'plan',
    section: 'storage',
    label: 'Which Cloudflare plan are you on?',
    note: 'The plan sets how large the database may grow. Cloudflare doesn’t tell this server which one you have, so choose it here unless the database’s size already shows it.',
    leaves: [
      { leaf: 'storage.plan', label: 'Cloudflare plan', kind: 'select', unset: 'Not chosen yet. Choose Free or Paid, as your Cloudflare bill says, so Myco knows how much room there is.', resettable: true, options: storagePlan.values,
        optionLabels: Object.fromEntries(storagePlan.values.map((plan) => [plan, STORAGE_PLAN_LIMITS[plan].label])) },
    ],
  },
  {
    id: 'scheduling',
    section: 'agents',
    label: 'When it works, and how much',
    note: 'Whether Myco works without being asked, and the most it spends in a day.',
    leaves: [
      { leaf: 'agent.scheduled_tasks_enabled', label: 'Work without being asked', kind: 'toggle' },
      { leaf: 'agent.budget.daily_usd', label: 'Daily budget', kind: 'number', min: 1, step: 0.01, unit: 'USD' },
    ],
  },
  {
    id: 'timing',
    section: 'advanced',
    fold: 'pace',
    label: 'When things happen',
    note: 'Which projects count as active, when a quiet session counts as finished, and how often release tracking checks what has shipped.',
    leaves: [
      { leaf: 'agent.scheduled_tasks_active_window_days', label: 'Treat a project as active for', kind: 'number', min: 0, max: 365, unit: 'days', note: 'Counted from its last session. After that Myco starts no scheduled work for the project until a new session arrives.' },
      { leaf: 'agent.cold_project_threshold_days', label: 'Treat a project as quiet after', kind: 'number', min: 0, max: 365, unit: 'days', note: 'Scheduled work also stops this long after the last session, unless a task is set to run anyway. It matters only when it is shorter than the time above.' },
      { leaf: 'agent.titling_idle_close_minutes', label: 'Treat a session as finished after', kind: 'number', min: 5, max: 10080, unit: 'minutes', note: 'A session that never reports an end, such as a closed terminal pane, counts as finished once it has been quiet this long. Myco then brings its title up to date and learns from it. The session itself stays open.' },
      { leaf: 'release_provenance.reconcile_interval_minutes', label: 'Check what has shipped every', kind: 'number', min: 1, max: 1440, unit: 'minutes', note: 'How often each project with release tracking on is checked against its release tags.' },
    ],
  },
  {
    id: 'limits',
    section: 'advanced',
    fold: 'pace',
    label: 'How much at once',
    note: 'How much of Myco’s work runs at once. Work past a limit waits its turn; nothing is refused. Clear a stored value to restore the server default, or choose No limit.',
    leaves: [
      { leaf: 'agent.limits.concurrent_runs', label: 'Tasks at once', kind: 'number', min: 1, unlimited: true },
      { leaf: 'agent.limits.task_concurrent_runs', label: 'Runs of one task at once', kind: 'number', min: 1, unlimited: true, note: 'Across all projects, this many runs of the same task can work at once. Further runs wait until one finishes.' },
      { leaf: 'agent.limits.task_runs_per_hour', label: 'Runs of one task per hour', kind: 'number', min: 1, unlimited: true },
    ],
  },
  {
    id: 'cortex',
    section: 'advanced',
    fold: 'sessions-given',
    label: 'What sessions receive',
    note: 'What each session is handed at start, and what each prompt is served.',
    leaves: [
      { leaf: 'instructions.template', label: 'Session-start instructions', kind: 'textarea', maxLength: 4096, note: 'Markdown every session is handed at start, beside its project. Up to 4 KB; anything longer is refused when you save.' },
      { leaf: 'cortex.instructions.inject_on_session_start', label: 'Instructions at session start', kind: 'toggle' },
      { leaf: 'cortex.instructions.inject_on_subagent_start', label: 'Instructions when a subagent starts', kind: 'toggle' },
      { leaf: 'cortex.spores.inject_on_prompt_submit', label: 'Spores on every prompt', kind: 'toggle' },
      { leaf: 'cortex.spores.max_per_prompt', label: 'Items per prompt', kind: 'number', min: 0, max: 10, note: 'Spores and plans share this count; the 300-token budget may serve fewer.' },
      { leaf: 'cortex.plans.inject_intent_nudge_on_prompt_submit', label: 'Plan nudge on every prompt', kind: 'toggle' },
    ],
  },
  {
    id: 'code-map',
    section: 'advanced',
    fold: 'pace',
    label: 'Code map',
    note: 'Projects with Code map on keep their map current after new capture. Needs “Work without being asked” on, a connected repository and a ready runner. Task limits apply.',
    leaves: [
      { leaf: 'cortex.canopy.refresh.background_period_minutes', label: 'Update every', kind: 'number', min: 1, unit: 'minutes' },
      { leaf: 'cortex.canopy.exclude.patterns', label: 'Paths left out', kind: 'patterns', note: 'Paths the map leaves out, beside the built-in ones. The map reads committed files only, so ignored files never reach it.' },
    ],
  },
  {
    id: 'single-turn',
    section: 'models',
    label: 'Quick jobs',
    note: 'Session titles and summaries: one question, one answer, no tools.',
    leaves: [
      { leaf: 'single_turn.provider', label: 'Provider', kind: 'select', options: QUICK_JOBS_PROVIDERS.map((provider) => provider.id),
        optionLabels: Object.fromEntries(QUICK_JOBS_PROVIDERS.map((provider) => [provider.id, provider.label])), resettable: true },
      { leaf: 'single_turn.base_url', label: 'Address', kind: 'text', resettable: true, note: 'An OpenAI-compatible address, such as http://localhost:1234/v1 for LM Studio or https://openrouter.ai/api/v1. Session prompts, agent replies and short file excerpts are sent there. Plain http is allowed only on this machine or a private network.' },
      { leaf: 'single_turn.model', label: 'Model', kind: 'text', resettable: true, note: 'The model name that address answers to.' },
    ],
  },
  {
    id: 'embedding',
    section: 'models',
    label: 'Search',
    note: 'Finding things by meaning: the provider and model search reads every source with. Changing the model once search is built rebuilds it for every source in the background, and search keeps working meanwhile.',
    leaves: [
      { leaf: 'embedding.provider', label: 'Embedding provider', kind: 'embedding-provider' },
      { leaf: 'embedding.model', label: 'Embedding model', kind: 'embedding-model' },
      { leaf: 'embedding.base_url', label: 'Embedding endpoint', kind: 'embedding-endpoint', note: 'Where a server on your network answers embedding requests.' },
      { leaf: 'embedding.prevent_deep_sleep', label: 'Keep embedding while idle', kind: 'toggle', note: 'On, the server finishes making everything searchable while nobody uses it. Off, the rest waits until the server is used again.' },
    ],
  },
  {
    id: 'advanced',
    section: 'advanced',
    fold: 'pace',
    label: 'Overrides for each task',
    note: 'Overrides for each task, as one document.',
    leaves: [
      { leaf: 'agent.tasks', label: 'Task overrides', kind: 'json', note: 'An object keyed by task name, in braces. A model named for a task needs an agent named beside it. “Title imported sessions” under New repositories and past sessions writes its switch here.' },
    ],
  },
  {
    id: 'new-repositories',
    section: 'advanced',
    fold: 'new-and-past',
    label: 'New repositories',
    note: 'What happens when someone works in a repository no project holds yet, inside the folders their machine captures.',
    leaves: [
      { leaf: 'capture.auto_create_projects', label: 'Create a project for it', kind: 'toggle', note: 'Off means the repository waits in Needs you until an admin connects it. A repository whose remote a project already holds joins that project either way.' },
    ],
  },
  {
    id: 'decisions',
    section: 'decisions',
    label: 'What Myco decides',
    note: 'Small judgments Myco makes with a decision model. Until you choose, each is on only where a TypeSafe key is stored.',
    leaves: [
      { leaf: 'decisions.prompt_notes', label: 'Choose the notes a prompt gets', kind: 'toggle', resettable: true, note: 'When a person writes a prompt, Myco checks the first ten notes and plans search finds for it, and gives the agent up to two that will help, or none. Off picks notes by closeness alone, as in a session that another session started.' },
      { leaf: 'decisions.search_order', label: 'Put the best search result first', kind: 'toggle', resettable: true, note: 'When you or an agent searches, Myco checks the first 20 results and moves up the ones that answer the question. Off keeps the usual order.' },
      { leaf: 'decisions.same_lesson', label: 'Spot a note that is already there', kind: 'toggle', resettable: true, note: 'When an agent saves a note, Myco tells it which of the closest notes already says the same thing. Off shows the closest notes alone.' },
    ],
  },
  {
    id: 'decision-order',
    section: 'decisions',
    label: 'Which decision model is asked first',
    note: 'The other is asked when it can’t answer. Only Jev is asked about the notes for a prompt.',
    leaves: [{ leaf: FIRST_DECISION_MODEL, label: 'Asked first', kind: 'select', options: decisionProvider.values, resettable: true }],
  },
  {
    id: 'sharing',
    section: 'people',
    label: 'What this server’s machines share',
    note: 'A new person reads this before they join, and joins only once they accept it.',
    leaves: [
      { leaf: SHARING_TERMS_LEAF, label: 'This server’s own terms', kind: 'textarea', maxLength: SHARING_TERMS_MAX_CHARS, resettable: true, unset: 'None, so nothing is shown for them.',
        note: 'Text or a link, up to 2,000 characters, shown under the list above to everyone here and to each new person. A change asks nobody who already joined again.' },
    ],
  },
  {
    id: 'import',
    section: 'advanced',
    fold: 'new-and-past',
    label: 'Importing past sessions',
    note: 'What a machine brings with it when someone joins. Their agents have kept transcripts all along; this is how much of that history arrives.',
    leaves: [
      { leaf: 'import.enabled', label: 'Import past sessions on join', kind: 'toggle', note: 'Off means a machine brings nothing, and `myco import` is refused.' },
      { leaf: 'import.spores_enabled', label: 'Allow spore import', kind: 'toggle', note: 'Off by default. Only admins can import spores and their history from a Myco 1.4 vault.' },
      { leaf: 'import.window_days', label: 'Reach back at most', kind: 'number', min: 1, max: 3650, unit: 'days', note: 'Most agents keep transcripts for about a month, so reaching further back finds more only on machines whose history survived longer.' },
      { leaf: 'import.max_sessions_per_harness', label: 'At most, per agent', kind: 'number', min: 1, max: 1000, unit: 'sessions' },
    ],
  },
  {
    id: 'records',
    section: 'advanced',
    fold: 'kept',
    label: 'What Myco keeps',
    note: 'How long this server keeps captured event text in its database, and its own records.',
    leaves: [
      { leaf: 'retention.raw_days', label: 'Keep captured event text in the database for', kind: 'number', min: 1, max: 3650, unit: 'days', note: 'Defaults to 30 days. After that, the text of each captured event moves to archive storage, where it stays, checked. An event Myco still has to learn from moves later. A server set to keep it forever keeps it here until a number of days is set. Raw transcripts are always kept in file storage. Sessions, prompts, replies, tool calls, plans and spores stay indefinitely.' },
      { leaf: 'agent.run_retention_days', label: 'Keep task records for', kind: 'number', min: 1, max: 365, unit: 'days', note: 'How long the record of each task Myco ran is kept.' },
    ],
  },
  {
    id: 'backup',
    section: 'advanced',
    fold: 'backups',
    label: 'Backups',
    note: 'How often this server backs itself up and what it keeps.',
    leaves: [
      { leaf: 'backup.auto_interval_hours', label: 'Back up every', kind: 'number', min: 1, max: 720, unit: 'hours', note: `A self-hosted server writes a verified recovery copy on this interval; a hosted one stages a copy an operator then turns into one. ${HOSTED_BACKUP_PAUSE_NOTICE}` },
      { leaf: 'backup.recovery.keep_stagings', label: 'Full recovery copies to keep', kind: 'number', min: 1, max: 30, note: 'Complete copies kept, newest first; older ones are released, and so are failed ones past the newest. Unset keeps 2.' },
    ],
  },
  {
    id: 'maintenance',
    section: 'advanced',
    fold: 'upkeep',
    label: 'Store check schedule',
    note: 'Routine checks on the database. Nothing runs until a check is turned on with an interval; one turned on runs at the next wake and then on its interval. What each check last found is above; Health lists a check that found a problem.',
    leaves: [
      { leaf: 'maintenance.auto_optimize', label: 'Optimize automatically', kind: 'toggle' },
      { leaf: 'maintenance.auto_optimize_interval_hours', label: 'Optimize every', kind: 'number', min: 1, max: 720, unit: 'hours' },
      { leaf: 'maintenance.auto_integrity_check', label: 'Check integrity automatically', kind: 'toggle' },
      { leaf: 'maintenance.auto_integrity_check_interval_hours', label: 'Check integrity every', kind: 'number', min: 1, max: 8760, unit: 'hours' },
    ],
  },
];

export const LEAF_FIELDS: readonly LeafField[] = LEAF_GROUPS.flatMap((g) => g.leaves);

/** The groups of one section, in page order. */
export const groupsOf = (section: SettingsSectionId): readonly LeafGroup[] => LEAF_GROUPS.filter((g) => g.section === section);

/** The groups folded in one Advanced group, in page order. */
export const groupsIn = (fold: AdvancedFoldId): readonly LeafGroup[] => LEAF_GROUPS.filter((g) => g.fold === fold);
