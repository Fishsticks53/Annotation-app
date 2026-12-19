import { Newsletter } from './components/newsletter.tsx'
import { PricingSection } from './components/pricing-section.tsx'
import { SiteHeader } from './components/site-header.tsx'

export function App() {
  return (
    <div className="min-h-screen bg-zinc-50 font-sans text-zinc-900">
      <SiteHeader />
      <main>
        <PricingSection />
        <Newsletter />
      </main>
      <footer className="py-8 text-center text-xs text-zinc-500">Demo app for the annotation tools.</footer>
    </div>
  )
}
