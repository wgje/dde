# ADR 0002: Persistent development demos and isolated direct preview links

Status: accepted
Date: 2026-11-27

## Context

Developers need to see representative project UI without manually manufacturing data. They also need a direct link to the exact changed component or interaction state. A single mutable demo dataset cannot serve both purposes safely: user edits should survive refreshes, while a change-specific preview must start from known example data. Demo examples must not contaminate real-user state or trigger cloud writes.

## Decision

1. Keep the ordinary development Demo workspace persistent and isolated from the real workspace. User edits survive refresh; its explicit reset restores the latest default examples.
2. Add development-only direct preview links that identify a real component and a named state. Each visit initializes fresh in-memory fixtures, allows the component to be exercised, and discards those edits on refresh.
3. Keep preview state separate from the persistent Demo workspace, real-user stores, backups, and cloud synchronization/writes. Production builds must not expose the preview route or fixture registry.
4. When a code change affects visible UI or interaction results, reuse or add a preview example and provide one direct local URL per changed UI location. Interaction changes also include before/result URLs and brief reproduction steps. Browser-opening is not a delivery gate.
5. Preserve the existing product layout for the ordinary Demo workspace. Put development-only previews for modal/full-screen features in an in-page preview area rather than automatically opening overlapping dialogs.
6. Preserve mobile Text-first startup and on-demand Flow loading.

## Considered Options

- **One shared mutable demo for all links**: simple, but a developer's saved edits could hide the intended change or be overwritten by a preview visit.
- **Separate screenshot or replica gallery**: easy to arrange, but changes in real component behavior could diverge from the example.
- **Persistent Demo plus temporary real-component previews**: retains realistic day-to-day editing and repeatable change inspection without sharing their data.
## Consequences

- Preview examples require a small registry that maps stable URL keys to real components, states, and fake fixtures; changing a component's visible behavior requires updating or adding a representative entry.
- Each preview must stay local and ephemeral. Tests should cover production route exclusion, fixture isolation, direct-link resolution, reset-on-refresh behavior, and before/result interaction examples.
- This adds development-only preview surface and fixture maintenance, but leaves real-user persistence and the normal product shell separate.

## Safety amendment - 2026-12-05

Explicit reset creates a new UUID localhost origin and retains the old workspace intact, including pending queues and exports. The ordinary Demo opens a compact registry-backed catalog instead of mounting all previews in the working workspace. Direct examples always use component-local memory, including dismissal preferences. Registered main conflict, queue recovery and mobile layout scenarios remain covered.
