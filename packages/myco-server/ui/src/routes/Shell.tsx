import { useEffect, useState, type ReactNode } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { Search } from 'lucide-react';
import {
  AccountMenu, AppShell, BottomBar, Brand, ErrorState, IconButton, NavCollapseToggle, NavItem, NavSection, SearchTrigger,
  Sidebar, StatusChip, useNavRail, useSearchShortcut, useShellMenu,
} from '../design';
import { Search as SearchPanel } from '../features/search/Search';
import { ServerUpdatingNotice } from '../components/server-updating';
import { useSignOut } from '../components/sign-out';
import { useAttention } from '../hooks/use-attention';
import { useUncaptured } from '../hooks/use-uncaptured';
import { needsYouCount } from '../features/today/NeedsYou';
import { useServerItems } from '../hooks/use-needs-you';
import { LiveRefresh } from '../hooks/use-live';
import { useIsAdmin, useMe } from '../hooks/use-me';
import { useProjects } from '../hooks/use-projects';
import { useNow } from '../hooks/use-today';
import { chooseProject, readLastProject, rememberProject } from '../lib/project-memory';
import { memberDisplayName } from '../lib/member-name';
import { NotAMember } from '../pages/NotAMember';
import {
  ADMIN_PAGES, HEALTH_PATH, listHref, MEMBER_PAGES, NAV_PAGES, pageIsOpen, PHONE_PAGES, projectOf, scopeChosenBy, titleOf,
} from './nav';
import { chosenScope, scopeProjects } from './scope';

/**
 * The signed-in dashboard: the shell around every page, with the nav, search
 * and the account menu. The nav lists pages only; which projects a page shows
 * is said and changed in the page's own header. The nav's links follow the
 * scope last chosen, by opening a list or by the switcher: a record names its
 * project and leaves the choice as it was.
 */
export function Shell() {
  const me = useMe();
  const member = me.data?.member ?? null;
  // Projects are read only for a member; a signed-in non-member sees how to become one instead.
  const projects = useProjects({ enabled: member !== null });
  const admin = useIsAdmin();
  const location = useLocation();
  const [searchOpen, setSearchOpen] = useState(false);
  const leaving = useSignOut();
  useSearchShortcut(() => setSearchOpen((open) => !open));

  const all = projects.data?.projects ?? [];
  const inPath = projectOf(location.pathname);
  const current = inPath === null ? undefined : all.find((p) => p.projectId === inPath);
  useEffect(() => { if (current) rememberProject(current.projectId); }, [current]);
  const here = scopeChosenBy(location.pathname);
  const choosing = here !== undefined && (here === null || current !== undefined);
  useEffect(() => { if (choosing) chooseProject(here); }, [choosing, here]);

  if (me.isError && me.data === undefined) return <ErrorState error={me.error} onRetry={() => void me.refetch()} />;
  if (me.data && member === null) return <NotAMember login={me.data.login} membership={me.data.membership} />;

  // An archived project is never the nav's fallback, unless it is the one open.
  const listed = scopeProjects(all, current?.projectId ?? null);
  const remembered = readLastProject();
  const scope = current ?? listed.find((p) => p.projectId === remembered) ?? listed[0];
  const chosen = chosenScope(location.pathname, all);
  const pages = NAV_PAGES.filter((page) => admin || page.admin !== true);
  const name = memberDisplayName(member, me.data?.login);

  const account = (placement: 'row' | 'rail' | 'header') => (
    <AccountMenu
      name={name}
      login={me.data?.login}
      role={me.data?.owner === true ? 'Owner' : member?.role === 'admin' ? 'Admin' : 'Member'}
      onSignOut={leaving.signOut}
      compact={placement !== 'row'}
      align={placement === 'header' ? 'end' : 'start'}
      side={placement === 'rail' ? 'right' : undefined}
    />
  );

  const sidebar = (
    <ShellSidebar
      pages={scope === undefined ? [] : pages.map((page) => ({ ...page, to: listHref(page.suffix, chosen), active: pageIsOpen(page, location.pathname) }))}
      admin={admin}
      account={(rail) => account(rail ? 'rail' : 'row')}
      onSearch={() => setSearchOpen(true)}
    />
  );

  return (
    <AppShell
      sidebar={sidebar}
      title={titleOf(location.pathname)}
      headerActions={(
        <>
          <IconButton label="Search" onClick={() => setSearchOpen(true)}>
            <Search aria-hidden className="size-[18px]" />
          </IconButton>
          {account('header')}
        </>
      )}
      bottomBar={scope === undefined ? undefined : (
        <BottomBar items={PHONE_PAGES.map((page) => ({ label: page.label, icon: page.icon, to: listHref(page.suffix, chosen), active: pageIsOpen(page, location.pathname) }))} />
      )}
      overlay={(
        <SearchPanel
          key={inPath ?? ''}
          open={searchOpen}
          onOpenChange={setSearchOpen}
          project={scope === undefined ? null : { projectId: scope.projectId, name: scope.name }}
          scoped={current !== undefined}
          projectName={(id) => all.find((p) => p.projectId === id)?.name ?? null}
        />
      )}
    >
      {/* The page starts its own reads at once, beside the projects' read, rather than after it: a page that needs a
          project's name shows it when the list arrives, and one whose project the list lacks says not found then. */}
      <LiveRefresh projectId={current?.projectId ?? null} enabled={inPath === null || projects.data !== undefined} />
      {leaving.notice}
      <ServerUpdatingNotice admin={admin} />
      {projects.isError ? <ErrorState error={projects.error} onRetry={() => void projects.refetch()} /> : <Outlet />}
    </AppShell>
  );
}

interface ShellSidebarProps {
  pages: ReadonlyArray<(typeof NAV_PAGES)[number] & { to: string; active: boolean }>;
  admin: boolean;
  /** The account menu, as an avatar alone when the nav is a rail. */
  account: (rail: boolean) => ReactNode;
  onSearch: () => void;
}

/** The nav column's contents, the same in the column and in the drawer. */
function ShellSidebar({ pages, admin, account, onSearch }: ShellSidebarProps) {
  const { closeMenu } = useShellMenu();
  const { collapsed } = useNavRail();
  return (
    <Sidebar
      top={(
        <>
          <div className={collapsed ? 'flex flex-col items-center gap-s2' : 'flex items-center justify-between gap-s2'}>
            <Brand compact={collapsed} onNavigate={closeMenu} />
            <NavCollapseToggle />
          </div>
          <SearchTrigger onOpen={() => { closeMenu(); onSearch(); }} />
          {pages.length > 0 && (
            <NavSection label="Pages">
              {pages.map((page) => (
                <NavItem key={page.label} to={page.to} label={page.label} icon={page.icon} active={page.active} onNavigate={closeMenu} />
              ))}
            </NavSection>
          )}
        </>
      )}
      foot={(
        <NavSection label={admin ? 'Admin' : 'Server'}>
          {(admin ? ADMIN_PAGES : MEMBER_PAGES).map((page) => (
            <NavItem
              key={page.to}
              to={page.to}
              label={page.label}
              icon={page.icon}
              badge={page.to === HEALTH_PATH ? <NeedsYouCount /> : undefined}
              onNavigate={closeMenu}
            />
          ))}
        </NavSection>
      )}
      account={account(collapsed)}
    />
  );
}

/**
 * How many things need an admin, beside Health in the nav: the same count the Needs you list says, nothing while the
 * answer is unread or empty. Only an admin's nav renders it, so a member's browser never asks.
 */
function NeedsYouCount() {
  const attention = useAttention({ enabled: true });
  const repositories = useUncaptured({ enabled: true });
  const server = useServerItems({ enabled: true, now: useNow() });
  const count = needsYouCount(attention.data, repositories.data?.items, server.items);
  if (count === 0) return null;
  return (
    <>
      <StatusChip tone="warn" data-needs-you-count="" aria-hidden>{count}</StatusChip>
      <span className="sr-only">, {count} {count === 1 ? 'thing needs' : 'things need'} you</span>
    </>
  );
}
