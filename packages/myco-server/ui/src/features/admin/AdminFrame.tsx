import { useEffect, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { Card } from '../../design';
import { useIsAdmin } from '../../hooks/use-me';
import { cn } from '../../lib/cn';
import { PageScope, ServerScope } from '../../routes/scope';
import { anchorOf } from '../../routes/nav';

export interface PageHeaderProps {
  title: ReactNode;
  /** One line under the title on what the page is for. */
  lede?: ReactNode;
  /** The page's own actions, beside the title on a wide screen and under it on a phone. */
  actions?: ReactNode;
  /** Which projects the page covers: one, changed beside its title, or every one, said under its lede. */
  scope?: 'project' | 'server';
  /** The row of tabs between a page's sections. */
  tabs?: ReactNode;
}

/**
 * A page's header. With tabs, only the title and the scope beside it stand above them, on one line at every width, so
 * the row is in the same place whichever tab is open; what differs between tabs, the line on what the open one is for
 * and its actions, follows the row.
 */
export function PageHeader({ title, lede, actions, scope, tabs }: PageHeaderProps) {
  const about = (
    <>
      {lede != null && <p className="max-w-measure t-body text-muted break-words">{lede}</p>}
      {scope === 'server' && <ServerScope />}
    </>
  );
  const does = actions != null && <div className="flex shrink-0 flex-wrap items-center gap-s2">{actions}</div>;
  if (tabs == null) return (
    <header className="flex flex-col gap-s4 sm:flex-row sm:items-end sm:justify-between">
      <div className="flex min-w-0 flex-col gap-s2">
        <div className="flex flex-wrap items-center gap-x-s3 gap-y-s2">
          <h1 className="min-w-0 t-display text-ink break-words">{title}</h1>
          {scope === 'project' && <PageScope />}
        </div>
        {about}
      </div>
      {does}
    </header>
  );
  return (
    <header className="flex flex-col gap-s4" data-tabbed-header="">
      <div className="flex min-h-[max(var(--tap),var(--s-8))] items-center gap-s3">
        <h1 className="shrink-0 t-display text-ink">{title}</h1>
        {scope === 'project' && <PageScope className="min-w-0 shrink" />}
      </div>
      {tabs}
      <div className="flex flex-col gap-s4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-s2">{about}</div>
        {does}
      </div>
    </header>
  );
}

export interface AdminPageProps extends PageHeaderProps {
  /** Names the page for the screen checks, as `data-admin-page`. */
  name: string;
  children: ReactNode;
}

/**
 * An admin page's frame: the title, one line on what the page is for, the
 * page's actions, then its sections one under another.
 */
export function AdminPage({ name, children, ...header }: AdminPageProps) {
  return (
    <div className="flex w-full flex-col gap-s8" data-admin-page={name}>
      <PageHeader {...header} />
      {children}
    </div>
  );
}

export interface AdminSectionProps {
  /** The section's anchor, which a link elsewhere may lead to with `#id`. */
  id: string;
  title: ReactNode;
  /** One line on what the section holds. */
  description?: ReactNode;
  /** The section's own actions, at the right of its heading. */
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  /** A section inside another, such as a group folded under Advanced, takes the smaller heading. */
  nested?: boolean;
}

/** One section of an admin page: its heading, one line on what it holds, and its content. */
export function AdminSection({ id, title, description, actions, children, className, nested = false }: AdminSectionProps) {
  const Heading = nested ? 'h3' : 'h2';
  return (
    <section id={id} aria-labelledby={`${id}-title`} className={cn('flex scroll-mt-s6 flex-col', nested ? 'gap-s3' : 'gap-s4', className)}>
      <div className="flex flex-wrap items-end justify-between gap-s3">
        <div className="flex min-w-0 flex-col gap-s1">
          <Heading id={`${id}-title`} className={cn(nested ? 't-h3' : 't-h2', 'text-ink')}>{title}</Heading>
          {description != null && <p className="max-w-measure t-small text-muted">{description}</p>}
        </div>
        {actions != null && <div className="flex shrink-0 flex-wrap gap-s2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export interface SettingRowProps {
  /** The setting's name. With `htmlFor` it is the control's label. */
  label: ReactNode;
  htmlFor?: string;
  /** What the setting does, in one or two lines. */
  note?: ReactNode;
  /** Where the value stands: "Saved by Ada 2h ago", "Server default", or why a save was refused. */
  status?: ReactNode;
  notice?: ReactNode;
  /** Status reads as a refusal. */
  refused?: boolean;
  details?: ReactNode;
  control: ReactNode;
  /** Puts the control under the words at full width, for a text box, a list or a document. */
  stacked?: boolean;
  /** Keeps a small control, such as a switch, beside the words at every width, a phone's included. */
  inline?: boolean;
  /** The setting key this row represents, rendered as `data-setting`. */
  setting?: string;
}

/**
 * One setting: its name, what it does and where its value stands, with the
 * control at the right, or under the words for a control that needs the width.
 * Rows stack into one column on a phone.
 */
export function SettingRow({ label, htmlFor, note, status, notice, refused = false, details, control, stacked = false, inline = false, setting }: SettingRowProps) {
  const words = (
    <div className="flex min-w-0 flex-col gap-s1">
      {htmlFor != null
        ? <label htmlFor={htmlFor} className="t-body font-medium text-ink">{label}</label>
        : <span className="t-body font-medium text-ink">{label}</span>}
      {notice}
      {note != null && <p className="max-w-measure t-small text-muted">{note}</p>}
      {status != null && (
        <p role={refused ? 'alert' : undefined} className={cn('t-meta', refused ? 'text-bad' : 'text-faint')} data-setting-status={setting}>
          {status}
        </p>
      )}
      {details}
    </div>
  );
  return (
    <div
      data-setting={setting}
      className={cn(
        'flex gap-s3 px-s4 py-s4',
        inline ? 'flex-row items-start justify-between gap-s4 sm:gap-s8' : 'flex-col',
        !stacked && !inline && 'sm:flex-row sm:items-start sm:justify-between sm:gap-s8',
      )}
    >
      {words}
      <div className={cn('flex min-w-0 items-center gap-s2', stacked ? 'w-full' : inline ? 'shrink-0 justify-end pt-s1 sm:w-select-wide' : 'sm:w-select-wide sm:shrink-0 sm:justify-end')}>
        {control}
      </div>
    </div>
  );
}

/** A card of setting rows or list rows, divided by lines, edge to edge. */
export function RowCard({ label, children, className }: { label?: string; children: ReactNode; className?: string }) {
  return (
    <Card padding="flush" className={cn('flex flex-col divide-y divide-line', className)} aria-label={label} role={label != null ? 'group' : undefined}>
      {children}
    </Card>
  );
}

/** One row of a list: a name, a line about it, and its state and actions at the right. */
export function ListRow({ id, name, line, children, data }: { id?: string; name: ReactNode; line: ReactNode; children?: ReactNode; data?: string }) {
  return (
    <div id={id} className="flex scroll-mt-s6 flex-col gap-s3 px-s4 py-s4 sm:flex-row sm:items-start sm:justify-between sm:gap-s6" data-list-row={data}>
      <div className="flex min-w-0 flex-col gap-s1">
        <span className="t-body font-medium text-ink break-words">{name}</span>
        <div className="t-small text-muted">{line}</div>
      </div>
      {children != null && <div className="flex shrink-0 flex-wrap items-center gap-s2">{children}</div>}
    </div>
  );
}

/** The closing row of a list: one line on what adding means, and the button that adds. */
export function AddRow({ words, children }: { words: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-s3 px-s4 py-s4 sm:flex-row sm:items-center sm:justify-between sm:gap-s6">
      <p className="max-w-measure t-small text-muted">{words}</p>
      {children != null && <div className="shrink-0">{children}</div>}
    </div>
  );
}

/** What a member who is not an admin sees in place of a page that only an admin uses. */
export const ADMIN_ONLY_WORDS = 'This page is for an admin of this server. Ask one to make the change.';

/**
 * A page only an admin uses. A member who is not one is told so, and none of
 * the page mounts, so nothing it would read is asked for.
 */
export function AdminOnly({ title, children }: { title: string; children: ReactNode }) {
  if (useIsAdmin()) return <>{children}</>;
  return (
    <div className="flex w-full flex-col gap-s6" data-admin-page="admin-only">
      <h1 className="min-w-0 t-display text-ink break-words">{title}</h1>
      <Card className="flex flex-col gap-s2" data-testid="admin-only">
        <p className="t-body text-ink-2">{ADMIN_ONLY_WORDS}</p>
      </Card>
    </div>
  );
}

/** How long a page that is still filling in keeps its anchored section in place. */
const ANCHOR_HOLD_MS = 5_000;
/** What a reader does to move the page themselves. */
const READER_MOVES = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;

/**
 * Scrolls to the element the address's `#anchor` names once `ready` says the
 * page has drawn it, and again whenever the anchor changes. A part above it that
 * draws later moves it, so it is brought back each time the page changes height,
 * until the reader moves the page or a short while has passed.
 */
export function useAnchorScroll(ready: boolean): void {
  const { hash } = useLocation();
  useEffect(() => {
    if (!ready || hash.length < 2) return;
    const scroll = () => document.getElementById(anchorOf(hash))?.scrollIntoView?.({ block: 'start' });
    scroll();
    if (typeof ResizeObserver === 'undefined') return;
    const height = new ResizeObserver(scroll);
    height.observe(document.body);
    const stop = () => {
      height.disconnect();
      window.clearTimeout(timer);
      for (const move of READER_MOVES) window.removeEventListener(move, stop, true);
    };
    const timer = window.setTimeout(stop, ANCHOR_HOLD_MS);
    for (const move of READER_MOVES) window.addEventListener(move, stop, { capture: true, passive: true });
    return stop;
  }, [ready, hash]);
}
