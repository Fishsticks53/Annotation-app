import { useEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent } from 'react'
import {
  EMPTY_DRAFT,
  VARIANTS,
  draftChange,
  draftOps,
  draftedName,
  isRawValue,
  isValidClass,
  pageOnlyClasses,
  withVariant,
  type ClassDraft,
} from '../edit/model.ts'
import type { ElementChange } from '../edit/model.ts'
import type { EditOutcome, LastEdit, PanelRequest, SelectedLocation } from '../messages.ts'

// Milestone 5: manual mode. Static classes and plain text are drafted here,
// previewed on the page, and saved straight to the source file by the helper.
// Anything computed is refused with the helper's reason.

type RequestFn = <T = unknown>(body: PanelRequest) => Promise<T>

/** Reasons that mean "this needs agent mode", not "something went wrong". */
const AGENT_REASONS = new Set(['dynamic', 'conditional', 'cannot-add', 'not-found', 'text-not-editable', 'unsupported-literal'])

export function EditPanel({
  tabId,
  location,
  instances,
  pageClasses,
  lastEdit,
  request,
  onDraft,
}: {
  tabId: number
  location: SelectedLocation
  /** Elements on the page rendered from the same line. */
  instances: number
  /** Classes the element has on the page right now. */
  pageClasses: string[]
  lastEdit: LastEdit | null
  request: RequestFn
  /** Hears the drafted change, so a request to the agent can carry it as the user's intent. */
  onDraft?: (change: ElementChange | null) => void
}) {
  const { classAttr, text } = location
  const [draft, setDraft] = useState<ClassDraft>(EMPTY_DRAFT)
  const [editing, setEditing] = useState<{ name: string; value: string } | null>(null)
  const [adding, setAdding] = useState({ value: '', variant: '' })
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<{ reason: string; message: string } | null>(null)
  const previewing = useRef(false)

  const change = useMemo(() => draftChange(draft, classAttr, text), [draft, classAttr, text])
  const drafted = new Set([...draft.added, ...Object.values(draft.changes).flatMap((c) => (c.kind === 'replace' ? [c.to] : []))])
  const fromElsewhere = pageOnlyClasses(pageClasses, classAttr).filter((name) => !drafted.has(name))
  const raw = [...drafted].filter(isRawValue)

  useEffect(() => onDraft?.(change), [change, onDraft])
  useEffect(() => () => onDraft?.(null), [onDraft])

  // Show the draft on the page, a moment after the last change.
  useEffect(() => {
    const ops = draftOps(draft, classAttr)
    const textPreview = change?.text ? change.text.to : null
    if (ops.length === 0 && textPreview === null && !previewing.current) return
    const timer = setTimeout(() => {
      const preview = ops.length === 0 && textPreview === null ? null : { ops, text: textPreview }
      previewing.current = preview !== null
      request({ type: 'preview', tabId, preview }).catch(() => {})
    }, 120)
    return () => clearTimeout(timer)
  }, [draft, classAttr, change, request, tabId])

  // Put the page back when the panel moves on to another element or tab with a draft still shown.
  useEffect(
    () => () => {
      if (previewing.current) request({ type: 'preview', tabId, preview: null }).catch(() => {})
    },
    [request, tabId],
  )

  const stage = (next: ClassDraft) => {
    setDraft(next)
    setConfirming(false)
    setProblem(null)
  }

  const commitEditing = () => {
    if (!editing) return
    const value = editing.value.trim()
    setEditing(null)
    if (!value || value === editing.name) {
      const { [editing.name]: _dropped, ...rest } = draft.changes
      stage({ ...draft, changes: rest })
      return
    }
    if (!isValidClass(value)) {
      setProblem({ reason: 'invalid', message: `${JSON.stringify(value)} is not a single class name.` })
      return
    }
    stage({ ...draft, changes: { ...draft.changes, [editing.name]: { kind: 'replace', to: value } } })
  }

  const add = () => {
    const value = withVariant(adding.variant, adding.value)
    if (!isValidClass(value)) {
      setProblem({ reason: 'invalid', message: `${JSON.stringify(adding.value)} is not a single class name.` })
      return
    }
    if (classAttr.editable.includes(value) || draft.added.includes(value)) {
      setProblem({ reason: 'already-present', message: `${value} is already in this className.` })
      return
    }
    stage({ ...draft, added: [...draft.added, value] })
    setAdding({ ...adding, value: '' })
  }

  const save = async () => {
    if (!change) return
    if (instances > 1 && !confirming) {
      setConfirming(true)
      return
    }
    setBusy(true)
    setProblem(null)
    try {
      const outcome = await request<EditOutcome>({ type: 'apply-edit', tabId, change })
      if (!outcome.ok) setProblem(outcome)
      // On success the selection is resolved again and this panel starts fresh with the new source.
    } catch (failure) {
      setProblem({ reason: 'error', message: failure instanceof Error ? failure.message : String(failure) })
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }

  const discard = () => {
    stage(EMPTY_DRAFT)
    setEditing(null)
  }

  const undo = async () => {
    setBusy(true)
    setProblem(null)
    try {
      const outcome = await request<EditOutcome>({ type: 'undo', tabId })
      if (!outcome.ok) setProblem(outcome)
      // The page was put back, so a draft still open here would no longer match it.
      else discard()
    } catch (failure) {
      setProblem({ reason: 'error', message: failure instanceof Error ? failure.message : String(failure) })
    } finally {
      setBusy(false)
    }
  }

  const onEditKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') commitEditing()
    else if (event.key === 'Escape') setEditing(null)
  }

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-zinc-200 p-4">
      <header className="flex items-start justify-between gap-2">
        <div>
          <h2 className="font-medium">Edit in code</h2>
          <p className="text-xs text-zinc-500">
            Changes show on the page as you go and are written to {location.file} only when you save.
          </p>
        </div>
        <SmallButton onClick={() => void undo()} disabled={busy}>
          Undo last edit
        </SmallButton>
      </header>

      {lastEdit && <LastEditNote edit={lastEdit} />}

      {instances > 1 && (
        <p className="rounded-md bg-amber-50 px-2 py-1.5 text-xs text-amber-800">
          This line renders {instances} elements on this page{location.component ? ` (in ${location.component})` : ''}. Saving changes
          all of them.
        </p>
      )}

      <div className="flex flex-col gap-2">
        <h3 className="text-xs font-medium text-zinc-600">Classes</h3>
        {classAttr.editable.length === 0 && classAttr.kind !== 'none' && (
          <p className="text-xs text-zinc-500">No class here is written as a plain string, so none can be changed by hand.</p>
        )}
        {classAttr.kind === 'none' && <p className="text-xs text-zinc-500">This element has no className in its source.</p>}
        <div className="flex flex-wrap gap-1">
          {classAttr.editable.map((name, index) => {
            const now = draftedName(draft, name)
            if (editing?.name === name) {
              return (
                <input
                  key={`${name}-${index}`}
                  autoFocus
                  aria-label={`Replace ${name}`}
                  className="w-32 rounded border border-zinc-400 px-1.5 py-0.5 font-mono text-[11px]"
                  value={editing.value}
                  onChange={(event) => setEditing({ name, value: event.target.value })}
                  onKeyDown={onEditKey}
                  onBlur={commitEditing}
                />
              )
            }
            if (now === null) {
              return (
                <button
                  key={`${name}-${index}`}
                  type="button"
                  title="Removed. Click to keep it."
                  className="rounded bg-red-50 px-1.5 py-0.5 font-mono text-[11px] text-red-700 line-through"
                  onClick={() => {
                    const { [name]: _dropped, ...rest } = draft.changes
                    stage({ ...draft, changes: rest })
                  }}
                >
                  {name}
                </button>
              )
            }
            return (
              <span
                key={`${name}-${index}`}
                className={`inline-flex items-center rounded font-mono text-[11px] ${now !== name ? 'bg-emerald-50 text-emerald-800' : 'bg-zinc-100 text-zinc-800'}`}
              >
                <button
                  type="button"
                  title="Click to change"
                  className="px-1.5 py-0.5"
                  onClick={() => setEditing({ name, value: now })}
                >
                  {now !== name ? `${name} → ${now}` : name}
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${name}`}
                  className="px-1 text-zinc-400 hover:text-red-700"
                  onClick={() => stage({ ...draft, changes: { ...draft.changes, [name]: { kind: 'remove' } } })}
                >
                  ×
                </button>
              </span>
            )
          })}
          {draft.added.map((name) => (
            <span key={`added-${name}`} className="inline-flex items-center rounded bg-emerald-50 font-mono text-[11px] text-emerald-800">
              <span className="px-1.5 py-0.5">+ {name}</span>
              <button
                type="button"
                aria-label={`Drop ${name}`}
                className="px-1 text-emerald-500 hover:text-red-700"
                onClick={() => stage({ ...draft, added: draft.added.filter((n) => n !== name) })}
              >
                ×
              </button>
            </span>
          ))}
          {classAttr.conditional.map((name, index) => (
            <span
              key={`cond-${name}-${index}`}
              title="Applies only under a condition in the source, so it is left to agent mode"
              className="rounded px-1.5 py-0.5 font-mono text-[11px] text-zinc-400 ring-1 ring-zinc-200"
            >
              {name} <span className="font-sans">(conditional)</span>
            </span>
          ))}
          {fromElsewhere.map((name) => (
            <span
              key={`page-${name}`}
              title="On the page but not written in this element's className: it comes from a variant, a prop or a variable"
              className="rounded border border-dashed border-zinc-300 px-1.5 py-0.5 font-mono text-[11px] text-zinc-400"
            >
              {name}
            </span>
          ))}
        </div>
        {fromElsewhere.length > 0 && (
          <p className="text-xs text-zinc-500">Dashed classes come from a variant, a prop or a variable, so they are left to agent mode.</p>
        )}

        {classAttr.canAdd ? (
          <form
            className="flex gap-1"
            onSubmit={(event) => {
              event.preventDefault()
              add()
            }}
          >
            <select
              aria-label="When the class applies"
              className="rounded-md border border-zinc-300 px-1 py-1 text-xs"
              value={adding.variant}
              onChange={(event) => setAdding({ ...adding, variant: event.target.value })}
            >
              {VARIANTS.map((v) => (
                <option key={v.prefix} value={v.prefix}>
                  {v.label}
                </option>
              ))}
            </select>
            <input
              aria-label="Class to add"
              placeholder="Add a class, e.g. shadow-md"
              className="min-w-0 flex-1 rounded-md border border-zinc-300 px-2 py-1 font-mono text-xs"
              value={adding.value}
              onChange={(event) => setAdding({ ...adding, value: event.target.value })}
            />
            <SmallButton type="submit" disabled={!adding.value.trim()}>
              Add
            </SmallButton>
          </form>
        ) : (
          classAttr.addRefusal && <p className="text-xs text-zinc-500">{classAttr.addRefusal}</p>
        )}
        {raw.length > 0 && (
          <p className="text-xs text-amber-700">
            {raw.join(', ')} {raw.length === 1 ? 'is a raw value' : 'are raw values'}, not from your theme.
          </p>
        )}
      </div>

      {(text.editable || text.value !== null) && (
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-zinc-600">Text</span>
          {text.editable ? (
            <input
              className="rounded-md border border-zinc-300 px-2 py-1 text-sm"
              value={draft.text ?? text.value ?? ''}
              onChange={(event) => stage({ ...draft, text: event.target.value })}
            />
          ) : (
            <span className="text-xs text-zinc-500">{text.reason}</span>
          )}
        </label>
      )}

      {problem && (
        <div className="flex flex-col gap-1 rounded-md bg-red-50 px-2 py-1.5 text-xs text-red-800">
          <p>{problem.message}</p>
          {AGENT_REASONS.has(problem.reason) && <p className="text-red-700">Describe it under Ask your agent below: the request carries this draft as your intent.</p>}
        </div>
      )}

      {confirming && (
        <p className="text-xs text-amber-800">
          Saving changes all {instances} elements rendered from {location.file}:{location.line}. Press Save again to go ahead.
        </p>
      )}

      <div className="flex gap-2">
        <button
          type="button"
          className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:bg-zinc-300"
          disabled={!change || busy}
          onClick={() => void save()}
        >
          {busy ? 'Saving…' : confirming ? `Save to all ${instances}` : 'Save to code'}
        </button>
        <button
          type="button"
          className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm font-medium text-zinc-700 hover:bg-zinc-50 disabled:text-zinc-300"
          disabled={!change || busy}
          onClick={discard}
        >
          Discard
        </button>
      </div>
    </section>
  )
}

function LastEditNote({ edit }: { edit: LastEdit }) {
  return (
    <div className="flex flex-col gap-1 rounded-md bg-emerald-50 px-2 py-1.5 text-xs text-emerald-900">
      <p>
        {edit.kind === 'saved' ? 'Saved to' : 'Undid the last edit in'} {edit.file}:{edit.line}
        {edit.ms !== null ? ` in ${edit.ms} ms` : ''}.
      </p>
      {edit.before !== edit.after && (
        <div className="flex flex-col gap-0.5 font-mono text-[11px]">
          <span className="break-all text-red-700 line-through">{edit.before}</span>
          <span className="break-all text-emerald-800">{edit.after}</span>
        </div>
      )}
    </div>
  )
}

function SmallButton({ className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={`rounded-md border border-zinc-300 px-2 py-1 text-xs text-zinc-700 hover:bg-zinc-50 disabled:text-zinc-300 ${className}`}
      {...props}
    />
  )
}
