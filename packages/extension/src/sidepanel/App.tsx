// Side panel shell. Milestone 3 fills in the selected element, milestone 4 the
// style panel, milestone 6 the queue.
export function App() {
  return (
    <main className="flex min-h-screen flex-col gap-4 bg-white p-4 text-sm text-zinc-900">
      <header className="flex items-center justify-between">
        <h1 className="text-base font-semibold">Annotate</h1>
        <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-xs text-zinc-600">Not paired</span>
      </header>
      <section className="rounded-lg border border-dashed border-zinc-300 p-4 text-zinc-500">
        No element selected. The picker arrives in a later milestone.
      </section>
    </main>
  )
}
