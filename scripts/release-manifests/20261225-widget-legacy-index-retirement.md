# Widget legacy index retirement

The production schema uses a unique index on (device_id, user_id, host_instance_id).
Historical cleanup 20260715018500 still requires the old two-column unique
constraint and fails its preflight against the current schema. Select the new
forward migration through the selected migration workflow.

Both legacy owner/platform indexes showed zero scans in the observed
statistics. Active device and instance indexes serve push fanout. The
owner-scoped unique index serves exact registration lookups. The active-by-device
index showed 36 scans and stays in place while callers are being attributed.

A local PostgreSQL sandbox verified 12,000 device rows and 24,000 instance rows,
apply, repeated apply, rollback, and rejection with both legacy indexes intact
when a conflicting index definition was injected. EXPLAIN selected the two
active indexes and the owner-scoped unique index after retirement. The sandbox
was stopped with its synthetic data retained.

Forward SHA-256 fa0927ee682a69dc182c51ef2b2df5763b0656f3fc9fbd09ded314203f95ee84.
Rollback SHA-256 2c293cc92177c5b2cede3bae3c0ed22b3d1d730d455b51fc726e531b07173bac.

Before release, take a fresh target-bound catalog and representative plan
snapshot. Verify the replaced definitions and read back the live indexes after
applying the selected file. Use the paired rollback if an affected lookup
regresses. The forward migration has not been applied in production.
