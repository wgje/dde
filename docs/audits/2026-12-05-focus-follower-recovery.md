# Focus follower recovery reachability

Production source: main 5db34eed (PR100). Ego on the existing authenticated production origin reproduced a read-only Focus follower whose active full-screen backdrop intercepted the sidebar safety-export button. The scrim toggle was disabled because the device is not leader. Keyboard activation of the normal export button succeeded; no DOM click bypass, queue removal, cloud business write or owner takeover was performed.

The small forward fix passes canMutateDock as backdropInteractive. The follower retains its scene/scrim but cannot intercept pointer hits; writer guards remain unchanged. Leader behavior defaults to interactive. Component RED->GREEN asserts both follower pass-through and leader auto pointer events; real ParkingDock fixture verifies follower write restrictions and backdrop binding. Development-only focus/follower-recovery and focus/follower-exported use the real scene with fresh memory state, no cloud or persistent data.

Private safety-package bytes are retained outside Git, not copied into this report. Aggregate-only inspection found207 archived review records across35 entities (172 older versions):205 legacy task upserts lack writeIntent and2 project upserts exhausted retries; created2026-11-27. Active ActionQueue0, RetryQueue0, deadLetters0, conflicts0 in that export. Those207 are historical preserved evidence, not207 new unresolved server conflicts. Missing intents/baselines must not be guessed or replayed as full writes. Original records remain; no archival count is cleared just to make the UI green.

PR100 production version and239HTML/JS/CSS resources were hash/size verified. This follow-up still requires exact-head CI and production browser pass-through/export verification. Original phone recovery and complete database-chain correctness remain unproven.

## Second-layer production validation

PR101 merged as8147ae21 and Pages success2fdde091. Live scrim computed pointer-events none as intended, but export remained unreachable: the sidebar itself inherited pointer-events none from shared Focus chrome. This exposed the deeper local-authority boundary and is retained as RED, not reclassified as success. Follow-up projects follower navigation chrome to idle in createWorkspaceShellChromeSurface without mutating engine/shared Focus phase. Authority changes recompute; leader chrome returns to focused. Real sidebar fixture covers visible pointer-enabled navigation while shared Focus remains focused.
