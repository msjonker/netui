import type { ComponentChildren } from 'preact';
import { EdgeLabel, EdgeMark } from './AccessDiagram';
import type { EdgeKind } from './AccessDiagram';
import { IconBlock, IconCheckCircle, IconChevronRight, IconWarning } from './icons';
import { cx } from './ui';

// Small visual pieces for "who may do what": said with a mark and two or
// three words instead of a sentence, in the Access Map's own language (the
// same arrow styles and labels). The sentence, where one is still needed,
// goes behind More.

/** One thing that is allowed (check), not allowed (barred) or only partly (half); `unwanted`: allowed, and it should not be. */
export function Can({ ok, unwanted, children, title }: { ok: boolean | 'partly'; unwanted?: boolean; children: ComponentChildren; title?: string }) {
  return (
    <span
      title={title}
      class={cx(
        'inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border px-2.5 text-xs whitespace-nowrap',
        ok === true ? (unwanted ? 'border-warn/50 text-warn' : 'border-line text-fg') : ok === 'partly' ? 'border-warn/50 text-fg' : 'border-dashed border-line text-muted',
      )}
    >
      {ok === true && unwanted ? (
        <IconWarning size={13} />
      ) : ok === true ? (
        <IconCheckCircle size={13} class="text-ok" />
      ) : ok === 'partly' ? (
        <span class="grid size-3.5 place-items-center rounded-full bg-warn text-[9px] font-bold text-surface" aria-hidden="true">
          ~
        </span>
      ) : (
        <IconBlock size={12} />
      )}
      <span class="sr-only">{ok === true ? 'Yes: ' : ok === 'partly' ? 'Partly: ' : 'No: '}</span>
      <span class="truncate">{children}</span>
    </span>
  );
}

/** A row of Can chips under a small label. */
export function CanRow({ label, children }: { label?: string; children: ComponentChildren }) {
  return (
    <div class="flex flex-wrap items-center gap-1.5">
      {label && <span class="mr-1 text-xs text-muted">{label}</span>}
      {children}
    </div>
  );
}

/** The fine print, folded away: one click for whoever wants it. */
export function More({ label = 'Details', children, class: cls }: { label?: string; children: ComponentChildren; class?: string }) {
  return (
    <details class={cx('group text-xs text-muted', cls)}>
      <summary class="inline-flex cursor-pointer list-none items-center gap-0.5 text-accent select-none hover:underline [&::-webkit-details-marker]:hidden">
        {label}
        <IconChevronRight size={12} class="group-open:rotate-90" />
      </summary>
      <div class="mt-1.5 max-w-3xl space-y-1.5">{children}</div>
    </details>
  );
}

/** One end of a reach line: an icon, a name, and where it is. */
export function End({ icon, title, sub }: { icon?: ComponentChildren; title: ComponentChildren; sub?: ComponentChildren }) {
  return (
    <span class="inline-flex min-w-0 items-center gap-2 rounded-md border border-line bg-surface px-2.5 py-1.5">
      {icon && <span class="shrink-0 text-muted">{icon}</span>}
      <span class="min-w-0">
        <span class="block truncate font-medium">{title}</span>
        {sub && <span class="block truncate text-[11px] text-muted">{sub}</span>}
      </span>
    </span>
  );
}

/**
 * "A --label--> B": who can start a connection to whom, drawn like an arrow
 * of the Access Map (solid = open, dashed gray = blocked).
 */
export function ReachLine({
  from,
  to,
  kind,
  label,
  class: cls,
}: {
  from: ComponentChildren;
  to: ComponentChildren;
  kind: EdgeKind;
  label: ComponentChildren;
  class?: string;
}) {
  return (
    <span class={cx('flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1', cls)}>
      {from}
      <span class="inline-flex shrink-0 items-center gap-1" aria-hidden="true">
        <EdgeMark kind={kind} />
      </span>
      <EdgeLabel kind={kind}>{label}</EdgeLabel>
      <span class="inline-flex shrink-0 items-center" aria-hidden="true">
        <EdgeMark kind={kind} />
        <IconChevronRight size={12} class="-ml-1.5 text-muted" />
      </span>
      {to}
    </span>
  );
}

/** A thin bar for a count next to others (how much of the largest one). */
export function CountBar({ value, max }: { value: number; max: number }) {
  return (
    <span class="block h-1 w-16 overflow-hidden rounded-full bg-subtle" aria-hidden="true">
      <span class="block h-full rounded-full bg-muted" style={{ width: `${Math.max(6, Math.round((value / Math.max(1, max)) * 100))}%` }} />
    </span>
  );
}
