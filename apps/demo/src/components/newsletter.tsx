import { useState, type FormEvent } from 'react'
import { Button } from './ui/button.tsx'
import { Input } from './ui/input.tsx'

export function Newsletter() {
  const [submitted, setSubmitted] = useState(false)

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmitted(true)
  }

  return (
    <section className="bg-brand-50">
      <div className="mx-auto flex max-w-5xl flex-col items-center gap-4 px-6 py-12 text-center">
        <h2 className="text-xl font-semibold text-zinc-900">Get product updates</h2>
        {submitted ? (
          <p className="text-sm text-brand-700">Thanks, you're on the list.</p>
        ) : (
          <form onSubmit={handleSubmit} className="flex w-full max-w-md gap-2">
            <Input type="email" required placeholder="you@example.com" aria-label="Email address" />
            <Button type="submit">Subscribe</Button>
          </form>
        )}
      </div>
    </section>
  )
}
