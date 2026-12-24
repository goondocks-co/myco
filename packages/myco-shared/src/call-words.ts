/** Each call a run may make: what it did when it made one, and what the task may do with it. */
const CALL_WORDS: Readonly<Record<string, Readonly<Record<string, readonly [did: string, may: string]>>>> = {
  myco_run_curation: { answer: ['Submitted its curation answer', 'Submit a curation answer'] },
  myco_run_map: { get: ['Read the code map', 'Read the code map'], write: ['Wrote the code map', 'Write the code map'] },
  myco_run: { report: ['Reported', 'Report what it did'], state_get: ['Read its saved progress', 'Read its saved progress'], state_set: ['Saved its progress', 'Save its progress'] },
  myco_run_spores: { list: ['Listed spores', 'List spores'], get: ['Read a spore', 'Read a spore'] },
  myco_run_sessions: { list: ['Listed sessions', 'List sessions'], material: ['Read session material', 'Read what a session holds'], title: ['Wrote a session title and summary', 'Write a session’s title and summary'] },
  myco_run_cards: { material: ['Read turns to summarize', 'Read a session’s turns'], get: ['Read a turn in full', 'Read a turn in full'], write: ['Wrote turn summaries', 'Write turn summaries'] },
  myco_run_plans: { resolve: ['Recorded a decision about a plan', 'Record a decision about a plan'] },
  myco_run_learning: { material: ['Read turn summaries', 'Read turn summaries'], get: ['Read a turn in full', 'Read a turn in full'], complete: ['Finished learning from its material', 'Mark its material as learned'] },
  myco_spores: { save: ['Saved a spore', 'Save a spore'], supersede: ['Replaced a spore', 'Replace a spore'], obsolete: ['Retired a spore', 'Retire a spore'], consolidate: ['Combined spores', 'Combine spores'] },
  myco_search: { '*': ['Searched Myco', 'Search Myco'] },
  '/runs/claim': { '*': ['Claimed the run', 'Claim the run'] },
  '/runs/update': { '*': ['Sent its status', 'Send its status'] },
  '/runs/report': { '*': ['Reported', 'Report what it did'] },
  '/runs/embedding-step': { '*': ['Advanced the search index', 'Advance the search index'] },
};
const labels = new Map(Object.entries(CALL_WORDS).flatMap(([tool, ops]) => Object.entries(ops).map(([op, words]) => [`${tool}/${op}`, words] as const)));
const wordsOf = (tool: string, op: string | null) => labels.get(`${tool}/${op ?? '*'}`) ?? labels.get(`${tool}/*`);

/** What a route call's recorded step did, in reader words, by route and step; a step not named here is not described. */
const STEP_WORDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  '/runs/embedding-step': {
    missing: 'made a new source searchable',
    stale: 'refreshed a changed source',
    switch: 'prepared a source for the new search model',
    'passed-over': 'set aside a source it could not index',
    orphans: 'removed an entry whose source is gone',
    hubness: 'checked how evenly search ranks results',
    'vector-page': 'checked part of the index',
    visibility: 'checked what search can find',
    settled: 'found the index up to date',
    scan: 'looked for work to do',
  },
};

/** A route call's recorded step in reader words, or null where its step is unrecorded or not described. */
export function callStepWords(tool: string, op: string | null): string | null {
  return op === null ? null : STEP_WORDS[tool]?.[op] ?? null;
}

/** A call's operation in reader words; unfamiliar operations make no claim about their effect. */
export function callWords(tool: string, op: string | null): string {
  return wordsOf(tool, op)?.[0] ?? 'Called Myco';
}

/** What a task given a call may do with it: "Read the code map". */
export function permissionWords(tool: string, op: string): string {
  return wordsOf(tool, op)?.[1] ?? 'Call Myco';
}

/** The words a refused curation answer names a note body over the length limit with; a run's account reads the cause from them. */
export const CURATION_BODY_OVER_LIMIT = 'is longer than the note body limit';

/** Whether a call submits an answer Myco checks before keeping anything, so a refused one the run corrects is that check at work. */
export function isCheckedAnswer(tool: string, op: string | null): boolean {
  return tool === 'myco_run_curation' && op === 'answer';
}

/** What a refused call was refused for, in reader words, where its recorded refusal names a cause Myco describes; null otherwise. */
export function callRefusalCause(tool: string, op: string | null, message: string): string | null {
  return isCheckedAnswer(tool, op) && message.includes(CURATION_BODY_OVER_LIMIT) ? 'for length' : null;
}
