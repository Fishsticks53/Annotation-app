import { cn } from '../lib/utils.ts'
import { Badge } from './ui/badge.tsx'
import { Button } from './ui/button.tsx'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from './ui/card.tsx'

export interface Plan {
  name: string
  description: string
  monthly: number
  features: string[]
  popular?: boolean
}

interface PlanCardProps {
  plan: Plan
  yearly: boolean
}

export function PlanCard({ plan, yearly }: PlanCardProps) {
  // Yearly billing gives two months free.
  const price = yearly ? Math.round((plan.monthly * 10) / 12) : plan.monthly

  return (
    <Card className={cn('relative', plan.popular && 'border-brand-500 ring-2 ring-brand-500')}>
      <CardHeader>
        <div className="flex items-center justify-between">
          <CardTitle>{plan.name}</CardTitle>
          {plan.popular && <Badge>Most popular</Badge>}
        </div>
        <CardDescription>{plan.description}</CardDescription>
      </CardHeader>
      <CardContent>
        <p className="flex items-baseline gap-1">
          <span className="text-4xl font-bold text-zinc-900">${price}</span>
          <span className={`text-sm text-zinc-500`}>/ month</span>
        </p>
        <ul className="mt-6 space-y-2 text-sm text-zinc-600">
          {plan.features.map((feature) => (
            <li key={feature} className="flex items-center gap-2">
              <span className="size-1.5 rounded-full bg-brand-500" />
              {feature}
            </li>
          ))}
        </ul>
      </CardContent>
      <CardFooter>
        <Button className="w-full" variant={plan.popular ? 'default' : 'outline'}>
          Start free trial
        </Button>
      </CardFooter>
    </Card>
  )
}
