import { KNOWLEDGE_SUFFIX, PLANS_SUFFIX, CODE_MAP_SUFFIX, SEARCH_CHECK_SUFFIX, SPORE_SUFFIX, PLAN_SUFFIX, SESSIONS_SUFFIX, WORK_SUFFIX, TASKS_SUFFIX, RUN_SUFFIX, PROJECT_SETTINGS_SUFFIX, RUNNERS_PATH, RUNS_PATH, SETTINGS_PATH, HEALTH_PATH, MACHINES_PATH, RUNNER_MACHINES_PATH, PLACEMENT_PATH, MEASURES_PATH, SETTINGS_SECTIONS, MOVED_SETTINGS_SECTIONS } from './declarations';
export { KNOWLEDGE_SUFFIX, PLANS_SUFFIX, CODE_MAP_SUFFIX, SEARCH_CHECK_SUFFIX, SPORE_SUFFIX, PLAN_SUFFIX, SESSIONS_SUFFIX, WORK_SUFFIX, TASKS_SUFFIX, RUN_SUFFIX, PROJECT_SETTINGS_SUFFIX, PEOPLE_PATH, RUNNERS_PATH, RUNS_PATH, SETTINGS_PATH, HEALTH_PATH, MY_MACHINES_PATH, MACHINES_PATH, RUNNER_MACHINES_PATH, PLACEMENT_PATH, MEASURES_PATH, SETTINGS_SECTIONS, MOVED_SETTINGS_SECTIONS } from './declarations';
import {
  Activity, Bot, FolderKanban, MessageSquare, Settings2, SlidersHorizontal, Sprout, Sun, type LucideIcon,
} from 'lucide-react';

/** A page under a project, reached at `/p/:project<suffix>`. */
export interface ProjectPage {
  label: string;
  icon: LucideIcon;
  /** The path after `/p/:project`; the empty string is the project's home. */
  suffix: string;
  /** Shown only to an admin: every route behind the page is an admin's. */
  admin?: true;
  /** The other paths under a project that belong to this page: its sections and the records it lists. */
  also?: readonly string[];
  /** Paths that span the server and belong to this page, with every path beneath them: its server-wide tabs. */
  server?: readonly string[];
  /** Reached from somewhere other than the nav: a project's settings open from Projects and from the project's pages. */
  unlisted?: true;
}

/** Where each part of a project's settings sits on its page. */
export const PROJECT_SETTINGS_ANCHORS = {
  people: 'people',
  capabilities: 'capabilities',
  repository: 'repository',
  accessKeys: 'access-keys',
  releases: 'release-tracking',
} as const;

/** The pages under a project, in nav order. */
export const PROJECT_PAGES: readonly ProjectPage[] = [
  { label: 'Today', icon: Sun, suffix: '' },
  { label: 'Sessions', icon: MessageSquare, suffix: SESSIONS_SUFFIX },
  { label: 'Knowledge', icon: Sprout, suffix: KNOWLEDGE_SUFFIX, also: [PLANS_SUFFIX, CODE_MAP_SUFFIX, SEARCH_CHECK_SUFFIX, SPORE_SUFFIX, PLAN_SUFFIX], server: [MEASURES_PATH] },
  { label: 'Myco’s work', icon: Bot, suffix: WORK_SUFFIX, also: [RUN_SUFFIX, TASKS_SUFFIX], server: [RUNS_PATH, RUNNERS_PATH] },
  { label: 'Project settings', icon: SlidersHorizontal, suffix: PROJECT_SETTINGS_SUFFIX, admin: true, unlisted: true },
];

/** The pages under a project the nav lists, in its order. */
export const NAV_PAGES: readonly ProjectPage[] = PROJECT_PAGES.filter((page) => page.unlisted !== true);

/** Whether a path that spans the server is one of a page's own server-wide paths, or beneath one. */
const onServerPath = (page: ProjectPage, pathname: string): boolean =>
  (page.server ?? []).some((path) => pathname === path || pathname.startsWith(`${path}/`));

/** Whether a page's suffix, or one of the paths that belong to it, is this one. */
function owns(page: ProjectPage, suffix: string): boolean {
  return page.suffix === suffix || (page.also ?? []).includes(suffix);
}

/** The nav page a suffix belongs to. */
export function pageOf(suffix: string): ProjectPage | undefined {
  return PROJECT_PAGES.find((page) => owns(page, suffix));
}

/**
 * Where a record's list lives: a spore's article belongs to the spores, a
 * plan's page to the plans board, a run to Myco's work. A switch or a clear of the project from a
 * record leads to its list.
 */
const LIST_OF: Readonly<Record<string, string>> = { [SPORE_SUFFIX]: KNOWLEDGE_SUFFIX, [PLAN_SUFFIX]: PLANS_SUFFIX, [RUN_SUFFIX]: WORK_SUFFIX };

function listSuffix(pathname: string): string {
  const suffix = pageSuffix(pathname);
  return LIST_OF[suffix] ?? suffix;
}

/**
 * Whether a nav page is the one open: its own path or one of the paths that
 * belong to it, under a project or in its all-projects form.
 */
export function pageIsOpen(page: ProjectPage, pathname: string, forms: Readonly<Record<string, string>> = ALL_PROJECTS_FORMS): boolean {
  if (projectOf(pathname) !== null) return owns(page, pageSuffix(pathname));
  if (onServerPath(page, pathname.replace(/(.)\/+$/, '$1'))) return true;
  const suffix = allProjectsSuffix(pathname, forms);
  return suffix !== null && owns(page, suffix);
}

/** The pages on a phone's bottom bar; the rest are under More. */
export const PHONE_PAGES: readonly ProjectPage[] = NAV_PAGES.slice(0, 3);

/** A page for the whole server. */
export interface ServerPage {
  label: string;
  icon: LucideIcon;
  to: string;
}

/** Where each part of Health sits on its page: whether the server is well, its updates, and what needs you. */
export const HEALTH_ANCHORS = {
  needsYou: 'needs-you',
  status: 'status',
  updates: 'updates',
  diagnostics: 'diagnostics',
} as const;
/** Which release this server runs, what keeps it up to date and what the last update did, on Health. */
/** The file that describes the server, to attach to a report. */
export const DIAGNOSTICS_ADDRESS = `${HEALTH_PATH}#${HEALTH_ANCHORS.diagnostics}`;
export const SERVER_UPDATES_ADDRESS = `${HEALTH_PATH}#${HEALTH_ANCHORS.updates}`;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id'];

/** Settings › People and machines: who can sign in, and the machines that write here or run Myco's work. */
export const PEOPLE_SETTINGS_PATH = SETTINGS_SECTIONS.find((section) => section.id === 'people')!.to;
/** The machines, under Settings › People and machines. */
export const MACHINES_ADDRESS = `${PEOPLE_SETTINGS_PATH}#machines`;
/** The anchor a location's hash names, decoded; a hash that does not decode names itself as written. */
export function anchorOf(hash: string): string {
  const raw = hash.replace(/^#/, '');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** The sign-ins of Myco's own runs, with the runs. */
export const RUN_SIGN_INS_ANCHOR = 'run-sign-ins';
export const RUN_SIGN_INS_ADDRESS = `${RUNS_PATH}#${RUN_SIGN_INS_ANCHOR}`;
const ADVANCED_PATH = SETTINGS_SECTIONS.find((section) => section.id === 'advanced')!.to;
/** Settings › Advanced › Backups: how the server is backed up, beside the settings that control it. */
export const BACKUPS_ADDRESS = `${ADVANCED_PATH}#backups`;
/** Settings › Advanced › Upkeep: search upkeep, housekeeping and the store checks, each with a way to run it now. */
export const UPKEEP_ADDRESS = `${ADVANCED_PATH}#upkeep`;
/** How often this server backs itself up, under Settings › Advanced › Backups. */
export const BACKUP_SCHEDULE_ADDRESS = `${ADVANCED_PATH}#backup`;
/** The store check schedule, under Settings › Advanced › Upkeep. */
export const CHECK_SCHEDULE_ADDRESS = `${ADVANCED_PATH}#maintenance`;
/** How full the database is, and the plan that limits it. */
export const STORAGE_ADDRESS = SETTINGS_SECTIONS.find((section) => section.id === 'storage')!.to;
const STORED_KEYS_ANCHOR = 'credentials';
/** Every login and key, under Settings › Connections. */
export const STORED_KEYS_ADDRESS = `${SETTINGS_SECTIONS.find((section) => section.id === 'connections')!.to}#${STORED_KEYS_ANCHOR}`;
/** The provider and model that make text searchable. */
export const SEARCH_MODEL_ADDRESS = `${SETTINGS_SECTIONS.find((section) => section.id === 'models')!.to}#embedding`;
/** Who answers quick jobs, under Settings › Titles and search. */
export const QUICK_JOBS_ADDRESS = `${SETTINGS_SECTIONS.find((section) => section.id === 'models')!.to}#single-turn`;
/** Which decision model answers, under Settings › Decisions. */
export const DECISION_MODELS_ANCHOR = 'decision-models';
export const DECISION_MODELS_ADDRESS = `${SETTINGS_SECTIONS.find((section) => section.id === 'decisions')!.to}#${DECISION_MODELS_ANCHOR}`;
/** Who does Myco's work and with which login, the list Settings opens on. */
export const AGENTS_ADDRESS = SETTINGS_PATH;
/** Every project, listed with its session count. */
export const PROJECTS_PATH = '/projects';

/**
 * The nav foot of an admin. Health carries the count of what needs an admin.
 */
export const ADMIN_PAGES: readonly ServerPage[] = [
  { label: 'Projects', icon: FolderKanban, to: PROJECTS_PATH },
  { label: 'Settings', icon: Settings2, to: SETTINGS_PATH },
  { label: 'Health', icon: Activity, to: HEALTH_PATH },
];

/** The nav foot of a member who is not an admin: the one part of Settings every member reads. */
export const MEMBER_PAGES: readonly ServerPage[] = [
  { label: 'Settings', icon: Settings2, to: PEOPLE_SETTINGS_PATH },
];

/**
 * The pages that have an all-projects form, by the suffix of their per-project
 * one. The scope switcher offers "All projects" only on one of these: until a page
 * has a form that spans every project, there is nothing to lead it to.
 */
export const ALL_PROJECTS_FORMS: Readonly<Record<string, string>> = {
  '': '/',
  '/sessions': '/sessions',
  [KNOWLEDGE_SUFFIX]: KNOWLEDGE_SUFFIX,
  [PLANS_SUFFIX]: PLANS_SUFFIX,
  [WORK_SUFFIX]: WORK_SUFFIX,
  [TASKS_SUFFIX]: TASKS_SUFFIX,
};

/** The suffix of the page whose all-projects form is at this path, or null when the path is no such form. */
export function allProjectsSuffix(pathname: string, forms: Readonly<Record<string, string>> = ALL_PROJECTS_FORMS): string | null {
  const path = pathname.replace(/(.)\/+$/, '$1');
  return Object.entries(forms).find(([, form]) => form === path)?.[0] ?? null;
}

/** Where a list leads under the chosen scope: under that project, or its all-projects form when `chosen` is null. */
export function listHref(suffix: string, chosen: string | null): string {
  return chosen === null ? ALL_PROJECTS_FORMS[suffix] ?? '/' : projectPath(chosen, suffix);
}

/**
 * The scope a path chooses by being open: null for a list across every project, the project for a list of one. A
 * record, a page drawn per project and a page for the whole server choose none, which is undefined.
 */
export function scopeChosenBy(pathname: string): string | null | undefined {
  const projectId = projectOf(pathname);
  if (projectId === null) return allProjectsSuffix(pathname) === null ? undefined : null;
  return ALL_PROJECTS_FORMS[underProject(pathname) ?? ''] === undefined ? undefined : projectId;
}

/**
 * The query parameters that filter a list. They survive a change of project, so
 * a filtered list stays filtered; anything else (the open tab, the turn, the
 * page offset) belongs to the record or the page left behind and is dropped.
 */
export const FILTER_KEYS: readonly string[] = ['q', 'agent', 'member', 'type', 'status', 'state', 'window', 'branch', 'day', 'outcome'];

const PROJECT_PATH = /^\/p\/([^/]+)(?:\/([^/]+))?/;

/** The project a path is scoped to, or null for a page that spans the server. */
export function projectOf(pathname: string): string | null {
  const match = PROJECT_PATH.exec(pathname);
  if (match === null) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return match[1]!;
  }
}

/** The path under `/p/:project` with no trailing slash, or null for a path under no project. */
export function underProject(pathname: string): string | null {
  const match = /^\/p\/[^/]+(.*)$/.exec(pathname);
  return match === null ? null : match[1]!.replace(/\/+$/, '');
}

/**
 * The page under a project a path is on (`/sessions`, `/knowledge/map`), without
 * the record it names, or '' for the project's home. A page whose suffix runs
 * over more than one segment is matched whole; any other path is its first.
 */
export function pageSuffix(pathname: string): string {
  const match = PROJECT_PATH.exec(pathname);
  if (match === null) return '';
  const rest = pathname.slice(`/p/${match[1]}`.length).replace(/\/+$/, '');
  const long = PROJECT_PAGES.flatMap((p) => [p.suffix, ...(p.also ?? [])]).filter((suffix) => suffix.split('/').length > 2);
  const whole = long.find((suffix) => rest === suffix || rest.startsWith(`${suffix}/`));
  if (whole !== undefined) return whole;
  const section = match[2] ?? '';
  return section === '' ? '' : `/${section}`;
}

/** `/p/:project<suffix>`, with the project id encoded. */
export function projectPath(projectId: string, suffix = ''): string {
  return `/p/${encodeURIComponent(projectId)}${suffix}`;
}

/** One runner's own page: its recent runs and check-ins. */
export function runnerPath(runnerId: string): string {
  return `${RUNNERS_PATH}/${encodeURIComponent(runnerId)}`;
}

/** One machine's page, by the machine id its sign-ins and its runner registration carry. */
export function machinePath(machineId: string): string {
  return `${MACHINES_PATH}/${encodeURIComponent(machineId)}`;
}

/**
 * A runner registration's place on a machine page: its card on the page of the machine its registration is bound to, or
 * the runner's own page where none is bound.
 */
export function runnerMachinePath(runner: { id: string; machineId: string | null }): string {
  return runner.machineId == null ? `${RUNNER_MACHINES_PATH}/${encodeURIComponent(runner.id)}` : `${machinePath(runner.machineId)}#runner-${encodeURIComponent(runner.id)}`;
}

/** Where one run of Myco's work opens: its panel over the project's work. */
export function runPath(projectId: string, runId: string): string {
  return projectPath(projectId, `${RUN_SUFFIX}/${encodeURIComponent(runId)}`);
}

/** The filters of a query string, in the order they were given. */
export function keptFilters(search: string): string {
  const kept = new URLSearchParams();
  for (const [key, value] of new URLSearchParams(search)) if (FILTER_KEYS.includes(key)) kept.append(key, value);
  const out = kept.toString();
  return out === '' ? '' : `?${out}`;
}

/**
 * Where picking a project in the scope switcher leads: the same page under that
 * project, keeping the list's filters and dropping the record that was open.
 * From a page's all-projects form it leads to the same page under the project,
 * filters kept; from any other page that spans the server, to the project's
 * home.
 */
export function switchProjectHref(location: { pathname: string; search: string }, projectId: string): string {
  if (projectOf(location.pathname) === null) {
    const suffix = allProjectsSuffix(location.pathname);
    return suffix === null ? projectPath(projectId) : `${projectPath(projectId, suffix)}${keptFilters(location.search)}`;
  }
  return `${projectPath(projectId, listSuffix(location.pathname))}${keptFilters(location.search)}`;
}

/** Where "All projects" in the scope switcher leads: the page's all-projects form, or null when the page has none yet. */
export function clearProjectHref(
  location: { pathname: string; search: string },
  forms: Readonly<Record<string, string>> = ALL_PROJECTS_FORMS,
): string | null {
  if (projectOf(location.pathname) === null) return null;
  const all = forms[listSuffix(location.pathname)];
  return all === undefined ? null : `${all}${keptFilters(location.search)}`;
}

const SERVER_TITLES: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.entries(ALL_PROJECTS_FORMS).map(([suffix, form]) => [form.replace(/\/+$/, ''), pageOf(suffix)?.label ?? 'Not found'])),
  [PROJECTS_PATH]: 'Projects',
  [MEASURES_PATH]: 'Is Myco helping?',
  [RUNS_PATH]: 'Myco’s work',
  [RUNNERS_PATH]: 'Myco’s work',
  ...Object.fromEntries(ADMIN_PAGES.map((page) => [page.to, page.label])),
  ...Object.fromEntries(SETTINGS_SECTIONS.map((section) => [section.to, 'Settings'])),
  ...Object.fromEntries(MOVED_SETTINGS_SECTIONS.map((section) => [section.from, 'Settings'])),
};

/** The page a path shows, in the words of the nav. */
export function titleOf(pathname: string): string {
  if (projectOf(pathname) !== null) {
    return pageOf(pageSuffix(pathname))?.label ?? 'Not found';
  }
  const path = pathname.replace(/\/+$/, '');
  if (path.startsWith(`${RUNNERS_PATH}/`)) return 'Myco’s work';
  if (path.startsWith(`${MACHINES_PATH}/`) || path.startsWith(`${RUNNER_MACHINES_PATH}/`) || path === PLACEMENT_PATH) return 'Settings';
  return SERVER_TITLES[path] ?? 'Not found';
}

/** The repository section, optionally opening its connection form. */
export function projectRepositoryPath(projectId: string, connect = false): string {
  return `${projectPath(projectId, PROJECT_SETTINGS_SUFFIX)}${connect ? '?connect=repository' : ''}#${PROJECT_SETTINGS_ANCHORS.repository}`;
}
