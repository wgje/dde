-- psql entry point: abort before the immutable bootstrap when prerequisites are absent.
\set ON_ERROR_STOP on
\ir init-supabase-preflight.sql
\ir init-supabase.sql
\ir ../supabase/migrations/20261205032000_routine_completion_event_identity_guard.sql
