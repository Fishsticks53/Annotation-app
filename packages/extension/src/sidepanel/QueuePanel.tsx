import { useEffect, useState, type ButtonHTMLAttributes } from 'react'
import type { ElementChange } from '../edit/model.ts'
import type { PanelRequest, QueueOutcome, Selection, TabState } from '../messages.ts'
import type { AnchorState } from '../queue/anchors.ts'
import { proposedFromDraft } from '../queue/payload.ts'
import { routeOf, samePage } from '../queue/route.ts'
import type { AnnotationStatus, QueueItem, QueueView } from '../queue/types.ts'

// Milestone 6: the annotation queue. The composer turns the selected element
// and a request into an annotation; the list shows the queue, the current
// route's annotations first, with whether each was found on the page again.

type RequestFn = <T = unknown>(body: PanelRequest) => Promise<T>

/** Request box for the selected element. Whatever is drafted in the edit panel goes along as the user's intent. */
export function Composer({
  tabId,
  selection,
  draft,
  request,
}: {
  tabId: number
  selection: Selection
  draft: ElementChange | null
  request: RequestFn
}) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const proposed = draft ? proposedFromDraft(draft.ops, draft.text) : []
  const where = selection.location ? `${selection.location.file}:${selection.location.line}` : null

  const add = async () => {
    setBusy(true)
    setNote(null)
    try {
      const outcome = await request<QueueOutcome>({ type: 'queue-add', tabId, text, proposed })
      if (!outcome.ok) setNote({ tone: 'error', text: outcome.message })
      else {
        setText('')
        setNote({
          tone: 'ok',
          text: outcome.sent ? 'Added to the queue.' : 'Saved here. It goes to the queue when the helper is back.',
        })
      }
    } catch (failure) {
      setNote({ tone: 'error', text: failure instanceof Error ? failure.message : String(failure) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="flex flex-col gap-2 rounded-lg border border-zinc-200 p-4">
      <h2 className="text-sm font-semibold">Ask your agent</h2>
      <textarea
        className="min-h-16 rounded-md border border-zinc-300 px-2 py-1.5 text-sm"
        placeholder="What should change? For example: use the header blue and add a hover state"
        value={text}
        maxLength={4000}
        onChange={(event) => {
          setText(event.target.value)
          setNote(null)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && text.trim() && !busy) void add()
        }}
      />
      <p className="text-xs text-zinc-500">
        Sends &lt;{selection.element.tag}&gt;
        {where ? ` at ${where}` : ' (no source location)'}, its styles and state
        {proposed.length > 0 ? `, and your ${proposed.length} drafted change${proposed.length === 1 ? '' : 's'}` : ''}.
      </p>
      <div className="flex items-center gap-2">
        <Button disabled={busy || !text.trim()} onClick={() => void add()}>
          {busy ? 'Adding…' : 'Add to queue'}
        </Button>
        {note && <p className={`text-xs ${note.tone === 'ok' ? 'text-emerald-700' : 'text-red-700'}`}>{note.text}</p>}
      </div>
    </section>
  )
}

const STATUS: Record<AnnotationStatus, { label: string; tone: string }> = {
  draft: { label: 'draft', tone: 'bg-zinc-100 text-zinc-600' },
  open: { label: 'open', tone: 'bg-sky-100 text-sky-800' },
  in_progress: { label: 'in progress', tone: 'bg-violet-100 text-violet-800' },
  done: { label: 'done', tone: 'bg-emerald-100 text-emerald-800' },
  failed: { label: 'failed', tone: 'bg-red-100 text-red-800' },
}

const ANCHOR: Record<AnchorState, { label: string; tone: string; title: string }> = {
  found: { label: 'on page', tone: 'text-emerald-700', title: 'Found on this page by its source stamp or its path.' },
  moved: { label: 'moved', tone: 'text-amber-700', title: 'Only its text matched, so it may have moved. Check it with Show.' },
  lost: { label: 'lost', tone: 'text-red-700', title: 'Not found on this page. The element may be gone or its text changed.' },
}

/** The queue. Shown from the cached copy while the helper is offline. */
export function QueuePanel({
  view,
  tabId,
  tabUrl,
  tabState,
  offline,
  request,
}: {
  view: QueueView | null
  /** The active tab when it shows a localhost page; null otherwise. */
  tabId: number | null
  tabUrl: string | undefined
  tabState: TabState | null
  offline: boolean
  request: RequestFn
}) {
  const [showOthers, setShowOthers] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const route = tabId === null ? null : routeOf(tabUrl)

  // Look for this route's annotations whenever the tab or its route changes.
  useEffect(() => {
    if (tabId !== null) request({ type: 'queue-track', tabId }).catch(() => {})
  }, [tabId, route, request])

  if (!view) return null
  const here = route === null ? [] : view.items.filter((item) => samePage(item.annotation.page.url, tabUrl))
  const hereIds = new Set(here.map((item) => item.annotation.id))
  const others = view.items.filter((item) => !hereIds.has(item.annotation.id))
  const open = view.items.filter((item) => item.annotation.status === 'open' || item.annotation.status === 'in_progress').length

  const run = async (body: PanelRequest) => {
    setError(null)
    try {
      const outcome = await request<QueueOutcome | undefined>(body)
      if (outcome && !outcome.ok) setError(outcome.message)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-zinc-200 p-4">
      <header className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">
          Queue <span className="font-normal text-zinc-500">· {open} open</span>
        </h2>
        {!offline && (
          <button type="button" className="text-xs text-zinc-500 underline hover:text-zinc-800" onClick={() => void run({ type: 'queue-sync' })}>
            Refresh
          </button>
        )}
      </header>

      {offline && (
        <p className="text-xs text-amber-800">
          The helper is offline, so this is the last list it sent
          {view.syncedAt ? ` (${new Date(view.syncedAt).toLocaleTimeString()})` : ''}. Changes you make wait here and are sent when it is back.
        </p>
      )}
      {view.pending > 0 && !offline && (
        <p className="text-xs text-amber-800">
          {view.pending} change{view.pending === 1 ? '' : 's'} not sent yet. They are sent again on the next refresh.
        </p>
      )}
      {view.skipped > 0 && (
        <p className="text-xs text-amber-800">
          {view.skipped} file{view.skipped === 1 ? '' : 's'} in .annotate/annotations could not be read and {view.skipped === 1 ? 'is' : 'are'} left out.
        </p>
      )}
      {view.failures.length > 0 && (
        <div className="flex flex-col gap-1 rounded-md bg-red-50 px-2 py-1.5 text-xs text-red-800">
          {view.failures.map((failure) => (
            <p key={`${failure.id}:${failure.at}`}>
              The helper refused a waiting {failure.kind === 'add' ? 'annotation' : 'change'}: {failure.message}
            </p>
          ))}
          <button type="button" className="self-start underline" onClick={() => void run({ type: 'queue-dismiss' })}>
            Dismiss
          </button>
        </div>
      )}
      {error && <p className="text-xs text-red-700">{error}</p>}

      {view.items.length === 0 ? (
        <p className="text-xs text-zinc-500">No annotations yet. Pick an element and describe the change to add one.</p>
      ) : (
        <>
          {route !== null && (
            <div className="flex flex-col gap-2">
              <p className="text-xs font-medium text-zinc-600">
                This page <span className="font-mono font-normal">{route}</span>
              </p>
              {here.length === 0 ? (
                <p className="text-xs text-zinc-500">Nothing queued on this page.</p>
              ) : (
                here.map((item) => (
                  <Item key={item.annotation.id} item={item} anchor={tabState?.anchors[item.annotation.id] ?? null} tabId={tabId} run={run} />
                ))
              )}
            </div>
          )}
          {others.length > 0 && (
            <div className="flex flex-col gap-2">
              <button type="button" className="self-start text-xs text-zinc-600 underline hover:text-zinc-900" onClick={() => setShowOthers(!showOthers)}>
                {showOthers ? 'Hide' : 'Show'} {others.length} on other pages
              </button>
              {(showOthers || route === null) && others.map((item) => <Item key={item.annotation.id} item={item} anchor={null} tabId={null} run={run} />)}
            </div>
          )}
        </>
      )}
    </section>
  )
}

function Item({
  item,
  anchor,
  tabId,
  run,
}: {
  item: QueueItem
  anchor: AnchorState | null
  tabId: number | null
  run: (body: PanelRequest) => Promise<void>
}) {
  const { annotation, pending } = item
  const [reopening, setReopening] = useState(false)
  const [followUp, setFollowUp] = useState('')
  const target = annotation.targets[0]
  const where = target?.source ? `${target.source.file}:${target.source.line}` : target ? `<${target.tag}>` : ''
  const status = STATUS[annotation.status]
  const closed = annotation.status === 'done' || annotation.status === 'failed'

  return (
    <article className="flex flex-col gap-1.5 rounded-md border border-zinc-200 px-3 py-2">
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className={`rounded-full px-2 py-0.5 ${status.tone}`}>{status.label}</span>
        {pending && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-800">not sent yet</span>}
        {anchor && (
          <span className={ANCHOR[anchor].tone} title={ANCHOR[anchor].title}>
            {ANCHOR[anchor].label}
          </span>
        )}
        {tabId === null && <span className="font-mono text-zinc-500">{annotation.page.route}</span>}
      </div>
      <p className="line-clamp-3 break-words text-sm">{annotation.request.text}</p>
      {annotation.request.followUps.map((f) => (
        <p key={`${f.at}:${f.text.length}`} className="break-words border-l-2 border-zinc-200 pl-2 text-xs text-zinc-600">
          {f.text}
        </p>
      ))}
      {where && <p className="break-all font-mono text-[11px] text-zinc-500">{where}</p>}
      {annotation.result && (
        <p className={`break-words text-xs ${annotation.status === 'failed' ? 'text-red-700' : 'text-emerald-800'}`}>
          {annotation.status === 'failed' ? 'Agent could not do it: ' : 'Agent: '}
          {annotation.result.summary}
        </p>
      )}
      {annotation.status === 'in_progress' && annotation.lease && (
        <p className="text-xs text-violet-800">{annotation.lease.by} is working on it.</p>
      )}

      {reopening ? (
        <div className="flex flex-col gap-1.5">
          <textarea
            className="min-h-12 rounded-md border border-zinc-300 px-2 py-1 text-xs"
            placeholder="What is still wrong?"
            value={followUp}
            maxLength={4000}
            onChange={(event) => setFollowUp(event.target.value)}
          />
          <div className="flex gap-1.5">
            <Small
              disabled={!followUp.trim()}
              onClick={() => {
                void run({ type: 'queue-reopen', id: annotation.id, text: followUp }).then(() => setReopening(false))
              }}
            >
              Send back to the queue
            </Small>
            <Small onClick={() => setReopening(false)}>Cancel</Small>
          </div>
        </div>
      ) : (
        <div className="flex gap-1.5">
          {tabId !== null && anchor && anchor !== 'lost' && <Small onClick={() => void run({ type: 'queue-show', tabId, id: annotation.id })}>Show</Small>}
          {closed && <Small onClick={() => setReopening(true)}>Reopen</Small>}
          <Small onClick={() => void run({ type: 'queue-remove', id: annotation.id })}>Remove</Small>
        </div>
      )}
    </article>
  )
}

function Button({ className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={`rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:bg-zinc-300 ${className}`}
      {...props}
    />
  )
}

function Small({ className = '', ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={`rounded-md border border-zinc-300 px-2 py-1 text-xs text-zinc-700 hover:bg-zinc-50 disabled:text-zinc-300 ${className}`}
      {...props}
    />
  )
}
