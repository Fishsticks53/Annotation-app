import { useState, type ButtonHTMLAttributes, type FormEvent } from 'react'
import type { HelperHealth, ResolvedLocation } from '../helper-client.ts'
import type { ConnectionStatus } from '../messages.ts'
import { useWorker } from './useWorker.ts'

// Side panel. Milestone 2 adds pairing with the helper and a manual location
// lookup; milestone 3 fills in the selected element, milestone 4 the style
// panel, milestone 6 the queue.
export function App() {
  const { status, request } = useWorker()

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
          <LookupForm request={request} />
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

function LookupForm({ request }: { request: RequestFn }) {
  const [stamp, setStamp] = useState('')
  const [result, setResult] = useState<ResolvedLocation | null>(null)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    setResult(null)
    try {
      setResult((await request({ type: 'resolve', stamp: stamp.trim() })) ?? null)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-dashed border-zinc-300 p-4">
      <p className="text-zinc-600">
        The element picker arrives in milestone 3. Until then, paste a <code className="rounded bg-zinc-100 px-1">data-ann-loc</code>{' '}
        value (Alt+click an element and copy it from the page console) to check the helper finds it.
      </p>
      <form onSubmit={(event) => void submit(event)} className="flex gap-2">
        <input
          className="min-w-0 flex-1 rounded-md border border-zinc-300 px-2 py-1.5 font-mono text-xs"
          placeholder="src/components/plan-card.tsx:12:5"
          value={stamp}
          onChange={(event) => setStamp(event.target.value)}
        />
        <Button type="submit" disabled={!stamp.trim()}>
          Look up
        </Button>
      </form>
      {error && <p className="text-red-700">{error}</p>}
      {result && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
          <dt className="text-zinc-500">File</dt>
          <dd className="font-mono">
            {result.file}:{result.line}:{result.column}
          </dd>
          <dt className="text-zinc-500">Element</dt>
          <dd className="font-mono">&lt;{result.tag}&gt;</dd>
          <dt className="text-zinc-500">Component</dt>
          <dd>{result.component ?? 'none'}</dd>
          <dt className="text-zinc-500">Grade</dt>
          <dd>{result.grade}</dd>
        </dl>
      )}
    </section>
  )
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
