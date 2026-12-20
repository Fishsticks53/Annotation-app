// Which route a page is on, so annotations are filed under the page they were
// made on (spec: Routes). Kept free of chrome.* APIs for tests.

/**
 * The route part of a URL: the path without a trailing slash, plus the hash
 * when it holds a hash-router path such as "#/settings". The query is left
 * out, so ?tab=2 does not split one page's annotations.
 */
export function routeOf(url: string | undefined): string | null {
  if (!url) return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  const pathname = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') || '/' : '/'
  const hash = parsed.hash.startsWith('#/') ? parsed.hash.replace(/\/+$/, '') : ''
  return pathname + hash
}

/** True when two URLs are the same app (scheme, host and port) on the same route. */
export function samePage(a: string | undefined, b: string | undefined): boolean {
  const routeA = routeOf(a)
  if (routeA === null || routeA !== routeOf(b)) return false
  return new URL(a!).origin === new URL(b!).origin
}

/** True when two URLs are the same app, whatever the route. */
export function sameApp(a: string | undefined, b: string | undefined): boolean {
  try {
    return new URL(a!).origin === new URL(b!).origin
  } catch {
    return false
  }
}
