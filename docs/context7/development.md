---
title: Development and Verification
status: canonical
audience: ai-agent, maintainer
last_verified: 2026-12-14
source_paths:
  - package.json
  - scripts/build-recovery-evidence-entry.cjs
  - scripts/run-test-matrix.cjs
  - vitest.config.mts
  - playwright.config.ts
---

# Development and Verification

This page lists the development commands and verification expectations for NanoFlow.

## Environment

Requirements:

- Node.js `>= 22.14.0`
- npm
- optional Supabase project for auth, sync, attachments, speech, and widget features

Install:

```bash
npm install
```

Run local app:

```bash
npm start
```

`npm start` runs `npm run config`, generates the standalone read-only recovery-evidence entry, then starts Angular through `scripts/run-ng.cjs`.

## Build Commands

```bash
npm run build
npm run build:dev
npm run build:strict
```

Production build generates the standalone read-only recovery-evidence entry from `src/recovery-evidence` before Angular compilation, then performs additional launch artifact work:

- generate launch HTML
- inject modulepreload
- patch Angular service worker HTML hashes
- validate launch markers
- validate artifact closure
- generate version JSON
- generate artifact manifest

## Test Commands

Local default:

```bash
npm run test
```

Equivalent to:

```bash
npm run test:run
```

Verification lanes:

```bash
npm run test:run:verify
npm run test:run:full
npm run test:run:pure
npm run test:run:services
npm run test:run:components
```

CI deploy jobs use `npm run test:run:deploy`. That command runs the same contracts and local matrix but excludes `src/tests/scripts/*codegraph*.spec.ts`; those native/overlay suites require a prepared local CodeGraph index and remain covered by the dedicated Windows CodeGraph gates.

E2E:

```bash
npm run test:e2e
npm run test:e2e:ui
```

Performance:

```bash
npm run perf:guard
npm run test:e2e:perf
```

Quality:

```bash
npm run lint
npm run quality:guard:encoding
npm run audit:secrets
npx knip
```

Database types:

```bash
npm run db:types
```

## Test Matrix

The primary test runner is `scripts/run-test-matrix.cjs`.

It supports:

- lane sharding
- quarantine filtering
- longest-processing-time scheduling
- CI weighted strategy

Local default uses `lane_node_minimal` and `lane_browser_minimal` excluding quarantine.

## Documentation Validation

Context7 docs are validated with:

```bash
npm run docs:context7:validate
```

This validates:

- required canonical docs exist
- `context7.json` has expected metadata and include folders
- `llms.txt` points to canonical docs
- relative Markdown links resolve

Run this after changing:

- `context7.json`
- `llms.txt`
- `docs/context7/**`
- project-level architecture or hard rules
- README documentation navigation

## Change-Scope Verification Guide

| Change area | Minimum useful verification |
| --- | --- |
| Markdown docs only | `npm run docs:context7:validate` |
| Config or scripts | relevant script plus `npm run lint` if JS/TS is touched |
| Models or pure helpers | `npm run test:run:pure` or targeted Vitest |
| Services or sync | `npm run test:run:services` plus relevant targeted tests |
| Components | `npm run test:run:components` |
| Offline/sync behavior | service tests plus at least one critical Playwright flow when practical |
| GoJS Flow lifecycle | component/feature tests plus browser verification when rendering changes |
| Supabase schema or functions | Supabase local validation or deployment dry-run plus affected tests |

Do not claim work is complete without fresh verification output.

## Environment Variables

Common frontend variables:

- `NG_APP_SUPABASE_URL`
- `NG_APP_SUPABASE_ANON_KEY`
- `NG_APP_SENTRY_DSN`
- `NG_APP_GOJS_LICENSE_KEY`

Widget and transcription secrets must not be exposed to frontend builds.

## Isolated minimap development previews

Development builds expose `/#/dev-preview/flow/overview-dense`, `overview-selected`,
`overview-zoomed`, and `overview-dense-mobile`. These mount the production minimap
on a component-scoped GoJS memory fixture with 124 UUID-keyed tasks in four trees.
The route is omitted from the production route table. Selection glow is independent
of the hover mask; direct neighbor links retain their cross-tree dash encoding.
Zoom changes the SVG viewBox uniformly, relative to a canvas-derived fit baseline,
instead of enlarging individual blocks while leaving tree spacing unchanged.

Run `npm run quality:guard:demo-preview` and the `src/app/dev-preview` fixture specs
when changing this surface. The guard verifies real selector reachability in both
preview renderers; it is not a substitute for browser pixel/interaction evidence.

## Isolated Black Box icon previews

`/#/dev-preview/inbox/panel`, `mobile` and `strata` mount the production entry,
inbox, mobile drawer and history components. A component-scoped in-memory service
owns UUID fixtures, pending status and actions. It does not request a microphone,
network access, authentication or durable user storage. Both the standalone page
and Demo panel render the same fixture. Reloading creates fresh data; production
route tables omit these development previews. SVG semantics and real action outputs
are covered by `demo-black-box-preview.component.spec.ts`.

## Contextual outlined editors

Native editing fields share `.nf-outlined-field` and `.nf-outlined-input` in
`src/styles.css`. Each surface sets its own palette and density. Text uses warm
stone, Flow uses blue-gray, parking uses navy, and Black Box uses warm amber.
Desktop inline fields use 32–44px outer heights. Coarse-pointer fields retain
44px touch targets. Text and Flow short-body editors start near 80px and grow
with content up to their local scroll limits. Floating labels need at least
8px clearance inside clipping scrollports. The real-component previews include
`text-layout/editing`, `text-layout/mobile-editing`, `flow/detail-edit`,
`flow/detail-edit-mobile`, `dock/create`, `inbox/panel`, and
`sidebar/description-edit`.

The mobile Text task editor keeps the title and completion action as one visual
row. The title control uses the project display font at 18px, while the
completion action uses a 56px fixed width and 16px label so the action aligns
with the title control without expanding the compact task card. Reading mode
uses a flat title/content surface. Editing mode uses the contextual outlined
surface and the same warm palette as the task card.

In dark mode, the upper half of each floating label shows the card backdrop.
The lower half uses the field fill and covers the outline under the label.
Title and body fills follow the active dark theme. Open
`text-layout/mobile-editing-dark` to verify both labels and their focus states.

On coarse pointers, the task card and its text surfaces keep their geometry
through a press. The shared press styles exclude those surfaces from scaling
and keep local feedback on controls such as completion and the drag handle.
Use `task-tree/mobile` to check a single tap followed by a double tap.
