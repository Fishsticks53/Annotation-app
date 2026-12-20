# Annotation app

Click an element in a running React + Vite + Tailwind app, see exactly which Tailwind class or CSS rule set each style, then either save a class edit straight to the source file (manual mode) or hand a precise request to any coding agent (agent mode).

This repo is at **milestone 2**: the demo app, the dev-only Vite plugin that tags every element with its source file and line, and a local helper the extension pairs with to look those locations up. The element picker, style panel and edits come next.

## What's here

| Path | What it is | Status |
| --- | --- | --- |
| `apps/demo` | React 19 + Vite 8 + Tailwind v4 pricing page built from shadcn-style components (`cn()`, `cva` variants) | Working |
| `packages/vite-plugin` | Dev-only Vite plugin that stamps host JSX with `data-ann-loc="file:line:col"` | Working (milestone 1) |
| `packages/helper` | Local Node helper and `annotate` CLI: source mapping, edits, annotation queue | `dev`, `pair`, `unpair` and the `resolve` RPC work (milestone 2); other commands are stubs (milestones 6, 7) |
| `packages/extension` | Chrome MV3 extension with a side panel (React + Tailwind) | Pairs with the helper and looks up a pasted location (milestone 2); picker in milestone 3 |

The demo deliberately mixes the class forms the tool has to handle: plain string literals, a template literal, `cn()` with conditionals, and `cva` variants.

## Requirements

- Node 22.12 or newer
- pnpm 10 (`corepack enable` picks up the version pinned in `package.json`)
- Chrome 144 or newer, for the extension

## Commands

Run these from the repo root.

```sh
pnpm install
pnpm dev         # builds the Vite plugin, then starts the demo at http://localhost:5173
pnpm helper      # builds and starts the helper for the demo on 127.0.0.1 (run next to pnpm dev)
pnpm build       # builds every package and the demo
pnpm typecheck   # TypeScript across the workspace
pnpm lint        # oxlint
pnpm test        # plugin, helper and extension tests, then checks every demo element is stamped and the build has none
```

Load the extension: build, open `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and pick `packages/extension/dist`. Clicking the toolbar icon opens the side panel.

## Source locations (milestone 1)

React 19 no longer records where an element was written (`_debugSource` is gone), so `@annotate/vite-plugin` adds it at compile time. Under `vite dev` it parses each `.jsx` and `.tsx` file in the project and gives every host element (`<div>`, `<button>`, `<svg>`, `<my-widget>`) an attribute pointing at its opening tag:

```html
<div data-ann-loc="src/components/plan-card.tsx:26:9" class="flex items-center justify-between">
```

- The path is relative to the Vite root, with forward slashes on every OS. Line and column are 1-based.
- Components (`<Button>`), member tags (`<motion.div>`) and fragments get no attribute; the host elements they render are stamped where those are written, for example `src/components/ui/button.tsx` for every `<Button>`. Showing the usage site comes in milestone 8.
- Files in `node_modules`, files outside the Vite root and files that fail to parse are left untouched.
- It never writes to source files and never runs in `vite build`, so production output has no attributes.

**Try it:** run `pnpm dev`, open http://localhost:5173, open the browser console and Alt+click (Option+click on macOS) any element. The console logs the tag and its `file:line:col`, or the nearest stamped ancestor for elements that came from somewhere else. Alt+click is swallowed so links and buttons don't fire. This logger is a stand-in until the extension's picker (milestone 3).

Options, all optional:

```ts
annotate({
  attribute: 'data-ann-loc', // attribute name
  include: /\.[jt]sx$/,      // files to stamp
  exclude: undefined,        // files to skip, e.g. /\.stories\.tsx$/
  altClickLog: true,         // inject the Alt+click console logger
})
```

## Helper and pairing (milestone 2)

The helper is a small Node server that runs next to `vite dev`, in the same folder (the Vite root). It is the only part that will read and write your source files, so it only talks to the extension you pair with it.

**Try it:**

1. `pnpm dev` in one terminal and `pnpm helper` in another. The helper prints its port and a 6-digit pairing code.
2. Build and load the extension (above), then click its toolbar icon. The side panel finds the helper and asks for the code.
3. Type the code and choose **Pair**. The panel shows the project as connected.
4. Alt+click an element in the demo, copy the `file:line:col` from the console, paste it into **Look up**. The panel shows the file, tag, component and grade.

CLI commands, run in the project folder (or pass `--root <dir>`):

| Command | What it does |
| --- | --- |
| `annotate dev` | Starts the helper on the first free port from 5750 to 5759 and prints a pairing code if no browser is paired |
| `annotate pair` | Asks the running helper for a new code (codes expire after 5 minutes) |
| `annotate unpair` | Revokes the paired browser, closes its connection and prints a new code |

How it stays safe:

- It listens on 127.0.0.1 only, and refuses any request whose `Host` header is not `127.0.0.1` or `localhost` on its port, which blocks DNS rebinding.
- The extension connects to `ws://127.0.0.1:<port>/rpc` with JSON-RPC 2.0. The helper refuses the connection unless its `Origin` is a Chrome extension, and once paired, only that extension. A web page can never connect.
- Each connection must `pair` with the code or say `hello` with its token within 10 seconds. A code works once, expires after 5 minutes, and is thrown away after 5 wrong guesses. The token stays in the extension's `chrome.storage.local`; the helper keeps only its SHA-256 hash in `.annotate/pairing.json`, so pairing survives a helper restart.
- `resolve(stamp)` trusts nothing in the stamp: the path must stay inside the project after symlinks, must be a `.tsx` or `.jsx` file outside `node_modules`, and the line and column must land on an element the Vite plugin itself stamps. It returns the file, line, column, tag, component, grade (`exact`) and a hash of the file for later edits.
- The CLI talks to `POST /cli` with the token in `.annotate/cli-token` (mode 0600), and requests that carry an `Origin` header are refused.

The helper writes `.annotate/helper.json` (port, process id, project id) while it runs and removes it on exit. `.annotate/` is gitignored.

## Build order

Source mapping comes first, because every later milestone depends on it.

| # | Milestone |
| --- | --- |
| 0 | Monorepo and demo app (done) |
| 1 | Vite plugin stamping (done) |
| 2 | Helper skeleton and pairing (done) |
| 3 | Extension picker and panel shell |
| 4 | Style provenance (CSSOM) |
| 5 | Manual class and text edits |
| 6 | Annotation queue |
| 7 | CLI and skill file |
| 8 | Owner-stack fallback |
