# Annotation app

Click an element in a running React + Vite + Tailwind app, see exactly which Tailwind class or CSS rule set each style, then either save a class edit straight to the source file (manual mode) or hand a precise request to any coding agent (agent mode).

This repo is at **milestone 0**: the monorepo, package skeletons and a demo app to test against. None of the annotation features work yet.

## What's here

| Path | What it is | Status |
| --- | --- | --- |
| `apps/demo` | React 19 + Vite 8 + Tailwind v4 pricing page built from shadcn-style components (`cn()`, `cva` variants) | Working |
| `packages/vite-plugin` | Dev-only Vite plugin that will stamp host JSX with `data-ann-loc="file:line:col"` | Registered in the demo, no stamping yet (milestone 1) |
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
```

Try the helper CLI after a build:

```sh
node packages/helper/dist/cli.js help
```

Load the extension: build, open `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and pick `packages/extension/dist`. Clicking the toolbar icon opens the side panel.

## Build order

Source mapping comes first, because every later milestone depends on it.

| # | Milestone |
| --- | --- |
| 0 | Monorepo and demo app (done) |
| 1 | Vite plugin stamping |
| 2 | Helper skeleton and pairing |
| 3 | Extension picker and panel shell |
| 4 | Style provenance (CSSOM) |
| 5 | Manual class and text edits |
| 6 | Annotation queue |
| 7 | CLI and skill file |
| 8 | Owner-stack fallback |
