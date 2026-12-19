# Annotation app

Click an element in a running React + Vite + Tailwind app, see exactly which Tailwind class or CSS rule set each style, then either save a class edit straight to the source file (manual mode) or hand a precise request to any coding agent (agent mode).

This repo is at **milestone 1**: the demo app and the dev-only Vite plugin that tags every element with its source file and line. The helper, extension panel and edits come next.

## What's here

| Path | What it is | Status |
| --- | --- | --- |
| `apps/demo` | React 19 + Vite 8 + Tailwind v4 pricing page built from shadcn-style components (`cn()`, `cva` variants) | Working |
| `packages/vite-plugin` | Dev-only Vite plugin that stamps host JSX with `data-ann-loc="file:line:col"` | Working (milestone 1) |
| `packages/helper` | Local Node helper and `annotate` CLI: source mapping, edits, annotation queue | CLI prints help; commands are stubs (milestones 2, 6, 7) |
| `packages/extension` | Chrome MV3 extension with a side panel (React + Tailwind) | Side panel shell only (milestone 3) |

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
pnpm build       # builds every package and the demo
pnpm typecheck   # TypeScript across the workspace
pnpm lint        # oxlint
pnpm test        # plugin tests, then checks every element in the demo is stamped and the build has none
```

Try the helper CLI after a build:

```sh
node packages/helper/dist/cli.js help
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

## Build order

Source mapping comes first, because every later milestone depends on it.

| # | Milestone |
| --- | --- |
| 0 | Monorepo and demo app (done) |
| 1 | Vite plugin stamping (done) |
| 2 | Helper skeleton and pairing |
| 3 | Extension picker and panel shell |
| 4 | Style provenance (CSSOM) |
| 5 | Manual class and text edits |
| 6 | Annotation queue |
| 7 | CLI and skill file |
| 8 | Owner-stack fallback |
