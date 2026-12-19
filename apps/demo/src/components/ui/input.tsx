import type { ComponentProps } from 'react'
import { cn } from '../../lib/utils.ts'

export function Input({ className, type = 'text', ...props }: ComponentProps<'input'>) {
  return (
    <input
      type={type}
      className={cn(
        'h-10 w-full rounded-md border border-zinc-300 bg-white px-3 text-sm text-zinc-900 placeholder:text-zinc-400 focus-visible:outline-2 focus-visible:outline-brand-500',
        className,
      )}
      {...props}
    />
  )
}
