import { useState } from 'react';
import { X } from 'lucide-react';
import { Button, IconButton, Input, Select, Switch, Textarea } from '../../../design';
import { permissionOf, useMe } from '../../../hooks/use-me';
import { isSettingsConflict, settingsRefusalText, useSettingsActions } from '../../../hooks/use-settings';
import { SettingRow } from '../AdminFrame';
import { StoredValue } from '../StoredValue';
import { useMemberNames } from '../members';
import type { LeafField } from './catalogue';
import { isRetired } from './retired';
import { EmbeddingRow } from './EmbeddingFields';
import type { LeafRow } from './wire';
import { agoWords } from '@goondocks/myco-shared/time-words';

/** A setting's unit beside this value: "hour" for 1, "hours" for any other. */
const unitOf = (unit: string, value: unknown): string => Number(value) === 1 && value !== '' ? unit.replace(/s$/, '') : unit;

/** A value in the words its row shows: on or off, a number with its unit, an option's label, or none. */
function valueWords(field: LeafField, value: unknown): string {
  if (field.kind === 'toggle') return value === true ? 'on' : 'off';
  if (field.kind === 'patterns') return Array.isArray(value) && value.length > 0 ? value.map(String).join(', ') : 'none';
  if (value === null || value === undefined || value === '') return field.unlimited === true ? 'no limit' : 'none';
  if (typeof value === 'object') return Object.keys(value).length === 0 ? 'none' : `overrides for ${Object.keys(value).join(', ')}`;
  return `${field.optionLabels?.[String(value)] ?? String(value)}${field.unit !== undefined ? ` ${unitOf(field.unit, value)}` : ''}`;
}

/** The effective value a blank override leaves in use. */
function emptyText(field: LeafField, row: LeafRow | undefined): string {
  if (row === undefined || row.state === 'unknown') return 'Not known';
  if (row.effective === null && field.unset !== undefined && field.kind === 'select') return 'Choose one';
  if (row.effective === null) return field.unlimited === true ? 'No limit' : 'Not set';
  return valueWords({ ...field, unit: undefined }, row.effective);
}

/** The consumer's value and source, followed by its reason and the saved override's attribution. */
export function effectiveWords(field: LeafField, row: LeafRow | undefined, name: string | null = null): string {
  if (row === undefined) return 'Myco has not reported what this setting uses.';
  if (row.source === 'unset' && row.state !== 'unknown' && field.unset !== undefined) {
    return row.effective === null ? field.unset : [`Myco uses ${valueWords(field, row.effective)}.`, row.reason].filter(Boolean).join(' ');
  }
  const sources = { configured: 'stored value', default: 'server default', 'task-override': 'per-task override', platform: 'platform', derived: 'built into Myco', unset: 'not set', invalid: 'stored value does not apply', 'member-cache': 'confirmed by the machine' };
  const inactive = row.state === 'inactive';
  const verb = field.kind === 'toggle' ? `${inactive ? 'this' : 'This'} setting is` : 'Myco uses';
  const active = row.state === 'unknown' ? 'The effective value is not known.' : `${inactive ? 'When active, ' : ''}${verb} ${field.kind === 'textarea' && typeof row.effective === 'string' && row.effective !== '' ? 'the text shown' : valueWords(field, row.effective)} (${sources[row.source]}).`;
  return [active, row.reason, row.configured ? `It was ${savedWords(row, name).replace(/^Saved/, 'saved')}.` : null].filter(Boolean).join(' ');
}

/** A leaf's value in its editable text form. */
const textOf = (field: LeafField, value: unknown): string => {
  if (value === null || value === undefined) return '';
  if (field.kind === 'json') return JSON.stringify(value, null, 2);
  return String(value);
};

/**
 * Where a value stands: who saved it and when, in words, never an id; or, with
 * nothing stored, the server's default and what it is.
 */
export function savedWords(row: LeafRow | undefined, name: string | null, now: number = Date.now(), defaults: string | null = null): string {
  if (row === undefined || !row.configured) return defaults === null ? 'Server default' : `Server default: ${defaults}`;
  const when = row.updatedAt === null ? null : agoWords(row.updatedAt, now);
  if (name !== null) return when === null ? `Saved by ${name}` : `Saved by ${name} · ${when}`;
  return when === null ? 'Saved' : `Saved ${when}`;
}

/** The kinds whose control needs the row's width: text a person reads and writes at length. */
const STACKED: ReadonlySet<LeafField['kind']> = new Set(['text', 'textarea', 'json', 'patterns']);

/**
 * One setting's row and control. Each change writes that leaf alone: a switch
 * or a pick at once, a typed value when the field is left or Enter is pressed,
 * a document or a long text on Save. A setting nothing reads, or one the viewer
 * may not change, is shown and never offered.
 *
 * The catalogue holds no read-only `select` or `textarea` today.
 */
export function LeafControl({ field, row }: { field: LeafField; row: LeafRow | undefined }) {
  if (field.kind === 'embedding-provider' || field.kind === 'embedding-model' || field.kind === 'embedding-endpoint') return <EmbeddingRow field={field} row={row} />;
  return <ValueControl field={field} row={row} />;
}

/** A setting whose value is written on its own. */
function ValueControl({ field, row }: { field: LeafField; row: LeafRow | undefined }) {
  const actions = useSettingsActions();
  const settingPermission = permissionOf(useMe().data, 'settings');
  const admin = settingPermission.allowed;
  const retired = isRetired(field, row);
  const locked = field.readOnly === true || retired || !admin || row === undefined || row.state === 'unknown';
  const nameOf = useMemberNames();
  const [draft, setDraft] = useState<string | null>(null);
  const [draftRevision, setDraftRevision] = useState<number | undefined>(undefined);
  const edit = (value: string) => { if (draft === null) setDraftRevision(row === undefined ? undefined : Number(row.revision)); setDraft(value); };
  const clearDraft = () => { setDraft(null); setDraftRevision(undefined); };
  const refused = (err: unknown) => { if (isSettingsConflict(err)) clearDraft(); setError(settingsRefusalText(err)); };
  const [error, setError] = useState<string | null>(null);
  const value = row?.effective ?? null;
  const editable = row?.configured ? (row.editableValue ?? row.stored) : null;
  const shown = draft ?? textOf(field, field.readOnly === true ? value : editable);
  const id = `leaf-${field.leaf}`;
  const pending = actions.setLeaf.isPending || actions.resetLeaf.isPending || actions.repairDocument.isPending;

  const save = (next: unknown) => {
    setError(null);
    if (locked) return;
    actions.setLeaf.mutate({ leaf: field.leaf, value: next, revision: draftRevision ?? (row === undefined ? undefined : Number(row.revision)) }, {
      onError: refused,
      onSuccess: clearDraft,
    });
  };
  const reset = () => {
    setError(null);
    if (locked) return;
    actions.resetLeaf.mutate({ leaf: field.leaf, revision: row === undefined ? undefined : Number(row.revision) }, {
      onError: refused,
      onSuccess: clearDraft,
    });
  };
  const commitText = () => {
    if (draft === null || locked) return;
    if (field.kind === 'number') {
      const n = Number(draft);
      if (draft.trim() === '' || !Number.isFinite(n)) { setError('Enter a number.'); return; }
      if ((field.min !== undefined && n < field.min) || (field.max !== undefined && n > field.max)) {
        setError(`Enter a number${field.min !== undefined ? ` from ${field.min}` : ''}${field.max !== undefined ? ` to ${field.max}` : ''}.`);
        return;
      }
      save(n);
    } else if (field.kind === 'json') {
      try { save(JSON.parse(draft)); } catch { setError('Enter the overrides as an object in braces, keyed by task name.'); }
    } else {
      save(draft);
    }
  };

  const placeholder = emptyText(field, row);
  let control;
  if (row === undefined || row.state === 'unknown') {
    control = <p className="t-small text-muted">Effective value not known.</p>;
  } else if (field.kind === 'toggle') {
    control = (
      <Switch id={id} aria-label={field.label} checked={value === true} disabled={pending || locked} onCheckedChange={(checked) => save(checked)} />
    );
  } else if (field.kind === 'select') {
    control = (
      <Select
        id={id}
        label={field.label}
        value={value === null ? '' : String(value)}
        placeholder={placeholder}
        disabled={pending || locked}
        options={(field.options ?? []).map((o) => ({ value: String(o), label: valueWords(field, o) }))}
        onValueChange={(raw) => { const option = (field.options ?? []).find((o) => String(o) === raw); save(option ?? raw); }}
      />
    );
  } else if (field.kind === 'number' || field.kind === 'text') {
    control = (
      <>
        <Input
          id={id}
          aria-label={field.label}
          type={field.kind === 'number' ? 'number' : 'text'}
          inputMode={field.kind === 'number' ? 'decimal' : undefined}
          className={field.kind === 'text' ? 'max-w-measure' : undefined}
          min={field.min}
          max={field.max}
          step={field.step}
          value={shown}
          readOnly={locked}
          placeholder={placeholder}
          onChange={(e) => edit(e.target.value)}
          onBlur={commitText}
          onKeyDown={(e) => { if (e.key === 'Enter') commitText(); }}
        />
        {field.unlimited === true && !locked && <Button size="sm" aria-label={`Set no limit for ${field.label}`} disabled={pending || (row?.configured === true && value === null)} onClick={() => save(null)}>No limit</Button>}
        {field.unit !== undefined && <span className="shrink-0 t-small text-muted">{unitOf(field.unit, shown)}</span>}
      </>
    );
  } else if (field.kind === 'textarea' || field.kind === 'json') {
    control = (
      <div className="flex w-full flex-col gap-s2">
        <Textarea
          id={id}
          aria-label={field.label}
          className={field.kind === 'json' ? 't-mono' : undefined}
          rows={Math.min(24, Math.max(6, shown.split('\n').length + 1))}
          value={shown}
          readOnly={locked}
          maxLength={field.maxLength}
          placeholder={placeholder}
          onChange={(e) => edit(e.target.value)}
        />
        {!locked && (
          <Button size="sm" className="self-end" disabled={draft === null} pending={pending && draft !== null} onClick={commitText}>Save</Button>
        )}
      </div>
    );
  } else {
    control = Array.isArray(value) && value.every((item) => typeof item === 'string')
      ? <PatternsField label={field.label} patterns={value} readOnly={locked} pending={pending} onSave={save} />
      : <p className="t-small text-muted">No effective path list is available.</p>;
  }

  return (
    <SettingRow
      setting={field.leaf}
      label={field.label}
      htmlFor={field.kind === 'patterns' ? undefined : id}
      note={field.note}
      status={error ?? [retired ? 'Nothing on this server reads it any more.' : effectiveWords(field, row, row?.configured ? nameOf(row.updatedBy) : null), deadlineWords(row?.learningDeadlines), !admin && !field.readOnly ? settingPermission.reason : null].filter(Boolean).join(' ')}
      details={row?.configured ? <>
        <StoredValue value={row.stored} />
        {field.kind === 'json' && JSON.stringify(row.stored) !== JSON.stringify(row.effective) && <StoredValue summary="Effective value" value={row.effective} />}
        {!locked && (
          <div className="flex flex-wrap items-center gap-x-s3 gap-y-s1" data-reset="">
            {row.repair === 'clean-document' && <Button size="sm" disabled={pending} onClick={() => {
              setError(null);
              actions.repairDocument.mutate({ leaf: field.leaf }, { onError: refused, onSuccess: clearDraft });
            }}>Remove entries that no longer apply</Button>}
            <Button size="sm" aria-label={`Clear the stored value for ${field.label}`} disabled={pending} onClick={reset}>Clear the stored value</Button>
            <span className="t-meta text-muted">{field.leaf === 'agent.tasks' ? 'Clearing resets every task override, including imported-session titling.' : 'Clearing restores the server’s default for this setting.'}</span>
          </div>
        )}
      </> : undefined}
      refused={error !== null}
      stacked={STACKED.has(field.kind)}
      inline={field.kind === 'toggle'}
      control={control}
    />
  );
}

/** What is in effect while a saved quiet time is reaching existing sessions; nothing to say once it has. */
export function deadlineWords(deadlines: LeafRow['learningDeadlines']): string | null {
  if (deadlines === undefined || !deadlines.rebuilding || deadlines.pending === null) return null;
  return `Sessions Myco hasn’t reached yet still wait ${deadlines.effective} minutes. Myco is moving them to ${deadlines.pending}; new sessions and the ones it has reached already use ${deadlines.pending}.`;
}

/** Paths as a list: each can be removed, and one typed below is added. Read-only, it is the list alone. */
function PatternsField({ label, patterns, readOnly, pending, onSave }: {
  label: string; patterns: readonly string[]; readOnly: boolean; pending: boolean; onSave: (patterns: string[]) => void;
}) {
  const [draft, setDraft] = useState('');
  const pattern = draft.trim();
  const addable = pattern !== '' && !patterns.includes(pattern);
  const add = () => {
    if (!addable) return;
    onSave([...patterns, pattern]);
    setDraft('');
  };
  return (
    <div className="flex w-full flex-col gap-s3">
      <ul aria-label={label} className="flex flex-wrap gap-s2">
        {patterns.length === 0 && <li className="t-small text-muted">None yet.</li>}
        {patterns.map((item) => (
          <li key={item} className="inline-flex max-w-full items-center gap-s1 rounded-chip bg-surface-3 py-s1 pl-s2 pr-s1 t-mono text-ink-2">
            <span className="min-w-0 break-all">{item}</span>
            {!readOnly && (
              <IconButton label={`Remove ${item}`} size="sm" disabled={pending} onClick={() => onSave(patterns.filter((p) => p !== item))}>
                <X aria-hidden className="size-s4" />
              </IconButton>
            )}
          </li>
        ))}
      </ul>
      {!readOnly && (
        <div className="flex w-full max-w-measure gap-s2">
          <Input
            aria-label={`Add to ${label.toLowerCase()}`}
            className="t-mono"
            placeholder="fixtures or **/*.generated.ts"
            value={draft}
            disabled={pending}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }}
          />
          <Button disabled={pending || !addable} onClick={add}>Add</Button>
        </div>
      )}
    </div>
  );
}
