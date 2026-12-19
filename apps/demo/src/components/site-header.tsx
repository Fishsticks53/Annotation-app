import { Button } from './ui/button.tsx'

const links = ['Product', 'Pricing', 'Docs']

export function SiteHeader() {
  return (
    <header className="border-b border-zinc-200 bg-white">
      <div className="mx-auto flex h-16 max-w-5xl items-center justify-between px-6">
        <a href="#" className="text-lg font-bold tracking-tight text-zinc-900">
          Lumen
        </a>
        <nav className="hidden items-center gap-6 text-sm text-zinc-600 md:flex">
          {links.map((link) => (
            <a key={link} href="#" className="hover:text-zinc-900">
              {link}
            </a>
          ))}
        </nav>
        <Button variant="outline" size="sm">
          Sign in
        </Button>
      </div>
    </header>
  )
}
