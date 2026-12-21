import { useEffect, useState, type ButtonHTMLAttributes, type FormEvent } from 'react'
import type { Grade } from '../content/layers.ts'
import type { HelperHealth } from '../helper-client.ts'
import { EMPTY_TAB_STATE, type ConnectionStatus, type PanelRequest, type Selection, type TabState } from '../messages.ts'
import { EditPanel } from './EditPanel.tsx'
import type { ElementChange } from '../edit/model.ts'
import { Composer, QueuePanel } from './QueuePanel.tsx'
import { StatePreview } from './StatePreview.tsx'
import { StylePanel } from './StylePanel.tsx'
import { useActiveTab, useWorker, type ActiveTab } from './useWorker.ts'

// Side panel. Milestone 2 added pairing with the helper, milestone 3 the
// picker and the selected element's source, milestone 4 the style panel,
// milestone 5 manual class and text edits, milestone 6 the annotation queue,
// milestone 8 the usage site and shared-component warnings, milestone 9 the
// scope picker and the check after each save, milestone 10 the opt-in state
// preview that forces hover and focus through Chrome's debugger.
export function App() {
  const { status, tabStates, queue, request, rememberTab } = useWorker()
  const tab = useActiveTab()
  const liveTab = tab?.inspectable ? tab : null
  const queuePanel = (
    <QueuePanel
      view={queue}
      tabId={liveTab?.id ?? null}
      tabUrl={liveTab?.url}
      tabState={liveTab ? (tabStates.get(liveTab.id) ?? EMPTY_TAB_STATE) : null}
      offline={status.kind !== 'connected'}
      request={request}
    />
  )

  return (
    <main className="flex min-h-screen flex-col gap-4 bg-white p-4 text-sm text-zinc-900">
      <header className="flex items-center justify-between">
        <h1 className="text-base font-semibold">Annotate</h1>
        <StatusBadge status={status} />
      </header>
      {status.kind === 'checking' && <p className="text-zinc-500">Looking for the helper…</p>}
      {status.kind === 'unpaired' && <PairForm helpers={status.helpers} request={request} />}
      {status.kind === 'offline' && (
        <section className="flex flex-col gap-3 rounded-lg border border-amber-300 bg-amber-50 p-4">
          <p>
            Paired with <strong>{status.projectName}</strong>, but the helper is not answering.
          </p>
          <p className="text-zinc-600">{status.message}</p>
          <div className="flex gap-2">
            <Button onClick={() => void request({ type: 'refresh' })}>Try again</Button>
            <Button variant="quiet" onClick={() => void request({ type: 'unpair' })}>
              Forget this helper
            </Button>
          </div>
        </section>
      )}
      {status.kind === 'offline' && queuePanel}
      {status.kind === 'connected' && (
        <>
          <section className="flex items-center justify-between rounded-lg border border-zinc-200 p-4">
            <div>
              <p className="font-medium">{status.projectName}</p>
              <p className="text-xs text-zinc-500">Helper on 127.0.0.1:{status.port}</p>
            </div>
            <Button variant="quiet" onClick={() => void request({ type: 'unpair' })}>
              Unpair
            </Button>
          </section>
          <Picker tab={tab} request={request} tabStates={tabStates} rememberTab={rememberTab} />
          {queuePanel}
        </>
      )}
    </main>
  )
}

type RequestFn = ReturnType<typeof useWorker>['request']

function StatusBadge({ status }: { status: ConnectionStatus }) {
  const [label, tone] =
    status.kind === 'connected'
      ? ['Connected', 'bg-emerald-100 text-emerald-800']
      : status.kind === 'offline'
        ? ['Helper offline', 'bg-amber-100 text-amber-800']
        : status.kind === 'unpaired'
          ? ['Not paired', 'bg-zinc-100 text-zinc-600']
          : ['Checking', 'bg-zinc-100 text-zinc-600']
  return <span className={`rounded-full px-2 py-0.5 text-xs ${tone}`}>{label}</span>
}

function PairForm({ helpers, request }: { helpers: HelperHealth[]; request: RequestFn }) {
  const [port, setPort] = useState<number | null>(null)
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const selected = helpers.find((h) => h.port === port) ?? helpers[0]

  if (helpers.length === 0) {
    return (
      <section className="flex flex-col gap-3 rounded-lg border border-dashed border-zinc-300 p-4">
        <p>No helper found on ports 5750 to 5759.</p>
        <p className="text-zinc-600">
          Run <code className="rounded bg-zinc-100 px-1">annotate dev</code> in your project, then check again.
        </p>
        <Button onClick={() => void request({ type: 'refresh' })}>Check again</Button>
      </section>
    )
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!selected) return
    setBusy(true)
    setError(null)
    try {
      await request({ type: 'pair', port: selected.port, code })
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-3 rounded-lg border border-zinc-200 p-4">
      {helpers.length > 1 ? (
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-zinc-600">Project</span>
          <select
            className="rounded-md border border-zinc-300 px-2 py-1.5"
            value={selected?.port}
            onChange={(event) => setPort(Number(event.target.value))}
          >
            {helpers.map((h) => (
              <option key={h.port} value={h.port}>
                {h.projectName} (port {h.port})
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p>
          Found <strong>{selected?.projectName}</strong> on port {selected?.port}.
        </p>
      )}
      {selected?.paired ? (
        <p className="text-amber-700">
          This helper is paired with another browser. Run <code className="rounded bg-zinc-100 px-1">annotate unpair</code>{' '}
          in the project first.
        </p>
      ) : (
        <>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-zinc-600">Pairing code from the terminal</span>
            <input
              className="rounded-md border border-zinc-300 px-2 py-1.5 font-mono tracking-widest"
              inputMode="numeric"
              autoComplete="off"
              placeholder="123 456"
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
          </label>
          <Button type="submit" disabled={busy || code.replace(/\D/g, '').length !== 6}>
            {busy ? 'Pairing…' : 'Pair'}
          </Button>
        </>
      )}
      {error && <p className="text-red-700">{error}</p>}
    </form>
  )
}

function Picker({
  tab,
  request,
  tabStates,
  rememberTab,
}: { tab: ActiveTab | null } & Pick<ReturnType<typeof useWorker>, 'request' | 'tabStates' | 'rememberTab'>) {
  if (!tab) return null
  if (!tab.inspectable) {
    return (
      <section className="rounded-lg border border-dashed border-zinc-300 p-4 text-zinc-600">
        Open your app on localhost or 127.0.0.1 in this tab to pick elements.
      </section>
    )
  }
  // Keyed by tab, so switching tabs starts with a clean error line.
  return (
    <TabPicker
      key={tab.id}
      tabId={tab.id}
      state={tabStates.get(tab.id) ?? EMPTY_TAB_STATE}
      request={request}
      rememberTab={rememberTab}
    />
  )
}

function TabPicker({
  tabId,
  state,
  request,
  rememberTab,
}: { tabId: number; state: TabState } & Pick<ReturnType<typeof useWorker>, 'request' | 'rememberTab'>) {
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState<ElementChange | null>(null)

  // Load the stored state when the panel opens or the active tab changes.
  useEffect(() => {
    request<TabState>({ type: 'get-tab', tabId })
      .then((loaded) => rememberTab(tabId, loaded))
      .catch(() => {})
  }, [tabId, request, rememberTab])

  const run = (body: PanelRequest) => {
    setError(null)
    request(body).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
  }
  const { inspecting, frozen } = state.page

  return (
    <>
      <section className="flex flex-col gap-3 rounded-lg border border-zinc-200 p-4">
        <div className="flex gap-2">
          <Button onClick={() => run({ type: 'inspect', tabId, on: !inspecting })}>
            {inspecting ? 'Stop picking' : 'Pick an element'}
          </Button>
          <Button variant="quiet" onClick={() => run({ type: 'freeze', tabId, on: !frozen })}>
            {frozen ? 'Unfreeze page' : 'Freeze page'}
          </Button>
        </div>
        <ul className="flex flex-col gap-1 text-xs text-zinc-500">
          <li>
            <Key>Alt+Shift+A</Key> starts or stops picking. Click selects, <Key>Alt</Key>+click moves to the layer below.
          </li>
          <li>
            <Key>F</Key> on the page or <Key>Alt+Shift+F</Key> freezes it, so menus and tooltips opened by scripts stay open.
            Menus that open on CSS hover alone still close; turn on state preview and force hover on the menu's trigger to hold
            them open.
          </li>
          <li>
            <Key>Esc</Key> unfreezes, then stops picking.
          </li>
        </ul>
        {error && <p className="text-red-700">{error}</p>}
      </section>
      <SelectionCard selection={state.selection} tabId={tabId} run={run} />
      {(state.selection || state.force.on || state.force.message) && (
        <StatePreview tabId={tabId} force={state.force} pickId={state.selection?.element.pickId ?? null} request={request} />
      )}
      {state.selection?.location && state.selection.location.grade === 'exact' && state.selection.element.ownStamp && (
        <EditPanel
          // A new pick or a saved edit (new file hash, or a new edit at the usage site or in the theme) starts a fresh draft.
          key={`${state.selection.pickedAt}:${state.selection.location.fileHash}:${state.selection.lastEdit?.id ?? ''}`}
          tabId={tabId}
          location={state.selection.location}
          instances={state.selection.element.instances}
          pageClasses={state.selection.styles?.classes.map((c) => c.name) ?? []}
          styles={state.selection.styles}
          usageSite={state.selection.usage?.chain[0] ?? null}
          lastEdit={state.selection.lastEdit}
          forcedStates={state.force.elements.find((e) => e.pickId === state.selection?.element.pickId)?.states ?? []}
          request={request}
          onDraft={setDraft}
        />
      )}
      {state.selection && (
        <Composer
          key={state.selection.pickedAt}
          tabId={tabId}
          selection={state.selection}
          draft={state.selection.location?.grade === 'exact' && state.selection.element.ownStamp ? draft : null}
          request={request}
        />
      )}
      {state.selection && (
        <StylePanel
          styles={state.selection.styles}
          error={state.selection.stylesError}
          onRefresh={() => run({ type: 'refresh-styles', tabId })}
        />
      )}
    </>
  )
}

const GRADE_TONE: Record<Grade, string> = {
  exact: 'bg-emerald-100 text-emerald-800',
  likely: 'bg-amber-100 text-amber-800',
  guess: 'bg-zinc-100 text-zinc-600',
}

function SelectionCard({
  selection,
  tabId,
  run,
}: {
  selection: Selection | null
  tabId: number
  run: (body: PanelRequest) => void
}) {
  const [copied, setCopied] = useState(false)
  if (!selection) {
    return <p className="px-1 text-zinc-500">Nothing selected yet.</p>
  }
  const { element, location } = selection
  const where = location ? `${location.file}:${location.line}:${location.column}` : null

  const copy = async () => {
    if (!where) return
    await navigator.clipboard.writeText(where)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-zinc-200 p-4">
      <header className="flex items-center justify-between gap-2">
        <p className="font-mono text-sm">
          &lt;{element.tag}&gt;{' '}
          <span className="text-xs text-zinc-500">
            {element.width}×{element.height}
          </span>
        </p>
        {location && <span className={`rounded-full px-2 py-0.5 text-xs ${GRADE_TONE[location.grade]}`}>{location.grade}</span>}
      </header>

      {selection.resolving && <p className="text-zinc-500">Looking up the source…</p>}

      {location && where && (
        <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1 text-xs">
          <dt className="text-zinc-500">Component</dt>
          <dd>{location.component ?? 'none (outside a component)'}</dd>
          <dt className="text-zinc-500">Defined in</dt>
          <dd className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <span className="min-w-0 break-all font-mono">
              {location.file}:{location.line}:{location.column}
            </span>
            <button type="button" className="text-zinc-500 underline hover:text-zinc-800" onClick={() => void copy()}>
              {copied ? 'Copied' : 'Copy file:line'}
            </button>
          </dd>
          <UsageRows selection={selection} />
          {location.tag !== element.tag && (
            <>
              <dt className="text-zinc-500">Stamped tag</dt>
              <dd className="font-mono">&lt;{location.tag}&gt;</dd>
            </>
          )}
        </dl>
      )}

      {location && <p className="text-xs text-zinc-500">{gradeNote(location.grade, element)}</p>}

      {!selection.resolving && selection.error && (
        <div className="flex flex-col gap-2">
          <p className="text-red-700">{selection.error}</p>
          {element.stamp && (
            <p className="break-all font-mono text-xs text-zinc-500">The page says: {element.stamp}</p>
          )}
        </div>
      )}

      <div className="flex gap-2">
        {!selection.resolving && selection.error && element.stamp && (
          <Button variant="quiet" onClick={() => run({ type: 'retry', tabId })}>
            Try again
          </Button>
        )}
        <Button variant="quiet" onClick={() => run({ type: 'clear', tabId })}>
          Clear selection
        </Button>
      </div>
    </section>
  )
}

/** The usage site (where the component is rendered) and how widely the component is used, under the definition site. */
function UsageRows({ selection }: { selection: Selection }) {
  const { location, usage, owners } = selection
  if (!location) return null
  const site = usage?.chain[0] ?? null
  const parents = usage?.chain.slice(1) ?? []
  const shared = location.sharedUse && location.sharedUse.count > 1 ? location.sharedUse : null
  return (
    <>
      <dt className="text-zinc-500">Used at</dt>
      <dd className="flex min-w-0 flex-col gap-1">
        {site ? (
          <span className="flex flex-wrap items-baseline gap-x-2">
            <span className="break-all font-mono">
              {site.file}:{site.line}:{site.column}
            </span>
            <span className={`rounded-full px-2 py-0.5 text-[11px] ${GRADE_TONE[site.grade]}`}>{site.grade}</span>
            <span className="text-zinc-500">
              as &lt;{site.name}&gt;{site.component ? ` in ${site.component}` : ''}
            </span>
          </span>
        ) : (
          <span className="text-zinc-500">{usageNote(selection, owners, usage)}</span>
        )}
        {parents.length > 0 && (
          <details className="text-zinc-500">
            <summary className="cursor-pointer">Rendered inside {parents.length} more</summary>
            <ul className="mt-1 flex flex-col gap-0.5">
              {parents.map((p) => (
                <li key={`${p.file}:${p.line}:${p.column}`} className="break-all font-mono">
                  &lt;{p.name}&gt; {p.file}:{p.line}
                </li>
              ))}
            </ul>
          </details>
        )}
      </dd>
      {shared && (
        <>
          <dt className="text-zinc-500">Shared</dt>
          <dd className="flex flex-col gap-1">
            <span>
              {shared.component} is rendered in {shared.count}
              {shared.truncated || shared.partial ? ' or more' : ''} places in your code
            </span>
            <details className="text-zinc-500">
              <summary className="cursor-pointer">Show where</summary>
              <ul className="mt-1 flex flex-col gap-0.5">
                {shared.sites.map((s) => (
                  <li key={`${s.file}:${s.line}:${s.column}`} className="break-all font-mono">
                    {s.file}:{s.line}
                  </li>
                ))}
                {shared.truncated && <li>and more</li>}
              </ul>
            </details>
          </dd>
        </>
      )}
    </>
  )
}

function usageNote(selection: Selection, owners: Selection['owners'], usage: Selection['usage']): string {
  if (usage?.error) return `Could not check: ${usage.error}`
  if (usage) return owners && owners.length > 0 ? 'Not found in your files' : 'Not known: React reported no parent component for it'
  if (owners) return 'Checking…'
  return selection.location?.component ? 'Not known yet' : 'Not inside a component'
}

function gradeNote(grade: Grade, element: Selection['element']): string {
  if (grade === 'exact') return 'Exact: this element carries its own source stamp, checked against the file on disk.'
  if (grade === 'likely') {
    if (element.stampVia === 'react') {
      return `Likely: this element has no stamped ancestor in the page, so this is the nearest stamped element${
        element.stampedTag ? ` <${element.stampedTag}>` : ''
      } up the React tree. The element was rendered somewhere else in the page, as a portal or a library's popup does.`
    }
    return `Likely: this element has no stamp of its own, so this is where your code renders the nearest stamped ancestor${
      element.stampedTag ? ` <${element.stampedTag}>` : ''
    }. The element itself comes from a library, a portal or raw HTML.`
  }
  return 'Guess: found by searching the source, not by a stamp.'
}

function Key({ children }: { children: string }) {
  return <kbd className="rounded border border-zinc-300 bg-zinc-50 px-1 font-mono text-[11px] text-zinc-700">{children}</kbd>
}

function Button({
  variant = 'primary',
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'quiet' }) {
  const tone =
    variant === 'primary'
      ? 'bg-zinc-900 text-white hover:bg-zinc-700 disabled:bg-zinc-300'
      : 'border border-zinc-300 text-zinc-700 hover:bg-zinc-50'
  return <button type="button" className={`rounded-md px-3 py-1.5 text-sm font-medium ${tone} ${className}`} {...props} />
}
