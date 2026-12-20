import { useState } from 'react'
import { isBaseOnly, looksLikeColor, sourceName, stateLabel, waitingOn } from '../styles/labels.ts'
import { GROUP_LABELS, type PropertyGroup } from '../styles/properties.ts'
import type { DeclarationSource, PropertyReport, StyleEntry, StyleReport } from '../styles/report.ts'

// Milestone 4: where each style on the picked element comes from. Read-only;
// milestone 5 makes the Tailwind classes editable.

const GROUPS: PropertyGroup[] = ['layout', 'typography', 'fill', 'other']

export function StylePanel({
  styles,
  error,
  onRefresh,
}: {
  styles: StyleReport | null
  error: string | null
  onRefresh: () => void
}) {
  const [showBase, setShowBase] = useState(false)
  if (!styles) {
    return (
      <section className="flex flex-col gap-2 rounded-lg border border-zinc-200 p-4">
        <h2 className="font-medium">Styles</h2>
        <p className={error ? 'text-red-700' : 'text-zinc-500'}>{error ?? 'Reading styles…'}</p>
        <div>
          <SmallButton onClick={onRefresh}>Read again</SmallButton>
        </div>
      </section>
    )
  }

  const byGroup = new Map<PropertyGroup, PropertyReport[]>()
  const baseCount = styles.properties.filter(isBaseOnly).length
  for (const property of styles.properties) {
    if (!showBase && isBaseOnly(property)) continue
    const list = byGroup.get(property.group) ?? []
    list.push(property)
    byGroup.set(property.group, list)
  }

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-zinc-200 p-4">
      <header className="flex items-start justify-between gap-2">
        <div>
          <h2 className="font-medium">Styles</h2>
          <p className="text-xs text-zinc-500">
            Viewport {styles.viewport.width}px, {styles.viewport.breakpoint ? `${styles.viewport.breakpoint} breakpoint` : 'below sm'}
            {styles.state.colorScheme === 'dark' ? ', dark mode' : ''}
            {styles.state.active.length > 0 ? `, read ${styles.state.active.map(stateLabel).join(', ')}` : ''}
          </p>
        </div>
        <SmallButton onClick={onRefresh}>Read again</SmallButton>
      </header>

      {error && <p className="text-xs text-red-700">{error}</p>}
      {styles.skippedSheets > 0 && (
        <p className="text-xs text-amber-700">
          {styles.skippedSheets} stylesheet{styles.skippedSheets === 1 ? '' : 's'} could not be read (served from another origin
          without CORS), so some sources may be missing.
        </p>
      )}

      {styles.classes.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {styles.classes.map((c) => (
            <span
              key={c.name}
              title={c.styled ? undefined : 'No rule that matches this element names this class'}
              className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${c.styled ? 'bg-zinc-100 text-zinc-800' : 'bg-white text-zinc-400 ring-1 ring-zinc-200'}`}
            >
              {c.name}
            </span>
          ))}
        </div>
      )}

      {baseCount > 0 && (
        <label className="flex items-center gap-2 text-xs text-zinc-500">
          <input type="checkbox" checked={showBase} onChange={(event) => setShowBase(event.target.checked)} />
          Show {baseCount} propert{baseCount === 1 ? 'y' : 'ies'} set only by Tailwind's base styles
        </label>
      )}

      {GROUPS.map((group) => {
        const list = byGroup.get(group)
        if (!list?.length) return null
        return (
          <details key={group} open={group !== 'other'} className="group">
            <summary className="cursor-pointer select-none text-xs font-semibold tracking-wide text-zinc-500 uppercase">
              {GROUP_LABELS[group]} <span className="font-normal normal-case">({list.length})</span>
            </summary>
            <ul className="mt-2 flex flex-col divide-y divide-zinc-100">
              {list.map((property) => (
                <PropertyRow key={property.property} property={property} styles={styles} />
              ))}
            </ul>
          </details>
        )
      })}
    </section>
  )
}

function PropertyRow({ property, styles }: { property: PropertyReport; styles: StyleReport }) {
  const [open, setOpen] = useState(false)
  const extra = property.overridden.length + property.inactive.length
  return (
    <li className="flex flex-col gap-1 py-1.5 text-xs">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-mono text-zinc-600">{property.property}</span>
        <span className="flex min-w-0 items-center gap-1 font-mono text-zinc-900">
          {looksLikeColor(property.computed) && <Swatch color={property.computed} />}
          <span className="truncate" title={property.computed}>
            {property.computed}
          </span>
        </span>
      </div>
      <Origin property={property} styles={styles} />
      {extra > 0 && (
        <button type="button" className="self-start text-[11px] text-zinc-500 underline" onClick={() => setOpen(!open)}>
          {open ? 'Hide' : 'Show'} {extra} other rule{extra === 1 ? '' : 's'}
        </button>
      )}
      {open && (
        <ul className="flex flex-col gap-0.5 border-l-2 border-zinc-100 pl-2">
          {property.overridden.map((entry, i) => (
            <li key={`o${i}`} className="text-zinc-400">
              <span className="line-through">
                <SourceChip source={entry.source} styles={styles} />
              </span>{' '}
              overridden
            </li>
          ))}
          {property.inactive.map((entry, i) => (
            <li key={`i${i}`} className="text-zinc-500">
              <SourceChip source={entry.source} styles={styles} /> <span>{waitingOn(entry).join(', ') || 'not applied'}</span>
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}

function Origin({ property, styles }: { property: PropertyReport; styles: StyleReport }) {
  const { winner, inheritedFrom } = property
  const tokens = property.tokens.length > 0 && (
    <span className="flex flex-wrap items-center gap-1">
      {property.tokens.map((token) => (
        <span key={token} className="inline-flex items-center gap-1 rounded bg-sky-50 px-1 font-mono text-[11px] text-sky-800">
          {styles.tokens[token] && looksLikeColor(styles.tokens[token]!) && <Swatch color={styles.tokens[token]!} />}
          {token}
        </span>
      ))}
    </span>
  )
  const via =
    property.via.length > 0 ? (
      <span className="text-zinc-500">
        through{' '}
        {property.via.map((v, i) => (
          <span key={v.variable}>
            {i > 0 && ', '}
            <code className="font-mono">{v.variable}</code> from <SourceChip source={v.source} styles={styles} />
          </span>
        ))}
      </span>
    ) : null

  if (winner && !inheritedFrom) {
    return (
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-zinc-500">
        <EntryLine entry={winner} styles={styles} />
        {via}
        {tokens}
      </div>
    )
  }
  if (inheritedFrom) {
    return (
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-zinc-500">
        {winner && (
          <span>
            <SourceChip source={winner.source} styles={styles} /> says inherit;
          </span>
        )}
        <span>
          inherited from <code className="font-mono">&lt;{inheritedFrom.tag}&gt;</code>
        </span>
        <EntryLine entry={inheritedFrom.entry} styles={styles} />
        {via}
        {tokens}
      </div>
    )
  }
  return <div className="text-zinc-400">browser default (no rule sets it now)</div>
}

function EntryLine({ entry, styles }: { entry: StyleEntry; styles: StyleReport }) {
  const source = entry.source
  return (
    <span className="flex flex-wrap items-center gap-1">
      <SourceChip source={source} styles={styles} />
      {source.kind === 'tailwind' && source.classOwner && <span>on its parent &lt;{source.classOwner}&gt;</span>}
      {source.kind === 'rule' && <SheetName source={source} styles={styles} />}
      {entry.important && <span className="text-amber-700">!important</span>}
    </span>
  )
}

function SourceChip({ source, styles }: { source: DeclarationSource; styles: StyleReport }) {
  const name = sourceName(source)
  const tone =
    source.kind === 'tailwind'
      ? 'bg-violet-50 text-violet-800'
      : source.kind === 'inline'
        ? 'bg-amber-50 text-amber-800'
        : 'bg-zinc-100 text-zinc-700'
  const title = [
    source.selector && `Selector: ${source.selector}`,
    source.layer && `Layer: ${source.layer}`,
    source.sheet >= 0 && `File: ${styles.sheets[source.sheet]?.label ?? ''}`,
  ]
    .filter(Boolean)
    .join('\n')
  return (
    <span title={title} className={`inline-block max-w-[16rem] truncate rounded px-1 align-bottom font-mono text-[11px] ${tone}`}>
      {name}
    </span>
  )
}

function SheetName({ source, styles }: { source: DeclarationSource; styles: StyleReport }) {
  const label = styles.sheets[source.sheet]?.label
  if (!label) return null
  return (
    <span className="text-zinc-400">
      in {label}
      {source.layer ? ` (${source.layer} layer)` : ''}
    </span>
  )
}

function Swatch({ color }: { color: string }) {
  return <span className="inline-block size-3 shrink-0 rounded-sm ring-1 ring-zinc-300" style={{ backgroundColor: color }} />
}

function SmallButton({ onClick, children }: { onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded-md border border-zinc-300 px-2 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
    >
      {children}
    </button>
  )
}
