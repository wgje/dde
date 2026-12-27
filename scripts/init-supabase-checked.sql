-- psql entry point: abort before the immutable bootstrap when prerequisites are absent.
\set ON_ERROR_STOP on
\ir init-supabase-preflight.sql
\ir init-supabase.sql
\ir ../supabase/migrations/20261205032000_routine_completion_event_identity_guard.sql
\ir ../supabase/migrations/20261220131257_widget_focus_session_lifecycle_selection.sql
\ir ../supabase/migrations/20261225110000_widget_black_box_canonical_ack.sql
\ir ../supabase/migrations/20261225120000_widget_focus_open_session_index.sql

-- Replay the recorded Focus receipt upgrades in dependency order for fresh installs.
\ir ../supabase/migrations/archive/remote-ledger-widget-focus-20261225/20261217132257_widget_focus_action_receipt_atomicity.sql
\ir ../supabase/migrations/archive/remote-ledger-widget-focus-20261225/20261218063352_20261217150000_widget_focus_action_transaction_boundary.sql
\ir ../supabase/migrations/archive/remote-ledger-widget-focus-20261225/20261218063354_20261218120000_widget_focus_action_task_actionability.sql
\ir ../supabase/migrations/archive/remote-ledger-widget-focus-20261225/20261220024859_widget_focus_action_wait_expected_minutes.sql
\ir ../supabase/migrations/archive/remote-ledger-widget-focus-20261225/20261222192232_widget_action_canonical_ack.sql
\ir ../supabase/migrations/archive/remote-ledger-widget-focus-20261225/20261222234440_widget_focus_action_session_identity_fence.sql
\ir ../supabase/migrations/archive/remote-ledger-widget-focus-20261225/20261225084200_widget_focus_receipt_scope_proof.sql
