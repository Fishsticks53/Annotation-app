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
import type { ClassOp, ElementChange } from '../edit/model.ts'
import {
  defaultScope,
  scopeOptions,
  tokenChange,
  tokenRows,
  usageChips,
  usagePlan,
  usageText,
  type EditScope,
  type TokenRow,
} from '../edit/scope.ts'
import { saveWarning } from '../edit/shared.ts'
import { variantFor } from '../force/states.ts'
import { classExpectation, usageExpectation, type VerifyExpectation } from '../edit/verify.ts'
import type { TokenLookup, UsageSite, UsageTarget } from '../helper-client.ts'
import type { EditOutcome, EditPreview, LastEdit, PanelRequest, SelectedLocation, UsageTargetRef } from '../messages.ts'
import type { StyleReport } from '../styles/report.ts'

// Milestone 5: manual mode. Static classes and plain text are drafted here,
// previewed on the page, and saved straight to the source file by the helper.
// Anything computed is refused with the helper's reason.
//
// Milestone 9: before saving, the scope picker says where the edit goes: this
// use (the <Component> where this one is rendered), the component itself, or
// a theme token. After saving, the page is read again and compared with what
// was asked for.

type RequestFn = <T = unknown>(body: PanelRequest) => Promise<T>

/** Reasons that mean "this needs agent mode", not "something went wrong". */
const AGENT_REASONS = new Set(['dynamic', 'conditional', 'cannot-add', 'not-found', 'text-not-editable', 'unsupported-literal', 'not-forwarded', 'not-usage'])

export function EditPanel({
  tabId,
  location,
  instances,
  pageClasses,
  styles,
  usageSite,
  lastEdit,
  forcedStates = [],
  request,
  onDraft,
}: {
  tabId: number
  location: SelectedLocation
  /** Elements on the page rendered from the same line. */
  instances: number
  /** Classes the element has on the page right now. */
  pageClasses: string[]
  /** The element's style report, for the theme tokens behind its styles. */
  styles: StyleReport | null
  /** The checked usage site: where the component this element is in was rendered. */
  usageSite: UsageSite | null
  lastEdit: LastEdit | null
  /** States forced on this element by state preview. A new class defaults to the matching variant. */
  forcedStates?: readonly string[]
  request: RequestFn
  /** Hears the drafted change, so a request to the agent can carry it as the user's intent. */
  onDraft?: (change: ElementChange | null) => void
}) {
  const { classAttr, text } = location
  const [draft, setDraft] = useState<ClassDraft>(EMPTY_DRAFT)
  const [tokenDraft, setTokenDraft] = useState<Record<string, string>>({})
  const [chosen, setChosen] = useState<EditScope | null>(null)
  const [editing, setEditing] = useState<{ name: string; value: string } | null>(null)
  const [adding, setAdding] = useState(() => ({ value: '', variant: variantFor(forcedStates) }))
  // Forcing a state while the panel is open switches a new class to that state's variant.
  const forcedKey = forcedStates.join(' ')
  const [seenForced, setSeenForced] = useState(forcedKey)
  if (seenForced !== forcedKey) {
    setSeenForced(forcedKey)
    setAdding({ ...adding, variant: variantFor(forcedStates) })
  }
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<{ reason: string; message: string } | null>(null)
  /** The usage site as the helper read it for writing, for the site it was asked about. */
  const [fetchedTarget, setFetchedTarget] = useState<{ key: string; value: UsageTarget | null; error: string | null } | null>(null)
  /** Where the theme tokens behind this element's styles are defined, for the names asked about. */
  const [fetchedTokens, setFetchedTokens] = useState<{ key: string; tokens: TokenLookup[] } | null>(null)
  const previewing = useRef(false)

  // Read the usage site for writing whenever the checked site changes.
  const component = location.component
  const tag = location.tag
  const siteKey = usageSite && component ? `${usageSite.file}:${usageSite.line}:${usageSite.column}:${usageSite.grade}` : ''
  useEffect(() => {
    if (!siteKey) return
    let live = true
    request<{ target: UsageTarget | null; error: string | null }>({ type: 'usage-target', tabId })
      .then((answer) => live && setFetchedTarget({ key: siteKey, value: answer.target, error: answer.error }))
      .catch((failure: unknown) => live && setFetchedTarget({ key: siteKey, value: null, error: failure instanceof Error ? failure.message : String(failure) }))
    return () => {
      live = false
    }
  }, [siteKey, request, tabId])
  const fresh = siteKey !== '' && fetchedTarget?.key === siteKey
  const targetValue = fresh ? fetchedTarget.value : null
  const targetError = fresh ? fetchedTarget.error : null
  const targetLoading = siteKey !== '' && !fresh

  // Ask where the theme tokens behind this element's styles are defined.
  const tokenKey = useMemo(() => {
    const names = new Set<string>(Object.keys(styles?.tokens ?? {}))
    for (const p of styles?.properties ?? []) for (const t of p.tokens) names.add(t)
    return [...names].sort().join(' ')
  }, [styles])
  useEffect(() => {
    if (!tokenKey) return
    let live = true
    request<TokenLookup[]>({ type: 'theme-lookup', names: tokenKey.split(' ') })
      .then((answer) => live && setFetchedTokens({ key: tokenKey, tokens: Array.isArray(answer) ? answer : [] }))
      .catch(() => live && setFetchedTokens({ key: tokenKey, tokens: [] }))
    return () => {
      live = false
    }
  }, [tokenKey, request])
  const lookups = useMemo(() => (tokenKey && fetchedTokens?.key === tokenKey ? fetchedTokens.tokens : []), [tokenKey, fetchedTokens])

  const options = useMemo(
    () => scopeOptions({ location, instances, site: usageSite, target: { value: targetValue, error: targetError, loading: targetLoading }, tokens: lookups }),
    [location, instances, usageSite, targetValue, targetError, targetLoading, lookups],
  )
  const sharedCount = location.sharedUse?.count ?? 0
  const scope: EditScope = chosen ?? defaultScope(options, sharedCount)
  const properties = styles?.properties
  const rows: TokenRow[] = useMemo(() => tokenRows(properties ?? [], lookups), [properties, lookups])

  const warning = scope === 'definition' ? saveWarning(location, instances) : null
  const definitionChange = useMemo(() => draftChange(draft, classAttr, text), [draft, classAttr, text])
  const plan = useMemo(
    () => (scope === 'usage' && targetValue && component ? usagePlan({ draft, definition: classAttr, tag, component, target: targetValue }) : null),
    [scope, targetValue, draft, classAttr, tag, component],
  )
  const tokens = scope === 'token' ? tokenChange(rows, tokenDraft) : null
  const change: ElementChange | null = scope === 'definition' ? definitionChange : scope === 'usage' ? (plan?.change ?? null) : null
  const canSave = scope === 'token' ? tokens !== null && !('error' in tokens) : change !== null

  const drafted = new Set([...draft.added, ...Object.values(draft.changes).flatMap((c) => (c.kind === 'replace' ? [c.to] : []))])
  const fromElsewhere = pageOnlyClasses(pageClasses, classAttr).filter((name) => !drafted.has(name))
  const raw = [...drafted].filter(isRawValue)
  const editText = scope === 'usage' ? usageText(targetValue) : text
  const canAddHere =
    scope === 'usage'
      ? classAttr.forwardsClassName && !!targetValue?.classAttr.canAdd
      : classAttr.canAdd
  const addRefusal =
    scope === 'usage'
      ? !classAttr.forwardsClassName
        ? `${location.component ?? 'This component'} does not pass its className prop to this <${location.tag}>, so classes cannot be set where it is used.`
        : (targetValue?.classAttr.addRefusal ?? null)
      : classAttr.addRefusal

  // What the agent gets as the user's intent: the change as the element sees it.
  const intent: ElementChange | null = useMemo(() => {
    if (scope === 'usage' && plan) {
      const textChange = plan.change?.text ?? null
      return plan.preview.length > 0 || textChange ? { type: 'element', ops: plan.preview, text: textChange } : null
    }
    return scope === 'definition' ? definitionChange : null
  }, [scope, plan, definitionChange])
  useEffect(() => onDraft?.(intent), [intent, onDraft])
  useEffect(() => () => onDraft?.(null), [onDraft])

  // Show the draft on the page, a moment after the last change.
  const preview: EditPreview | null = useMemo(() => {
    if (scope === 'token') {
      const shown = Object.fromEntries(Object.entries(tokenDraft).filter(([name, value]) => value.trim() && rows.some((r) => r.name === name && r.value !== value.trim())))
      return Object.keys(shown).length > 0 ? { ops: [], text: null, tokens: shown } : null
    }
    if (scope === 'usage') {
      const ops: ClassOp[] = plan?.preview ?? []
      const textPreview = plan?.change?.text ? plan.change.text.to : null
      return ops.length > 0 || textPreview !== null ? { ops, text: textPreview, targets: 'selected' } : null
    }
    const ops = draftOps(draft, classAttr)
    const textPreview = definitionChange?.text ? definitionChange.text.to : null
    return ops.length > 0 || textPreview !== null ? { ops, text: textPreview, targets: 'line' } : null
  }, [scope, tokenDraft, rows, plan, draft, classAttr, definitionChange])
  useEffect(() => {
    if (preview === null && !previewing.current) return
    const timer = setTimeout(() => {
      previewing.current = preview !== null
      request({ type: 'preview', tabId, preview }).catch(() => {})
    }, 120)
    return () => clearTimeout(timer)
  }, [preview, request, tabId])

  // Put the page back when the panel moves on to another element or tab with a draft still shown.
  useEffect(
    () => () => {
      if (previewing.current) request({ type: 'preview', tabId, preview: null }).catch(() => {})
    },
    [request, tabId],
  )

  const stage = (next: ClassDraft) => {
    setDraft(next)
    setChosen(scope)
    setConfirming(false)
    setProblem(null)
  }

  const pickScope = (next: EditScope) => {
    if (next === scope) return
    setChosen(next)
    setDraft(EMPTY_DRAFT)
    setTokenDraft({})
    setEditing(null)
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
    const present = scope === 'usage' ? (targetValue?.classAttr.editable ?? []) : classAttr.editable
    if (present.includes(value) || draft.added.includes(value)) {
      setProblem({ reason: 'already-present', message: `${value} is already in this className.` })
      return
    }
    stage({ ...draft, added: [...draft.added, value] })
    setAdding({ ...adding, value: '' })
  }

  const save = async () => {
    if (!canSave) return
    if (warning && !confirming) {
      setConfirming(true)
      return
    }
    setBusy(true)
    setProblem(null)
    try {
      let outcome: EditOutcome
      if (scope === 'token') {
        if (!tokens || 'error' in tokens) return
        const expect: VerifyExpectation = {
          scope: 'token',
          present: [],
          absent: [],
          text: null,
          tokens: tokens.changes.map((c) => ({ name: c.name, value: c.to })),
        }
        outcome = await request<EditOutcome>({ type: 'apply-token-edit', tabId, file: tokens.file, changes: tokens.changes, expect })
      } else if (scope === 'usage') {
        if (!change || !targetValue || !plan) return
        const ref: UsageTargetRef = { file: targetValue.file, line: targetValue.line, column: targetValue.column, fileHash: targetValue.fileHash }
        const expect: VerifyExpectation = {
          scope: 'usage',
          ...usageExpectation(plan.preview, classAttr.mergesClassName),
          text: change.text?.to ?? null,
          tokens: [],
        }
        outcome = await request<EditOutcome>({ type: 'apply-edit', tabId, change, target: ref, expect })
      } else {
        if (!change) return
        const expect: VerifyExpectation = { scope: 'definition', ...classExpectation(change.ops, 'definition', false), text: change.text?.to ?? null, tokens: [] }
        outcome = await request<EditOutcome>({ type: 'apply-edit', tabId, change, expect })
      }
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
    setDraft(EMPTY_DRAFT)
    setTokenDraft({})
    setEditing(null)
    setConfirming(false)
    setProblem(null)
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

  const current = options.find((o) => o.scope === scope)!
  const where = scope === 'usage' && targetValue ? targetValue.file : scope === 'token' ? 'your theme' : location.file

  const editChip = (name: string, index: number, removable: boolean, removeTitle?: string) => {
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
        <button type="button" title="Click to change" className="px-1.5 py-0.5" onClick={() => setEditing({ name, value: now })}>
          {now !== name ? `${name} → ${now}` : name}
        </button>
        {removable ? (
          <button
            type="button"
            aria-label={`Remove ${name}`}
            className="px-1 text-zinc-400 hover:text-red-700"
            onClick={() => stage({ ...draft, changes: { ...draft.changes, [name]: { kind: 'remove' } } })}
          >
            ×
          </button>
        ) : (
          removeTitle && <span title={removeTitle} className="px-1 text-zinc-300">·</span>
        )}
      </span>
    )
  }

  const addedChips = draft.added.map((name) => (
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
  ))

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-zinc-200 p-4">
      <header className="flex items-start justify-between gap-2">
        <div>
          <h2 className="font-medium">Edit in code</h2>
          <p className="text-xs text-zinc-500">Changes show on the page as you go and are written to {where} only when you save.</p>
        </div>
        <SmallButton onClick={() => void undo()} disabled={busy}>
          Undo last edit
        </SmallButton>
      </header>

      {lastEdit && <LastEditNote edit={lastEdit} />}

      <div className="flex flex-col gap-1.5">
        <h3 className="text-xs font-medium text-zinc-600">Where should this edit go?</h3>
        <div role="radiogroup" aria-label="Where the edit goes" className="grid grid-cols-3 gap-1">
          {options.map((option) => (
            <button
              key={option.scope}
              type="button"
              role="radio"
              aria-checked={scope === option.scope}
              disabled={!option.available || busy}
              title={option.available ? option.detail : (option.reason ?? undefined)}
              className={`rounded-md border px-2 py-1.5 text-xs font-medium ${
                scope === option.scope
                  ? 'border-zinc-900 bg-zinc-900 text-white'
                  : 'border-zinc-300 text-zinc-700 hover:bg-zinc-50 disabled:border-zinc-200 disabled:text-zinc-300 disabled:hover:bg-transparent'
              }`}
              onClick={() => pickScope(option.scope)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p className="text-xs text-zinc-500">{current.detail}</p>
        {options
          .filter((o) => !o.available && o.reason && o.scope === 'usage' && (location.sharedUse?.count ?? 0) > 1)
          .map((o) => (
            <p key={o.scope} className="text-xs text-zinc-400">
              This use: {o.reason}
            </p>
          ))}
      </div>

      {warning && <p className="rounded-md bg-amber-50 px-2 py-1.5 text-xs text-amber-800">{warning.notice}</p>}

      {scope === 'token' ? (
        <TokenEditor rows={rows} draft={tokenDraft} onChange={(next) => {
          setTokenDraft(next)
          setProblem(null)
        }} />
      ) : (
        <div className="flex flex-col gap-2">
          <h3 className="text-xs font-medium text-zinc-600">Classes</h3>
          {scope === 'definition' ? (
            <>
              {classAttr.editable.length === 0 && classAttr.kind !== 'none' && (
                <p className="text-xs text-zinc-500">No class here is written as a plain string, so none can be changed by hand.</p>
              )}
              {classAttr.kind === 'none' && <p className="text-xs text-zinc-500">This element has no className in its source.</p>}
              <div className="flex flex-wrap gap-1">
                {classAttr.editable.map((name, index) => editChip(name, index, true))}
                {addedChips}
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
                <p className="text-xs text-zinc-500">
                  Dashed classes come from a variant, a prop or a variable. Choose This use to override them for this use, or ask your agent.
                </p>
              )}
            </>
          ) : targetValue ? (
            <>
              <div className="flex flex-wrap gap-1">
                {classAttr.forwardsClassName
                  ? usageChips(pageClasses, targetValue).map((chip, index) =>
                      chip.kind === 'usage'
                        ? editChip(chip.name, index, true)
                        : editChip(chip.name, index, false, `${chip.name} is set inside ${location.component}. Swap it to override it for this use.`),
                    )
                  : pageClasses.map((name) => (
                      <span key={`ro-${name}`} className="rounded bg-zinc-50 px-1.5 py-0.5 font-mono text-[11px] text-zinc-400">
                        {name}
                      </span>
                    ))}
                {addedChips}
              </div>
              <p className="text-xs text-zinc-500">
                Click a class to swap it. Classes written at {targetValue.file}:{targetValue.line} can also be removed; the rest are set inside{' '}
                {location.component} and are overridden for this use.
              </p>
              {plan?.notes.map((note) => (
                <p key={note} className="text-xs text-amber-700">
                  {note}
                </p>
              ))}
              {plan?.refusals.map((refusal) => (
                <p key={refusal} className="rounded-md bg-amber-50 px-2 py-1.5 text-xs text-amber-800">
                  {refusal}
                </p>
              ))}
            </>
          ) : (
            <p className="text-xs text-zinc-500">{targetLoading ? 'Reading the usage site…' : (targetError ?? 'The usage site could not be read.')}</p>
          )}

          {(scope === 'definition' || targetValue) &&
            (canAddHere ? (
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
              addRefusal && <p className="text-xs text-zinc-500">{addRefusal}</p>
            ))}
          {raw.length > 0 && (
            <p className="text-xs text-amber-700">
              {raw.join(', ')} {raw.length === 1 ? 'is a raw value' : 'are raw values'}, not from your theme.
            </p>
          )}
        </div>
      )}

      {scope !== 'token' && (editText.editable || editText.value !== null) && (
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-zinc-600">Text{scope === 'usage' && targetValue ? ` (in ${targetValue.file})` : ''}</span>
          {editText.editable ? (
            <input
              className="rounded-md border border-zinc-300 px-2 py-1 text-sm"
              value={draft.text ?? editText.value ?? ''}
              onChange={(event) => stage({ ...draft, text: event.target.value })}
            />
          ) : (
            <span className="text-xs text-zinc-500">{editText.reason}</span>
          )}
        </label>
      )}

      {tokens && 'error' in tokens && <p className="text-xs text-amber-800">{tokens.error}</p>}

      {problem && (
        <div className="flex flex-col gap-1 rounded-md bg-red-50 px-2 py-1.5 text-xs text-red-800">
          <p>{problem.message}</p>
          {AGENT_REASONS.has(problem.reason) && <p className="text-red-700">Describe it under Ask your agent below: the request carries this draft as your intent.</p>}
        </div>
      )}

      {confirming && warning && <p className="text-xs text-amber-800">{warning.confirm}</p>}

      <div className="flex gap-2">
        <button
          type="button"
          className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:bg-zinc-300"
          disabled={!canSave || busy}
          onClick={() => void save()}
        >
          {busy ? 'Saving…' : confirming && warning ? warning.saveLabel : saveLabel(scope, targetValue, location.component)}
        </button>
        <button
          type="button"
          className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm font-medium text-zinc-700 hover:bg-zinc-50 disabled:text-zinc-300"
          disabled={(scope === 'token' ? Object.keys(tokenDraft).length === 0 : Object.keys(draft.changes).length + draft.added.length === 0 && draft.text === null) || busy}
          onClick={discard}
        >
          Discard
        </button>
      </div>
    </section>
  )
}

function saveLabel(scope: EditScope, target: UsageTarget | null, component: string | null): string {
  if (scope === 'usage') return target ? `Save to this ${target.name}` : 'Save to this use'
  if (scope === 'token') return 'Save the token'
  return component ? 'Save to the component' : 'Save to code'
}

function TokenEditor({ rows, draft, onChange }: { rows: TokenRow[]; draft: Record<string, string>; onChange: (next: Record<string, string>) => void }) {
  if (rows.length === 0) return <p className="text-xs text-zinc-500">No theme value behind this element is defined in your stylesheets.</p>
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-xs font-medium text-zinc-600">Theme values</h3>
      {rows.map((row) => {
        const value = draft[row.name] ?? row.value
        const changed = value.trim() !== row.value
        return (
          <label key={row.name} className="flex flex-col gap-1 rounded-md border border-zinc-200 p-2">
            <span className="flex items-center justify-between gap-2">
              <span className="font-mono text-[11px] text-zinc-800">{row.name}</span>
              <span className="text-[11px] text-zinc-400">
                {row.file}:{row.line}
              </span>
            </span>
            <span className="flex items-center gap-1.5">
              {isColor(value) && <span className="h-4 w-4 shrink-0 rounded border border-zinc-300" style={{ background: value }} />}
              <input
                aria-label={`New value for ${row.name}`}
                className={`min-w-0 flex-1 rounded-md border px-2 py-1 font-mono text-xs ${changed ? 'border-emerald-400 bg-emerald-50' : 'border-zinc-300'}`}
                value={value}
                onChange={(event) => onChange({ ...draft, [row.name]: event.target.value })}
              />
            </span>
            <span className="text-[11px] text-zinc-500">
              {row.usedBy.length > 0 ? `Used here by ${row.usedBy.join(', ')}. ` : ''}Every class that uses it changes, across the app.
              {row.inline ? ' This theme uses @theme inline, so the page shows the new value only after Tailwind rebuilds.' : ''}
            </span>
          </label>
        )
      })}
    </div>
  )
}

function isColor(value: string): boolean {
  try {
    return typeof CSS !== 'undefined' && CSS.supports('color', value)
  } catch {
    return false
  }
}

const SCOPE_WORDS: Record<EditScope, string> = { usage: 'this use', definition: 'the component', token: 'the theme' }

function LastEditNote({ edit }: { edit: LastEdit }) {
  const verify = edit.verify
  const tone =
    edit.kind === 'undone' || verify?.status === 'verified' || (!verify && edit.checking)
      ? 'bg-emerald-50 text-emerald-900'
      : verify
        ? 'bg-amber-50 text-amber-900'
        : 'bg-emerald-50 text-emerald-900'
  return (
    <div className={`flex flex-col gap-1 rounded-md px-2 py-1.5 text-xs ${tone}`}>
      <p>
        {edit.kind === 'saved' ? `Saved${edit.scope ? ` to ${SCOPE_WORDS[edit.scope]}` : ''} in` : 'Undid the last edit in'} {edit.file}:{edit.line}
        {edit.ms !== null ? ` in ${edit.ms} ms` : ''}.
      </p>
      {edit.before !== edit.after && (
        <div className="flex flex-col gap-0.5 font-mono text-[11px]">
          <span className="break-all text-red-700 line-through">{edit.before}</span>
          <span className="break-all text-emerald-800">{edit.after}</span>
        </div>
      )}
      {edit.kind === 'saved' && edit.checking && !verify && <p className="text-zinc-500">Checking the page…</p>}
      {verify && (
        <div className="flex flex-col gap-0.5">
          <p className="font-medium">{verify.summary}</p>
          <ul className="flex flex-col gap-0.5">
            {verify.checks.map((check, index) => (
              <li key={index} className={check.ok ? 'text-emerald-800' : 'text-red-700'}>
                {check.ok ? '✓' : '✗'} {check.label}
              </li>
            ))}
          </ul>
          {verify.status !== 'verified' && (
            <p className="text-zinc-600">Undo last edit takes it back, or describe what is wrong under Ask your agent below.</p>
          )}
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
