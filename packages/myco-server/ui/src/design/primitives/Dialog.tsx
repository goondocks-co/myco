import { createContext, forwardRef, useCallback, useContext, useLayoutEffect, useRef, useState, type RefObject, type ComponentPropsWithoutRef, type ElementRef, type HTMLAttributes, type ReactNode } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { cn } from '../../lib/cn';
import { focusRing } from '../lib/classes';
import { claimEscape, useLayer } from '../lib/layers';
import { Button } from './Button';

const ReturnFocus = createContext<RefObject<HTMLElement | null> | null>(null);
/** The dialog around a content: how it closes, whether a request holds it open, and how a part of it holds it. */
const DialogHold = createContext<{ close: () => void; busy: boolean; hold: () => () => void } | null>(null);

function openerTarget(): HTMLElement | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  // A menu or a list is gone once the dialog is open: focus goes back to what opened it.
  const from = active.closest('[role="menu"], [data-opener]');
  const trigger = document.getElementById(from?.getAttribute('data-opener') ?? from?.getAttribute('aria-labelledby') ?? '');
  return trigger ?? active;
}

/**
 * The opener is captured before dialog children mount or receive autofocus. While a footer in it is `busy`, no way out
 * closes it: Escape, the backdrop, the close control and Cancel all wait for the answer. Nothing in it can be changed
 * meanwhile either, so what it shows is what was sent.
 */
export function Dialog({ open, defaultOpen, onOpenChange, ...props }: ComponentPropsWithoutRef<typeof DialogPrimitive.Root>) {
  const [localOpen, setLocalOpen] = useState(defaultOpen ?? false);
  const shown = open ?? localOpen;
  const previous = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  if (shown && !previous.current) opener.current = openerTarget();
  previous.current = shown;
  const [holds, setHolds] = useState(0);
  const busy = holds > 0;
  const hold = useCallback(() => {
    setHolds((held) => held + 1);
    return () => setHolds((held) => held - 1);
  }, []);
  const change = (next: boolean) => {
    if (!next && busy) return;
    setLocalOpen(next);
    onOpenChange?.(next);
  };
  return <ReturnFocus.Provider value={opener}><DialogHold.Provider value={{ close: () => change(false), busy, hold }}>
    <DialogPrimitive.Root {...props} open={shown} onOpenChange={change} />
  </DialogHold.Provider></ReturnFocus.Provider>;
}
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

export interface DialogContentProps extends Omit<ComponentPropsWithoutRef<typeof DialogPrimitive.Content>, 'title'> {
  /** The dialog's heading, which also names it for assistive technology. */
  title: ReactNode;
  /** One line under the title saying what the dialog is for. */
  description?: ReactNode;
  /** Hides the corner close button, for a dialog whose footer carries the only way out. */
  hideClose?: boolean;
}

/** A centred dialog traps focus and returns it to its connected opener or the page. */
export const DialogContent = forwardRef<ElementRef<typeof DialogPrimitive.Content>, DialogContentProps>(
  ({ className, title, description, hideClose = false, children, onOpenAutoFocus, onCloseAutoFocus, onEscapeKeyDown, ...props }, ref) => {
    const opener = useContext(ReturnFocus);
    const dialog = useContext(DialogHold);
    const layer = useLayer<HTMLDivElement>(dialog?.close ?? null);
    return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-scrim" />
      <DialogPrimitive.Content
        ref={(node) => {
          layer(node);
          if (typeof ref === 'function') ref(node);
          else if (ref !== null) ref.current = node;
        }}
        {...(description == null ? { 'aria-describedby': undefined } : {})}
        className={cn(
          'fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100vh-var(--s-12))] w-[calc(100vw-var(--s-8))] max-w-[480px] -translate-x-1/2 -translate-y-1/2 flex-col gap-s4 overflow-y-auto',
          'rounded-card border border-line-strong bg-surface-1 p-s6 text-ink shadow-[var(--shadow-overlay)]',
          className,
        )}
        {...props}
        onOpenAutoFocus={(event) => {
          onOpenAutoFocus?.(event);
        }}
        onEscapeKeyDown={(event) => {
          onEscapeKeyDown?.(event);
          if (!event.defaultPrevented) claimEscape(event);
        }}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event);
          if (event.defaultPrevented) return;
          event.preventDefault();
          const target = opener?.current?.isConnected && opener.current !== document.body
            ? opener.current
            : document.querySelector<HTMLElement>('main, [role="main"]')
              ?? document.querySelector<HTMLElement>('button:not([disabled]), a[href], [tabindex="0"]')
              ?? document.body;
          if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.tabIndex = -1;
          target.focus({ preventScroll: true });
        }}
      >
        <div className="flex flex-col gap-s1 pr-s8">
          <DialogPrimitive.Title className="t-h2 text-ink break-words">{title}</DialogPrimitive.Title>
          {description != null && <DialogPrimitive.Description className="t-small text-muted break-words">{description}</DialogPrimitive.Description>}
        </div>
        <fieldset disabled={dialog?.busy} className="contents">{children}</fieldset>
        {!hideClose && (
          <DialogPrimitive.Close
            aria-label="Close"
            disabled={dialog?.busy}
            className={cn('absolute right-s4 top-s4 inline-flex size-control-sm items-center justify-center rounded-control text-muted hover:bg-surface-2 hover:text-ink disabled:pointer-events-none disabled:opacity-50', focusRing)}
          >
            <X aria-hidden className="size-s4" />
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
    );
  },
);
DialogContent.displayName = 'DialogContent';

export interface DialogFooterProps extends HTMLAttributes<HTMLDivElement> {
  /** Holds the dialog open while the request it made is in flight, so an answer shown only once always has a place to show. */
  busy?: boolean;
}

/** The dialog's actions, right-aligned; the confirming action goes last. */
export function DialogFooter({ className, busy = false, ...props }: DialogFooterProps) {
  const hold = useContext(DialogHold)?.hold;
  useLayoutEffect(() => (busy ? hold?.() : undefined), [busy, hold]);
  return <div className={cn('flex flex-col-reverse gap-s2 pt-s2 sm:flex-row sm:justify-end', className)} {...props} />;
}

/** The way out of a dialog without acting, first in its footer. It closes the dialog as Escape does, and waits while the dialog is busy. */
export function DialogCancel({ children = 'Cancel' }: { children?: ReactNode }) {
  const dialog = useContext(DialogHold);
  return <Button variant="ghost" disabled={dialog?.busy} onClick={dialog?.close}>{children}</Button>;
}

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** What the action will do and, for a paid action, what it will spend. */
  description: ReactNode;
  confirmLabel: string;
  /** The way out without acting, where "Cancel" would read as the action itself, as in "Keep it running". */
  cancelLabel?: string;
  /** `danger` for destructive actions, `primary` for paid or consequential ones. */
  tone?: 'danger' | 'primary';
  onConfirm: () => void;
  pending?: boolean;
  /** Holds the confirm button off while what the person must see before agreeing is not on the dialog yet. */
  confirmDisabled?: boolean;
  /** Why the last attempt failed; the dialog stays open so the failure is seen. */
  error?: string | null;
  children?: ReactNode;
}

/** The confirmation every destructive or paid action passes through. */
export function ConfirmDialog({
  open, onOpenChange, title, description, confirmLabel, cancelLabel = 'Cancel', tone = 'danger', onConfirm, pending = false, confirmDisabled = false, error = null, children,
}: ConfirmDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={title} description={description} hideClose>
        {children}
        {error != null && error !== '' && <p role="alert" className="t-small text-bad">{error}</p>}
        <DialogFooter busy={pending}>
          <DialogCancel>{cancelLabel}</DialogCancel>
          <Button variant={tone} onClick={onConfirm} pending={pending} disabled={confirmDisabled}>{confirmLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
