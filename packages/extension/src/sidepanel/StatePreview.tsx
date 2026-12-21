// State preview (milestone 10): turns Chrome's debugger on for the tab and
// forces hover, focus or pressed on the selected element, so the rules for
// that state show on the page and in the style panel, and a class added with
// the matching variant can be seen before it is saved.

import { useState, type ButtonHTMLAttributes } from 'react'
import { FORCEABLE_STATES, MAX_FORCED, type ForceState } from '../force/states.ts'
import type { PanelRequest } from '../messages.ts'

type RequestFn = <T = unknown>(body: PanelRequest) => Promise<T>

export function StatePreview({
  tabId,
  force,
  pickId,
  request,
}: {
  tabId: number
  force: ForceState
  /** The selected element's pick, or null with nothing selected. */
  pickId: number | null
  request: RequestFn
}) {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const run = (body: PanelRequest) => {
    setError(null)
    setBusy(true)
    request(body)
      .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setBusy(false))
  }

  const mine = pickId === null ? null : (force.elements.find((e) => e.pickId === pickId) ?? null)
  const others = force.elements.filter((e) => e !== mine)

  if (!force.on) {
    return (
      <section className="flex flex-col gap-2 rounded-lg border border-zinc-200 p-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-zinc-900">State preview</h2>
          <SmallButton disabled={busy} onClick={() => run({ type: 'force-start', tabId })}>
            Turn on
          </SmallButton>
        </div>
        <p className="text-xs text-zinc-500">
          Makes the selected element act as if it were hovered, focused or pressed, so you can see and edit those styles. It
          uses Chrome's debugger, so Chrome shows a bar saying Annotate is debugging the browser while it is on.
        </p>
        {force.message && <p className="text-xs text-amber-800">{force.message}</p>}
        {error && <p className="text-xs text-red-700">{error}</p>}
      </section>
    )
  }

  return (
    <section className="flex flex-col gap-2 rounded-lg border border-violet-300 bg-violet-50/40 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-zinc-900">State preview</h2>
        <SmallButton disabled={busy} onClick={() => run({ type: 'force-stop', tabId })}>
          Turn off
        </SmallButton>
      </div>
      {pickId === null ? (
        <p className="text-xs text-zinc-500">Pick an element to force a state on it.</p>
      ) : (
        <div className="flex flex-wrap gap-1" role="group" aria-label="Force a state on the selected element">
          {FORCEABLE_STATES.map(({ state, label }) => {
            const on = mine?.states.includes(state) ?? false
            return (
              <button
                key={state}
                type="button"
                aria-pressed={on}
                disabled={busy}
                className={`rounded-full border px-2 py-0.5 font-mono text-xs ${
                  on ? 'border-violet-600 bg-violet-600 text-white' : 'border-zinc-300 text-zinc-700 hover:bg-zinc-50'
                }`}
                onClick={() => run({ type: 'force-state', tabId, state, on: !on })}
                title={`${on ? 'Stop forcing' : 'Force'} ${state} on the selected element`}
              >
                {label}
              </button>
            )
          })}
        </div>
      )}
      {mine && (
        <p className="text-xs text-zinc-600">
          Forced on this element: <span className="font-mono">{mine.states.join(' ')}</span>. New classes default to that variant.
        </p>
      )}
      {others.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="text-xs text-zinc-500">
            Still forced elsewhere (handy for holding a hover menu open while you pick inside it):
          </p>
          <ul className="flex flex-col gap-1">
            {others.map((e) => (
              <li key={e.token} className="flex items-center justify-between gap-2 text-xs">
                <span className="min-w-0 truncate font-mono text-zinc-700" title={e.stamp ?? undefined}>
                  &lt;{e.tag}&gt; {e.states.join(' ')}
                  {e.stamp ? ` · ${e.stamp}` : ''}
                </span>
                <SmallButton disabled={busy} onClick={() => run({ type: 'force-clear', tabId, token: e.token })}>
                  Clear
                </SmallButton>
              </li>
            ))}
          </ul>
        </div>
      )}
      {force.elements.length >= MAX_FORCED && !mine && (
        <p className="text-xs text-amber-800">{MAX_FORCED} elements have forced states, the most at once. Clear one to force another.</p>
      )}
      {error && <p className="text-xs text-red-700">{error}</p>}
    </section>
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
