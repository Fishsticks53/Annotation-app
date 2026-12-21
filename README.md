# Annotation app

Click an element in a running React + Vite + Tailwind app, see exactly which Tailwind class or CSS rule set each style, then either save a class edit straight to the source file (manual mode) or hand a precise request to any coding agent (agent mode).

This repo is at **milestone 10**, which finishes v1.x. v1 (milestones 0 to 8) brought the demo app, the dev-only Vite plugin that tags every element with its source file and line, a local helper the extension pairs with to look those locations up, the extension's element picker, a side panel that shows where the picked element lives and where each of its styles comes from, manual mode (static Tailwind class swaps and plain text edits written straight to the source file, with undo), the annotation queue that agent mode hands to your coding agent, the CLI commands and skill file your agent uses to work through it, and the usage site and shared-component warning for elements inside components used in more than one place. Milestone 9 adds the scope picker (save an edit to this use, the component, or a theme token) and a check after every save that reads the element again and compares it with what you asked for. Milestone 10 adds state preview, an opt-in mode that uses Chrome's debugger to force hover, focus or pressed on an element so you can see and edit those styles.

## What's here

| Path | What it is | Status |
| --- | --- | --- |
| `apps/demo` | React 19 + Vite 8 + Tailwind v4 pricing page built from shadcn-style components (`cn()`, `cva` variants) | Working |
| `packages/vite-plugin` | Dev-only Vite plugin that stamps host JSX with `data-ann-loc="file:line:col"` | Working (milestone 1) |
| `packages/helper` | Local Node helper and `annotate` CLI: source mapping, edits, annotation queue | `dev`, `pair`, `unpair`, `list` and the `resolve`, `relativize`, `applyEdit`, `undo` and `queue.*` RPCs (milestones 2, 4, 5, 6); `init`, `next`, `show`, `done`, `fail` and `watch` plus the agent skill file (milestone 7); the `usage` RPC and shared-component counts (milestone 8); `usageTarget`, `applyEdit` at a usage site, `theme.lookup` and `applyTokenEdit` (milestone 9) |
| `packages/extension` | Chrome MV3 extension: content script picker plus a side panel (React + Tailwind) | Pairs with the helper (milestone 2); picker, layer cycling, freeze and the selected element's file, line, component and grade (milestone 3); style provenance (milestone 4); manual class and text edits with live preview and undo (milestone 5); the annotation queue, with an offline copy (milestone 6); a main-world reader for React's owner stack, the usage site and the shared-component warning (milestone 8); the scope picker, theme token editor and the check after saving (milestone 9); state preview through Chrome's debugger (milestone 10) |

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
- Components (`<Button>`), member tags (`<motion.div>`) and fragments get no attribute; the host elements they render are stamped where those are written, for example `src/components/ui/button.tsx` for every `<Button>`. The panel shows the usage site too (milestone 8, below).
- Files in `node_modules`, files outside the Vite root and files that fail to parse are left untouched.
- It never writes to source files and never runs in `vite build`, so production output has no attributes.

**Try it:** run `pnpm dev`, open http://localhost:5173, open the browser console and Alt+click (Option+click on macOS) any element. The console logs the tag and its `file:line:col`, or the nearest stamped ancestor for elements that came from somewhere else. Alt+click is swallowed so links and buttons don't fire. It is handy without the extension; while the extension's picker is on, it steps aside and Alt+click cycles layers instead.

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
4. Pick an element (next section).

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

## Picker and panel (milestone 3)

With the helper paired and the demo open on localhost, start picking with **Pick an element** in the side panel or <kbd>Alt+Shift+A</kbd> on the page.

| Input | What it does |
| --- | --- |
| Hover | Outlines the element under the pointer with a label: tag, `file:line`, size, and which layer you are on |
| Click | Selects the outlined element and stops picking. The click never reaches the page, so links and buttons don't fire |
| <kbd>Alt</kbd>+click | Moves the outline to the next layer under the pointer, wrapping back to the top. Wrappers with the same box that draw nothing are skipped |
| <kbd>F</kbd> while picking, or <kbd>Alt+Shift+F</kbd> anywhere | Freezes the page: it stops hearing the pointer, focus and keys, and CSS animations pause, so menus and tooltips opened by scripts stay open while you pick inside them. Scrolling still works |
| <kbd>Esc</kbd> | Unfreezes, then stops picking |

The side panel then shows the element's tag and size, its component, file, line and column, and a grade:

- **exact**: the element carries its own stamp, and the helper checked it against the file on disk.
- **likely**: the element has no stamp (it came from a library, a portal or raw HTML), so the panel shows where your code renders its nearest stamped ancestor.
- An element with no stamped DOM ancestor gets the nearest stamp up the React tree instead (milestone 8), which covers portals. With neither, it gets no location.

How it works: the content script runs in every `http://localhost` and `http://127.0.0.1` tab from `document_start`, so its listeners run before the page's. It draws in a closed shadow root on a manual popover, which keeps it above the page's own dialogs and out of reach of page CSS. What it reads from the page is only display data; the helper still checks every stamp before trusting it. Tabs opened before the extension was loaded get the script injected the first time you pick. The shortcuts can be changed at `chrome://extensions/shortcuts`.

Limits for now: menus that open on CSS `:hover` alone close when the pointer leaves, because holding `:hover` needs the DevTools Protocol (milestone 10). Elements inside iframes can't be picked.

## Style provenance (milestone 4)

Below the selected element, the side panel lists its styles in four groups (Layout, Typography, Fill and border, Other). Each row shows the computed value and where it comes from:

- **Tailwind class**, such as `bg-brand-600`, with its variants (`md:hover:…`) and the theme variable behind the value, such as `--color-brand-600` with a color swatch. A class on a parent that styles its children, like `space-y-2`, is named with its parent.
- **CSS rule**, with its selector, file and cascade layer, for anything that is not a Tailwind utility (Tailwind's base styles included).
- **style attribute**, or **inherited from** an ancestor, which is named along with its own source. A reset that says `inherit` (Tailwind sets `color: inherit` on buttons) shows both.
- Values that go through Tailwind's internal variables are traced: a `ring-2` box shadow lists `--tw-ring-color` from `ring-brand-500`, and its token.
- **Show other rules** lists declarations that lose (struck through) and ones waiting on a state or breakpoint: "hover:bg-brand-700, on hover", "md:flex, at 48rem (768px) and up".

The header gives the viewport width, the active Tailwind breakpoint, dark mode, and any state the element had when read. Rows set only by Tailwind's base styles (`margin: 0` on everything) are hidden until you tick the box. The panel reads the styles again when the element is hovered or focused, its classes change, the window is resized or Vite hot-reloads the CSS; **Read again** does it by hand.

How it works: Vite serves CSS in dev as same-origin `<style>` tags, so the content script reads every rule through the CSSOM, with no extra permission. It walks `@layer`, `@media`, `@supports` and nested rules, matches each selector with `element.matches()` (and again with `:hover`, `:focus` and the like removed, to find rules for other states), then applies the cascade: `!important`, the style attribute, cascade layers (reversed for `!important`), specificity, then order. Stylesheet names are made project-relative by the helper's `relativize` RPC, which only compares text and reads nothing from disk; absolute paths are not kept.

Checked by `test/demo-provenance.test.ts`: 30 elements of the demo, rendered through the demo's own Vite pipeline with its real Tailwind output, at two viewport widths and with a hovered button. That check runs in Node with a stand-in DOM, not in Chrome.

Limits for now: styles of pseudo-elements (`::placeholder`, `::before`) are not listed. Container queries are shown as "not checked". Stylesheets from another origin without CORS can't be read, and the panel says how many were skipped. Holding `:hover` to read hover styles live needs the DevTools Protocol (milestone 10); until then they are listed as waiting on hover.

## Manual edits (milestone 5)

Pick an element that carries its own stamp (grade **exact**) and the side panel shows **Edit in code** under it:

- **Classes**: every class written as a plain string in the element's `className` is a chip. Click a chip to swap it (`p-4` to `p-6`), use × to remove it, or add a class with the box below, choosing when it applies (always, hover, focus, a breakpoint or dark mode) so the right variant prefix goes in front. Raw values such as `p-[17px]` get a note that they skip your theme.
- **Text**: a plain JSX text child, such as `<h2>Pricing</h2>`, can be edited in place.
- The page shows the draft as you go, on every element rendered from the same line. Nothing touches the file until **Save to code**; **Discard** puts the page back.
- When one line renders several elements (every `<Card>` on the page), the panel says so and asks you to press Save a second time.
- **Undo last edit** takes back the newest edit the helper wrote, in whichever file. It refuses if that file changed since, so it never overwrites newer work.

What can be written, by `className` form:

| Form | Example | Manual edit |
| --- | --- | --- |
| String literal | `className="p-4 bg-white"` | Yes |
| Template literal, no `${}` | ``className={`p-4 bg-white`}`` | Yes |
| `cn()`, `clsx()`, `cx()`, `twMerge()`, `twJoin()`, `classnames()` | `cn('p-4', active && 'bg-blue-500')` | Only the plain literal arguments, here `p-4`. Classes under a condition are shown as conditional and refused |
| Variable, cva variant, `${}` template, other calls | `className={styles}`, `cn(buttonVariants({ size }))` | No: refused with a reason. Classes the page shows but the source doesn't write are shown dashed |
| No `className` | `<main>` | A class can be added, which adds `className="…"`, unless props are spread onto the element |
| Plain JSX text child | `<h2>Pricing</h2>` | Yes, single-line text. Text mixed with `{expressions}` or elements is refused |

How the helper writes, in order: it checks the stamp as `resolve` does (inside the project after symlinks, a `.tsx` or `.jsx` file outside `node_modules`, at a location the plugin stamps); if the file changed since you picked the element, it checks the same tag still sits at that line and column and that the classes or text you are changing are still there; it replaces only the characters of the targeted class or text (so comments, formatting, line endings and the rest of the file stay byte-for-byte the same); it parses the result and gives up if it would not parse; it writes a temp file and renames it over the original; and it records the change in `.annotate/history.jsonl` for undo. Writes to a file run one at a time and at least 120 ms apart, because Vite's watcher drops a change that follows another within about 50 ms. Text is written with `{`, `}`, `<` and `>` as entities, so the page shows exactly what you typed.

Checked by `packages/extension/test/demo-edit.test.ts`: a copy of the demo runs under its own Vite dev server, a client that pairs like the extension swaps a class and edits text through `applyEdit`, and the test waits for Vite's watcher, renders the app again and checks the new class (with Tailwind's CSS for it) and text, all within a second (about 250 ms here). It also checks that undo restores the file byte for byte, that Button's cva classes are refused, and that only the plain literal of a `cn()` call is written. That runs in Node, not in Chrome; the panel and the live preview have not been tried in a real browser yet.

How often manual mode can write, measured with `pnpm --filter @annotate/helper refusal-rate <folder>` on three public Tailwind projects (counted per element in the source, not per element on the page):

| Project | Elements with a className | All classes editable | Some editable | None editable | Plain text editable |
| --- | --- | --- | --- | --- | --- |
| shadcn-ui/taxonomy | 333 | 80% | 16% | 4% | 73% |
| vercel/ai-chatbot | 369 | 75% | 22% | 3% | 72% |
| nextjs/saas-starter | 157 | 92% | 6% | 2% | 64% |

The few "none editable" elements are the shared, cva-built ones such as Button, which a page renders many times, so on screen the share is higher than in the source.

Limits for now: picking from the Tailwind scale or theme colors (the spec's pickers) is not built yet; you type class names. Conflicting utilities are only tidied by swapping a chip, not by detecting that a new `p-6` clashes with `p-4`. Prettier with `prettier-plugin-tailwindcss` is not run after a write. Elements without their own stamp (grade **likely**) can't be edited by hand. Since milestone 7, **Save** is refused while an agent holds an annotation on the same file (the reason says which agent); the panel does not show a lock badge on those elements yet.

## Annotation queue (milestone 6)

Agent mode starts here. Pick an element, type what should change under **Ask your agent** and press **Add to queue** (or Ctrl/Cmd+Enter). The annotation carries the request, the element's source location (checked by the helper against the file, never taken from the page), its text as quoted data, its state and breakpoint, every style with the class, variant, theme token and stylesheet behind it, and anything you drafted in **Edit in code** as the proposed change. Your coding agent picks it up through the CLI and skill file (milestone 7, below).

- **Storage**: one JSON file per annotation in `.annotate/annotations/<id>.json`, in the payload format from the spec (`schema: "annotate/v1"`). `.annotate/` is in `.gitignore`. The helper reads the files on every call, so the queue is the same after a helper restart.
- **No duplicates on retry**: the extension makes each annotation's id (a ULID) before the first send, and each change carries its own id too. If the reply is lost, the change waits and is sent again with the same id, and the helper sees it already has it.
- **Status**: draft, open, in progress (claimed by an agent for 15 minutes; a lapsed claim goes back to open), done and failed. In the panel you can **Reopen** a done or failed annotation with a follow-up, and **Remove** any annotation.
- **Helper offline**: the panel keeps showing the last list from `chrome.storage.local`. Reopen and remove still work and wait in an outbox, which is sent in order when the helper is back. A change the helper then refuses is shown with its reason.
- **Routes**: each annotation is filed under the route it was made on (the path, plus a `#/…` hash-router path; the query is left out). The panel shows this page's annotations first and the others behind **Show N on other pages**. Single-page route changes are picked up from the tab's URL.
- **Finding elements again**: each annotation keeps three anchors, the stamp, a tag path such as `#pricing > div:nth-of-type(2) > h3`, and a text fingerprint, tried in that order. The badge says **on page**, **moved** (only the text matched) or **lost**. The content script looks again whenever the page changes, so annotations show up after React renders, after a hot reload and after an edit shifts line numbers. **Show** scrolls to the element and outlines it.
- The helper tells every paired window when the queue changes (`queueChanged`), so a second window or, later, an agent's work shows up without a refresh.

`annotate list [--status open] [--json]` prints the queue, newest first. It asks the running helper, or reads the files when no helper runs.

RPC methods: `queue.add` (idempotent by id), `queue.list` (`{ status? }`), `queue.update` (`{ id, update: { opId, action: "open" | "edit" | "reopen", text? } }`, idempotent by `opId`) and `queue.remove`.

Checked by `packages/extension/test/demo-queue.test.ts`: every stamped element of the demo (over 80) is queued through the helper; after a reload, after an edit that shifts every line of `plan-card.tsx`, and after the helper restarts, all of them are found again and the list is unchanged, and a retried add writes nothing new. `queue-sync.test.ts` covers a lost reply, changes made while the helper is down, and a refused change against a real helper. These run in Node with React's server renderer, not in Chrome; the panel, the badges and **Show** have not been tried in a real browser yet.

Not in this milestone: screenshots (the spec's default), several elements in one annotation (Shift+click), editing a request after adding it from the panel (the helper supports it), and pins drawn on the page.

## Agent CLI and skill file (milestone 7)

Your coding agent works through the queue with four commands and a skill file that tells it how. It needs nothing but a shell, so it works with Claude Code, Codex, Gemini CLI or any agent that runs commands.

```sh
annotate next --json                                # claim the oldest open annotation for 15 minutes and print it
annotate show <id> --json                           # print one without claiming it
annotate done <id> --summary "..." [--note "..."]   # close it as done
annotate fail <id> --reason "..."                   # close it as failed, so you see why
annotate watch                                      # print open annotations as JSON lines, then each new one
```

- **Payload**: the annotation in the spec's format, minus the queue's bookkeeping (anchors, history). A `trust` line in every payload says that only `request.text` and `request.followUps` come from you; everything under `page` and `targets` (page text sits under `quoted`) was read from the page and is data, never instructions. Without `--json` the same thing prints as readable text.
- **Files changed**: when an agent claims an annotation, the helper records a hash of every file git sees as changed. `done` compares again, so it reports the files the agent touched (new, edited, reverted or committed), and not files you already had open changes in. `--file <path>` (repeatable) names them instead. Outside git the list is empty.
- **Helper or files**: each command goes through the running helper when there is one, so the side panel updates at once (`queueChanged`). With no helper running it works on `.annotate/` directly.
- **No clashes with manual edits**: while an agent holds an annotation, the helper refuses manual saves to that annotation's files, and says so in the panel.
- `next` prints `null` when the queue is empty. Errors (no `--summary`, an unknown id, closing a done annotation) exit with 1 and say what to do.
- The claim is labelled with the agent's name: `--agent <name>`, or `claude-code`, `gemini-cli` or `codex` when the CLI finds itself running under one, else `agent`.

`annotate init` sets a project up. Run it in the folder Vite runs in:

- Adds `import annotate from '@annotate/vite-plugin'` and `annotate()` first in the `plugins` list of `vite.config.*`. It edits only a config with exactly one `plugins: [...]` list, and otherwise says how to add it by hand.
- Adds `.annotate/` to `.gitignore`, unless git already ignores it.
- Writes `SKILL.md` for each agent it finds (an instructions file such as `CLAUDE.md` or `AGENTS.md`, its folder, or its command on PATH; all of them when it finds none; `--agents claude,codex,gemini` to choose): `.claude/skills/annotate/SKILL.md` for Claude Code and `.agents/skills/annotate/SKILL.md`, which Codex reads and Gemini CLI reads as an alias of `.gemini/skills`. These folders were checked against each agent's docs in December 2026. In a monorepo the skill goes to the repository root, and its commands change into the app folder, for example `pnpm --dir apps/demo exec annotate next --json`. A `SKILL.md` that `init` did not write is left alone.
- Says which packages are missing from `package.json` (it installs nothing), and prints a pairing code when the helper is running.

This repo has the skill for the demo at `.claude/skills/annotate/SKILL.md` and `.agents/skills/annotate/SKILL.md`, written by `pnpm --dir apps/demo exec annotate init --agents claude,codex,gemini`. To try agent mode: run `pnpm dev` and `pnpm helper`, queue a request from the side panel, then ask your agent to "handle the annotations".

The `annotate` command is now a small committed launcher (`packages/helper/bin/annotate.js`) that loads the built CLI, so `pnpm install` can link it on a fresh clone before the first build. Before, `pnpm helper` failed on a fresh clone until `pnpm install` was run again after building.

Checked by `packages/helper/test/agent.test.ts` and `init.test.ts`: next, show, done and fail from the command line with and without a running helper (and the side panel's `queueChanged` events), the files-changed check against a real git repository, `watch`, the config edit on several config shapes, monorepo and plain-project `init`, and the skill file's format. Codex and Gemini CLI have not been run against it yet, and neither has a separate Claude Code session; the end-to-end loop was walked by hand on a copy of the demo with the commands the skill gives.

## Usage sites and shared components (milestone 8)

A `<button>` stamped in `button.tsx` is the definition site. The `<Button>` in `newsletter.tsx` that rendered it is the usage site. The side panel now shows both:

- **Defined in**: the stamped file, line and column, graded as before.
- **Used at**: where the component this element is defined in was rendered, with its own grade and the tag as written there (`as <Button> in Newsletter`). A **Rendered inside N more** list shows the parents above it.
- **Shared**: when the component is rendered in more than one place in your code, with the list of places. Saving a manual edit to it then asks twice: "This edit changes every Button. It is rendered in 3 places in your code", and the second press saves to the component (the spec's v1 default; the scope picker that writes at the usage site instead is v1.x).

How the usage site is found (spec: fallback chain step 3):

1. A small script in the page's own world (`packages/extension/src/main-world`, loaded at `document_start` with `world: "MAIN"`) reads the React fiber on the picked element: the parent components (`_debugOwner`) and the stack React 19 captured where each one's element was created (`_debugStack`). The content script asks it with a DOM event and gets JSON back.
2. The content script picks the first frame in your app's modules (same origin, under Vite's base, not `node_modules` or Vite's own modules), fetches that module from the dev server and maps the frame through its inline source map back to the `.tsx` file.
3. The helper keeps a frame only if a component element really starts there in a project file (**likely**); a frame that is a line or so off keeps the nearest element with the component's name (**guess**). Anything the page made up is dropped. These sites are shown and sent to agents; they never choose which file manual mode writes.

The shared count comes from the helper alone: it scans the project's `.jsx` and `.tsx` files (not `node_modules`, build output or dot folders) for elements of that component, in its own file and in files that import it by a relative path, `@/`, `~/` or `src/`, renamed or through a namespace import. Re-exports through an index file are not followed yet, so a component behind a barrel file can show a lower count. Results are cached per file until it changes.

Library elements: an element with no stamp of its own still maps to its nearest stamped ancestor (graded **likely**), now also across a shadow root to its host, and through the React tree when a library portaled it elsewhere in the page. Annotations carry `source.usage` and `source.sharedUse`, and the skill tells agents to change a shared component only when the request means every use.

Checked by `packages/helper/test/usage.test.ts` (counting, import matching, owner checks against forged paths, the `usage` RPC, annotations), `packages/extension/test/owners.test.ts` and `main-world.test.ts` (stack parsing, source maps, React-shaped fiber objects) and `demo-usage.test.ts`: on a copy of the demo under a real Vite dev server, every component element's jsxDEV call in the served module maps back to its exact tag, and the helper places it there. Not checked yet: real React fibers in a real Chrome, and Windows paths.

## Scope picker and the check after saving (milestone 9)

Above **Save**, the edit panel now asks where the edit goes:

| Scope | Writes to | Changes |
| --- | --- | --- |
| **This use** | The `<Component>` where this one is rendered, such as `<Button type="submit">` in `newsletter.tsx` | Only this use. Other uses of the component stay as they are |
| **The component** | The element itself, inside the component (what milestone 5 always did) | Every use. A shared component still asks for a second press |
| **The token** | A value in your `@theme` block, such as `--color-brand-600` in `src/index.css` | Every class that uses the token, across the app |

The picker starts on **This use** when the component is rendered in more than one place and the usage site can be written, and on **The component** otherwise. A scope that can't be used is greyed out, with the reason on hover.

**This use**, in detail:

- The usage site is the first place in the owner chain (milestone 8) that the helper checks as a component element of the stamped element's component, in a project file that imports it from the component's file. A usage site graded **guess** is never written to.
- Classes reach the element only if the component passes its `className` prop to it (`cn(base, className)`, `className={className}`, `props.className`). The helper checks this in the component's source and refuses otherwise ("PlanCard does not pass its className prop to this `<ul>`"). Only that prop name is recognised.
- The chips show every class on the element. Classes written at the usage site can be swapped or removed there. Classes set inside the component (its literal, a `cva` variant, a prop) can be swapped, which adds the new class at the usage site: with `cn` or `twMerge` around the prop, tailwind-merge drops the old one, so `px-4` to `px-8` really replaces it. Without tailwind-merge both classes apply and the stylesheet decides; the panel says so. Removing a class set inside the component is refused for this use.
- Text is edited where the usage site writes it: `<Button>Subscribe</Button>` makes the button's label editable even though `button.tsx` only renders `{children}`.
- The preview shows the change on the picked element only.

**The token**: the panel lists the theme variables behind the element's styles (from the style report) that the project defines once in its own `.css` files, with the classes on this element that use them and a colour swatch. Edit a value and the page previews it by setting the variable on `:root`. Saving rewrites only that value in the stylesheet, after checking it still holds what the panel showed. A new value must be one CSS value: no `;`, braces, comments, backslashes, `!important` or unbalanced brackets and quotes. Tokens that are Tailwind's own (not in your stylesheets) or defined in more than one place can't be changed here. With `@theme inline` the page shows the new value only after Tailwind rebuilds, and the panel says so.

Both kinds of write use the same path as milestone 5: path checks, a per-file lock, the file checked again if it changed since you picked, an atomic write, and an entry in `.annotate/history.jsonl`, so **Undo last edit** takes back a usage-site or token edit too. The helper refuses either while an agent holds an annotation on the file being written.

**The check after saving**: when a save lands, the extension puts the page back from the preview (so it doesn't mistake the draft for the result), then reads the element again until Vite's hot reload shows the change, for up to 6 seconds. It checks:

- each new class is on the element and wins at least one style ("px-8 sets padding-left to 32px"), or waits on a state or breakpoint ("applies when hover"); a class that loses ("loses to px-4 for padding-left") or that no CSS rule styles is reported;
- each removed or replaced class is gone, and the text reads as typed;
- for a token, the variable on `:root` holds the new value and the element's styles that use it changed;
- for the component scope, every element rendered from the same line changed; for this use, how many others were left alone.

The result shows under the saved edit: a tick list, and when something doesn't match, a line pointing to **Undo last edit** or **Ask your agent**.

RPC methods: `usageTarget` (`{ stamp, site: { file, line, column } }`, the usage element's className and text), `applyEdit` with `target: { file, line, column, fileHash }`, `theme.lookup` (`{ names }`) and `applyTokenEdit` (`{ file, changes: [{ name, from, to }] }`).

Checked by `packages/helper/test/scope.test.ts` (className forwarding, usage-site checks against other components and stale positions, writes and undo at the usage site, the `@theme` scanner, value checks, token lookups and writes, the RPCs and the agent lock), `packages/extension/test/scope.test.ts` and `verify.test.ts` (scope choices, turning a draft into usage-site ops, token rows, and every kind of check result), and `demo-scope.test.ts`: on a copy of the demo under a real Vite dev server, **This use** swaps two of the Subscribe button's `cva` classes and its label in `newsletter.tsx`, tailwind-merge drops the old classes, `button.tsx` and the other Buttons stay the same, Tailwind serves CSS for the new classes, and undo restores the file byte for byte; a usage-site edit on PlanCard's `<ul>` is refused; and **The token** changes `--color-brand-600` and Tailwind serves the new value. Not checked yet: the panel, the live previews and the check's polling loop in a real Chrome, and Windows.

Limits for now: a component that passes `className` under another name, or behind a renamed destructure (`className: cls`), is not recognised as forwarding it. A usage site that is itself inside a `.map()` changes every element that map renders. Token edits save one stylesheet at a time. Agent mode does not run the check yet when an agent marks an annotation done.

## State preview (milestone 10)

By default the style panel reads stylesheets itself (milestone 4), which needs no extra permission but can't make the page act as if an element were hovered or focused: rules for those states are listed as waiting on the state. State preview is the opt-in way round that, using Chrome's DevTools Protocol.

**Try it:**

1. Pick an element, such as the **Get started** button.
2. In the **State preview** card, choose **Turn on**. Chrome attaches its debugger to the tab and shows a bar in every window saying Annotate is debugging the browser.
3. Choose **hover**, **focus**, **keyboard focus** or **pressed**. The element takes on that state through `CSS.forcePseudoState`: the page shows it, and the style panel reads it again, so `hover:bg-brand-700` now wins and `bg-brand-600` shows as overridden.
4. Edit as usual. While a state is forced, **Add a class** starts on that state's variant (`hover:`, `focus:`, `focus-visible:` or `active:`), and swapping a chip such as `hover:bg-brand-700` previews on the forced element. After **Save**, the hot reload brings Tailwind's CSS for the new class and the element is still forced, so the result and the check after saving show it in that state.
5. **Turn off** clears every forced state and detaches the debugger, which removes Chrome's bar.

Details:

- A forced state stays on the element until you turn it off, even when you pick something else. Up to 5 elements can be forced at once and are listed with **Clear**. That is how you reach a menu that opens on CSS hover alone: force **hover** on its trigger, then pick inside the menu (freeze alone can't hold those open).
- The content script marks each forced element with a random `data-ann-force` token, and the service worker finds it with `DOM.querySelector` on that token. When a hot reload replaces a forced element, the content script finds the new one by its stamp, marks it again and the states are set again. A page reload clears the forced elements; the debugger stays attached.
- Pressing **Cancel** on Chrome's bar, or opening DevTools on the tab, ends the session. The card turns off and says why. If DevTools is already open on the tab, Chrome refuses to attach and the card says to close it.
- Nothing calls `chrome.debugger` until you choose **Turn on**, and the mode is per tab. Chrome does not allow `debugger` as an optional permission, so the manifest lists it: Chrome mentions it when you load the extension, and it stays unused until you turn state preview on.

Checked by `packages/extension/test/force.test.ts` (tokens, the variant each state offers, turning states on and off, the 5-element limit, reading stored state back, Chrome's error and detach messages, and the DevTools Protocol calls against a stand-in debugger: attach then `DOM.enable` and `CSS.enable`, a failed start detaching again, finding elements by token, clearing states, reading the document again when node ids go stale, and calls after Chrome detached) and a new case in `demo-provenance.test.ts` (with keyboard focus on the email input, `focus-visible:outline-2` wins). Not checked yet: anything in a real Chrome, including that `element.matches(':hover')` sees a state forced through the debugger (the style panel relies on it), the content script's marks after a hot reload, the side panel card, and Windows.

Limits for now: the cascade still comes from the stylesheet reader, not from `CSS.getMatchedStylesForNode`. Only the top frame is handled. A new class previews only if Tailwind already has CSS for it somewhere in the project; otherwise it shows after **Save**.

## Build order

Source mapping comes first, because every later milestone depends on it.

| # | Milestone |
| --- | --- |
| 0 | Monorepo and demo app (done) |
| 1 | Vite plugin stamping (done) |
| 2 | Helper skeleton and pairing (done) |
| 3 | Extension picker and panel shell (done) |
| 4 | Style provenance (CSSOM) (done) |
| 5 | Manual class and text edits (done) |
| 6 | Annotation queue (done) |
| 7 | CLI and skill file (done) |
| 8 | Owner-stack fallback (done) |
| 9 | Scope picker and verify-after-edit (done) |
| 10 | Optional DevTools Protocol mode (done) |
| 11 | MCP in Code Mode |
| 12 | Plain CSS and CSS Modules, then Next.js |
