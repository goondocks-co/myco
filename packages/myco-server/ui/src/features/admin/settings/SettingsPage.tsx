import { useLocation } from 'react-router-dom';
import { CONFIGURABLE_PROFILE_HARNESSES } from '@goondocks/myco-shared/execution-profile';
import { ErrorState, LoadingState, TabLinks } from '../../../design';
import { useIsAdmin } from '../../../hooks/use-me';
import { useSettings } from '../../../hooks/use-settings';
import { DECISION_MODELS_ANCHOR, anchorOf, HEALTH_ANCHORS, machinePath, MEASURES_PATH, MOVED_SETTINGS_SECTIONS, MY_MACHINES_PATH, PEOPLE_PATH, RUN_SIGN_INS_ADDRESS, SETTINGS_PATH, SETTINGS_SECTIONS, type SettingsSectionId } from '../../../routes/nav';
import { AdminPage, AdminSection, useAnchorScroll } from '../AdminFrame';
import { AGENTS_ANCHOR, AgentsPage } from '../agents/AgentsPage';
import { ADVANCED_ANCHOR, ADVANCED_ANCHORS, AdvancedSection, GroupCard } from './AdvancedGroups';
import { ADVANCED_FOLDS, groupsOf, LEAF_GROUPS, type LeafGroup } from './catalogue';
import { Connections } from './Connections';
import { CREDENTIALS_ANCHOR } from './Credentials';
import { Decisions } from './Decisions';
import { GITHUB_ANCHOR } from './GitHubApp';
import { PEOPLE_ANCHORS, PeopleAndMachines, SIGN_IN_ANCHOR } from './PeopleAndMachines';
import { Plugins } from './Plugins';
import { QuickJobs } from './QuickJobs';
import { StorageSection } from './StorageSection';
import { PROJECTS_ANCHOR, Repositories } from './Repositories';
import { TELEMETRY_ANCHOR } from './TelemetryKeys';
import type { LeafRow, SettingsAnswer } from './wire';

const sectionPath = (id: SettingsSectionId): string => SETTINGS_SECTIONS.find((s) => s.id === id)?.to ?? SETTINGS_PATH;

/** The section each anchor a link may name lives on: every settings group's, each Advanced group's, and the parts that are not groups. */
const ANCHOR_SECTION: ReadonlyMap<string, SettingsSectionId> = new Map<string, SettingsSectionId>([
  ...LEAF_GROUPS.map((group) => [group.id, group.section] as const),
  ...ADVANCED_FOLDS.map((fold) => [fold.id, 'advanced'] as const),
  ...ADVANCED_ANCHORS.map(([anchor]) => [anchor, 'advanced'] as const),
  [ADVANCED_ANCHOR, 'advanced'],
  [CREDENTIALS_ANCHOR, 'connections'],
  [TELEMETRY_ANCHOR, 'connections'],
  [DECISION_MODELS_ANCHOR, 'decisions'],
  [AGENTS_ANCHOR, 'agents'],
  ['runners', 'agents'],
  [GITHUB_ANCHOR, 'repositories'],
  [PROJECTS_ANCHOR, 'repositories'],
  ...Object.values(PEOPLE_ANCHORS).map((anchor) => [anchor, 'people'] as const),
]);

/**
 * Where an older `/settings?tab=` link leads: the section that holds that
 * group now, at the group. Keys and the per-project list had tabs of their own.
 */
export function oldTabTarget(tab: string): string {
  if (tab === 'agent') return SETTINGS_PATH;
  if (tab === 'learning') return SETTINGS_PATH;
  if (tab === 'secrets') return `${sectionPath('connections')}#${CREDENTIALS_ANCHOR}`;
  if (tab === 'capabilities') return `${sectionPath('repositories')}#${PROJECTS_ANCHOR}`;
  const anchor = ANCHOR_ALIASES[tab] ?? tab;
  const section = ANCHOR_SECTION.get(anchor);
  return section === undefined ? SETTINGS_PATH : `${sectionPath(section)}#${anchor}`;
}

/** The anchor Health's measures had, which now lead to their own page. */
const MEASURES_ANCHOR = 'measures';
const HEALTH_OWN: ReadonlySet<string> = new Set(Object.values(HEALTH_ANCHORS));

/**
 * Where an address of Health leads now, or null when it is current: an anchor of a part that moved to Settings, under
 * the section that holds it; the measures to their own page, their window kept.
 */
export function healthAddress(search: string, hash: string): string | null {
  const anchor = anchorOf(hash);
  if (anchor === MEASURES_ANCHOR) return `${MEASURES_PATH}${search}`;
  if (anchor === '' || HEALTH_OWN.has(anchor)) return null;
  const section = ANCHOR_SECTION.get(anchor);
  return section === undefined ? null : `${sectionPath(section)}${search}#${anchor}`;
}

/** Anchors an older page named that are now another anchor. */
const ANCHOR_ALIASES: Readonly<Record<string, string>> = {
  'models-advanced': ADVANCED_ANCHOR, people: SIGN_IN_ANCHOR, 'your-machines': PEOPLE_ANCHORS.machines,
  ...Object.fromEntries(['workers', 'agent-order', 'model-sizes', ...CONFIGURABLE_PROFILE_HARNESSES.map((agent) => `${agent.split('-')[0]}-profile`)].map((anchor) => [anchor, AGENTS_ANCHOR])),
};
/** The anchor the sign-ins of Myco's runs had on People and machines; they sit with the runs. */
const RUN_SIGN_INS_FORMER_ANCHOR = 'runs';

/** The anchor that names one machine on People and machines' list; on an older address it leads to that machine's page. */
const MACHINE_ANCHOR = /^machine-(.+)$/;
const MACHINE_LIST_ADDRESSES: readonly string[] = [PEOPLE_PATH, MY_MACHINES_PATH];

/** The section an address of Settings shows, current or older: null for an address Settings never had. */
function sectionAt(pathname: string): SettingsSectionId | null {
  const path = pathname.replace(/(.)\/+$/, '$1');
  return SETTINGS_SECTIONS.find((s) => s.to === path)?.id ?? MOVED_SETTINGS_SECTIONS.find((s) => s.from === path)?.to ?? null;
}

/**
 * Where any Settings address leads now, or null when it is already current: a `?tab=` link to the place that holds
 * that group; an older section's address to the section that took its settings; an anchor, under its current name, on
 * the section that holds it now.
 */
export function settingsAddress(pathname: string, search: string, hash: string): string | null {
  const tab = new URLSearchParams(search).get('tab');
  if (tab !== null) return oldTabTarget(tab);
  const section = sectionAt(pathname);
  if (section === null) return null;
  const moved = MOVED_SETTINGS_SECTIONS.find((s) => s.from === pathname.replace(/(.)\/+$/, '$1'));
  const named = anchorOf(hash) || (moved !== undefined && 'anchor' in moved ? moved.anchor : '');
  if (section === 'people' && named === RUN_SIGN_INS_FORMER_ANCHOR) return RUN_SIGN_INS_ADDRESS;
  const machine = MACHINE_ANCHOR.exec(named);
  if (machine !== null && moved !== undefined && MACHINE_LIST_ADDRESSES.includes(moved.from)) return machinePath(machine[1]!);
  const anchor = ANCHOR_ALIASES[named] ?? named;
  const target = `${sectionPath(ANCHOR_SECTION.get(anchor) ?? section)}${anchor === '' ? '' : `#${anchor}`}`;
  return target === `${pathname}${hash}` ? null : target;
}

/** Where the address of this page leads now, or null when it is current. */
export function useSettingsRedirect(): string | null {
  const { pathname, search, hash } = useLocation();
  return settingsAddress(pathname, search, hash);
}

/** The sections that read the server's settings; the others read their own lists. */
const READS_SETTINGS: ReadonlySet<SettingsSectionId> = new Set(['agents', 'models', 'decisions', 'advanced']);

/**
 * Settings: what this server holds for every member, in nine sections, each at
 * its own address. Every change saves as it is made and says who made it. A member who is not an admin reads People and
 * machines alone.
 */
export function SettingsPage({ section }: { section: SettingsSectionId }) {
  const admin = useIsAdmin();
  const settings = useSettings({ enabled: READS_SETTINGS.has(section) });
  // Connections scrolls to its anchor itself, once its lists have loaded.
  useAnchorScroll(section === 'people' || section === 'repositories' || section === 'storage' || (section !== 'connections' && !settings.isPending));

  const tabs = SETTINGS_SECTIONS.filter((s) => admin || s.id === 'people').map((s) => ({ to: s.to, label: s.label, active: s.id === section }));
  return (
    <AdminPage
      name={`settings-${section}`}
      scope="server"
      title="Settings"
      lede="The few things you decide. Everything else works as it is."
      tabs={<TabLinks label="Settings sections" items={tabs} />}
    >
      {section === 'people' ? <PeopleAndMachines />
        : section === 'repositories' ? <Repositories />
        : section === 'plugins' ? <Plugins />
        : section === 'connections' ? <Connections />
        : section === 'storage' ? <StorageSection />
        : section === 'advanced' && settings.isError ? <AdvancedSection answer={null} rows={new Map()} unread={<ErrorState error={settings.error} onRetry={() => void settings.refetch()} />} />
        : settings.isPending ? <LoadingState label="Loading settings" />
        : settings.isError ? <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
        : section === 'models' ? <ModelsSection answer={settings.data} />
        : section === 'decisions' ? <Decisions rows={rowsOf(settings.data)} />
        : section === 'advanced' ? <AdvancedSection answer={settings.data} rows={rowsOf(settings.data)} />
        : <AgentsPage rows={rowsOf(settings.data)} />}
    </AdminPage>
  );
}

const rowsOf = (answer: SettingsAnswer): ReadonlyMap<string, LeafRow> => new Map(answer.leaves.map((l) => [l.leaf, l]));

/** Titles and search: who answers quick jobs, and the model search reads with. */
function ModelsSection({ answer }: { answer: SettingsAnswer }) {
  const rows = rowsOf(answer);
  const groups = groupsOf('models');
  const own = (id: string): LeafGroup => groups.find((group) => group.id === id)!;
  const search = own('embedding');
  return (
    <>
      <QuickJobs group={own('single-turn')} rows={rows} fact={answer.quickJobs} />
      <AdminSection id={search.id} title={search.label} description={search.note}>
        <GroupCard group={search} rows={rows} />
      </AdminSection>
    </>
  );
}
