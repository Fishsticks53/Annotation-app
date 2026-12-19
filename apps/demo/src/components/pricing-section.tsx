import { useState } from 'react'
import { cn } from '../lib/utils.ts'
import { PlanCard, type Plan } from './plan-card.tsx'

const plans: Plan[] = [
  {
    name: 'Starter',
    description: 'For side projects and trying things out.',
    monthly: 9,
    features: ['1 project', 'Community support', '7-day history'],
  },
  {
    name: 'Pro',
    description: 'For small teams shipping every week.',
    monthly: 29,
    features: ['10 projects', 'Email support', '90-day history', 'Shared reviews'],
    popular: true,
  },
  {
    name: 'Scale',
    description: 'For larger teams with stricter needs.',
    monthly: 79,
    features: ['Unlimited projects', 'Priority support', '1-year history', 'SSO'],
  },
]

export function PricingSection() {
  const [yearly, setYearly] = useState(false)

  return (
    <section className="mx-auto max-w-5xl px-6 py-16">
      <div className="text-center">
        <h2 className="text-3xl font-bold tracking-tight text-zinc-900">Pricing</h2>
        <p className="mt-2 text-zinc-600">Pick a plan. Switch or cancel any time.</p>
      </div>

      <div className="mt-8 flex justify-center">
        <div className="inline-flex rounded-lg bg-zinc-100 p-1 text-sm">
          {(['Monthly', 'Yearly'] as const).map((label) => {
            const active = (label === 'Yearly') === yearly
            return (
              <button
                key={label}
                type="button"
                onClick={() => setYearly(label === 'Yearly')}
                className={cn(
                  'rounded-md px-4 py-1.5 font-medium transition-colors',
                  active ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-900',
                )}
              >
                {label}
              </button>
            )
          })}
        </div>
      </div>

      <div className="mt-10 grid gap-6 md:grid-cols-3">
        {plans.map((plan) => (
          <PlanCard key={plan.name} plan={plan} yearly={yearly} />
        ))}
      </div>
    </section>
  )
}
