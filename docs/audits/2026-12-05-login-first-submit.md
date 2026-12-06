# First-submit login modal completion — 2026-12-05

## Root cause and actual reproduction

When provider SIGNED_IN adopts owner A before signIn resolves, the coordinator's
post-response check still allows only the previous owner (often null). It returns
without completion and reports authenticated=false; the dynamic dialog remains
mounted and blocks interaction. A second submission starts with A as previous
owner and passes, explaining the two-click symptom without an animation defect.
The real AppAuthCoordinatorService regression produced 1 failed / 61 passed;
first submit returned false instead of true and no successful modal close occurred.

## Repair and safety

The commit predicate can accept the exact response identity; result acceptance
allows previous owner or successful response owner. Submission generation,
destroy, sign-out, session invalidation, local-mode and different-owner B fences
remain. Post-auth data loading and owner isolation are unchanged. No credentials,
production data, browser storage resets or cloud writes are used to reproduce.

## Verification and preview

Coordinator, post-login, shell modal, modal service, real login component and
preview regressions include the actual coordinator-to-shell first-close pipeline.
Final combined validation: 8 files / 155 tests passed; full typecheck, targeted
ESLint, preview guard (185 scenarios), Context7 coupled guard and scoped diff
check passed. This is local candidate evidence, not production acceptance. Related stale-owner,
late rejection, sign-out and duplicate-submit tests are retained.

- Before: `http://localhost:4200/#/dev-preview/controls/login-ready`
- Result: `http://localhost:4200/#/dev-preview/controls/login-complete`

Start the development server, then confirm once in the before fixture. The actual
LoginModalComponent is removed; result URL never signs in automatically. Fixtures
use fake in-memory credentials/results, not actual AuthService or cloud identity.
This visual fixture does not itself prove provider/event ordering; the real
coordinator regression proves that separate boundary. No production release or
real-account browser acceptance has been performed this turn.
