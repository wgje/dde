-- Restore the attachment-scan prerequisite objects required by the current
-- virus-scan and cleanup contracts.
--
-- Scope boundary: this migration intentionally does not add user_id,
-- rescan_token/rescan_started_at/next_rescan_at, owner backfills, or rescan
-- claim RPCs. Those belong to later migrations and must not be folded into this
-- corrective source version.
--
-- Every statement is idempotent. Existing invalid data or incompatible object
-- definitions fail closed instead of being silently rewritten.

CREATE TABLE IF NOT EXISTS public.attachment_scans (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  file_id UUID NOT NULL,
  file_hash VARCHAR(64),
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  threat_name VARCHAR(255),
  threat_description TEXT,
  scanner VARCHAR(50) NOT NULL DEFAULT 'clamav',
  engine_version VARCHAR(50),
  signature_version VARCHAR(50),
  scanned_at TIMESTAMPTZ DEFAULT NOW(),
  error_message TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT valid_status CHECK (
    status IN ('pending', 'scanning', 'clean', 'threat_detected', 'failed', 'quarantined', 'skipped')
  )
);

ALTER TABLE public.attachment_scans
  ADD COLUMN IF NOT EXISTS id UUID,
  ADD COLUMN IF NOT EXISTS file_id UUID,
  ADD COLUMN IF NOT EXISTS file_hash VARCHAR(64),
  ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS threat_name VARCHAR(255),
  ADD COLUMN IF NOT EXISTS threat_description TEXT,
  ADD COLUMN IF NOT EXISTS scanner VARCHAR(50) DEFAULT 'clamav',
  ADD COLUMN IF NOT EXISTS engine_version VARCHAR(50),
  ADD COLUMN IF NOT EXISTS signature_version VARCHAR(50),
  ADD COLUMN IF NOT EXISTS scanned_at TIMESTAMPTZ DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS error_message TEXT,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

ALTER TABLE public.attachment_scans
  ALTER COLUMN id SET DEFAULT gen_random_uuid(),
  ALTER COLUMN file_id SET NOT NULL,
  ALTER COLUMN status SET DEFAULT 'pending',
  ALTER COLUMN status SET NOT NULL,
  ALTER COLUMN scanner SET DEFAULT 'clamav',
  ALTER COLUMN scanner SET NOT NULL,
  ALTER COLUMN scanned_at SET DEFAULT NOW(),
  ALTER COLUMN created_at SET DEFAULT NOW(),
  ALTER COLUMN updated_at SET DEFAULT NOW();

DO $attachment_scans_primary_key$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.attachment_scans'::regclass
      AND contype = 'p'
  ) THEN
    ALTER TABLE public.attachment_scans
      ADD CONSTRAINT attachment_scans_pkey PRIMARY KEY (id);
  END IF;
END
$attachment_scans_primary_key$;

ALTER TABLE public.attachment_scans
  DROP CONSTRAINT IF EXISTS valid_status;
ALTER TABLE public.attachment_scans
  ADD CONSTRAINT valid_status CHECK (
    status IN ('pending', 'scanning', 'clean', 'threat_detected', 'failed', 'quarantined', 'skipped')
  ) NOT VALID;
ALTER TABLE public.attachment_scans
  VALIDATE CONSTRAINT valid_status;

CREATE INDEX IF NOT EXISTS idx_attachment_scans_file_id
  ON public.attachment_scans(file_id);
CREATE INDEX IF NOT EXISTS idx_attachment_scans_status
  ON public.attachment_scans(status);
CREATE INDEX IF NOT EXISTS idx_attachment_scans_scanned_at
  ON public.attachment_scans(scanned_at);
CREATE INDEX IF NOT EXISTS idx_attachment_scans_file_hash
  ON public.attachment_scans(file_hash);

ALTER TABLE public.attachment_scans ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS attachment_scans_service_only ON public.attachment_scans;
CREATE POLICY attachment_scans_service_only ON public.attachment_scans
  FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE TABLE IF NOT EXISTS public.quarantined_files (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  original_file_id UUID NOT NULL,
  storage_path TEXT NOT NULL,
  threat_name VARCHAR(255) NOT NULL,
  threat_description TEXT,
  quarantined_at TIMESTAMPTZ DEFAULT NOW(),
  quarantined_by UUID REFERENCES auth.users(id),
  expires_at TIMESTAMPTZ,
  restored BOOLEAN DEFAULT FALSE,
  restored_at TIMESTAMPTZ,
  notes TEXT
);

ALTER TABLE public.quarantined_files
  ADD COLUMN IF NOT EXISTS id UUID,
  ADD COLUMN IF NOT EXISTS original_file_id UUID,
  ADD COLUMN IF NOT EXISTS storage_path TEXT,
  ADD COLUMN IF NOT EXISTS threat_name VARCHAR(255),
  ADD COLUMN IF NOT EXISTS threat_description TEXT,
  ADD COLUMN IF NOT EXISTS quarantined_at TIMESTAMPTZ DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS quarantined_by UUID,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS restored BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS restored_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS notes TEXT;

ALTER TABLE public.quarantined_files
  ALTER COLUMN id SET DEFAULT gen_random_uuid(),
  ALTER COLUMN original_file_id SET NOT NULL,
  ALTER COLUMN storage_path SET NOT NULL,
  ALTER COLUMN threat_name SET NOT NULL,
  ALTER COLUMN quarantined_at SET DEFAULT NOW(),
  ALTER COLUMN restored SET DEFAULT FALSE;

DO $quarantined_files_constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.quarantined_files'::regclass
      AND contype = 'p'
  ) THEN
    ALTER TABLE public.quarantined_files
      ADD CONSTRAINT quarantined_files_pkey PRIMARY KEY (id);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.quarantined_files'::regclass
      AND conname = 'quarantined_files_quarantined_by_fkey'
  ) THEN
    ALTER TABLE public.quarantined_files
      ADD CONSTRAINT quarantined_files_quarantined_by_fkey
      FOREIGN KEY (quarantined_by) REFERENCES auth.users(id);
  END IF;
END
$quarantined_files_constraints$;

CREATE INDEX IF NOT EXISTS idx_quarantined_files_expires_at
  ON public.quarantined_files(expires_at);

ALTER TABLE public.quarantined_files ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS quarantined_files_service_only ON public.quarantined_files;
CREATE POLICY quarantined_files_service_only ON public.quarantined_files
  FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.cleanup_expired_scan_records()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_batch_size CONSTANT INTEGER := 5000;
  v_deleted_count INTEGER := 0;
  v_tmp_count INTEGER := 0;
BEGIN
  WITH routine_candidates AS MATERIALIZED (
    SELECT scans.id
    FROM public.attachment_scans AS scans
    WHERE scans.scanned_at < NOW() - INTERVAL '30 days'
      AND scans.status NOT IN ('threat_detected', 'quarantined')
    ORDER BY scans.scanned_at ASC, scans.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF scans SKIP LOCKED
  ),
  deleted AS (
    DELETE FROM public.attachment_scans AS scans
    USING routine_candidates
    WHERE scans.id = routine_candidates.id
    RETURNING 1
  )
  SELECT COUNT(*)::INTEGER INTO v_deleted_count FROM deleted;

  WITH threat_candidates AS MATERIALIZED (
    SELECT scans.id
    FROM public.attachment_scans AS scans
    WHERE scans.scanned_at < NOW() - INTERVAL '90 days'
    ORDER BY scans.scanned_at ASC, scans.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF scans SKIP LOCKED
  ),
  deleted AS (
    DELETE FROM public.attachment_scans AS scans
    USING threat_candidates
    WHERE scans.id = threat_candidates.id
    RETURNING 1
  )
  SELECT COUNT(*)::INTEGER INTO v_tmp_count FROM deleted;
  v_deleted_count := v_deleted_count + v_tmp_count;

  WITH quarantine_candidates AS MATERIALIZED (
    SELECT files.id
    FROM public.quarantined_files AS files
    WHERE files.expires_at < NOW()
      AND files.restored = FALSE
    ORDER BY files.expires_at ASC, files.id ASC
    LIMIT v_batch_size
    FOR UPDATE OF files SKIP LOCKED
  ),
  deleted AS (
    DELETE FROM public.quarantined_files AS files
    USING quarantine_candidates
    WHERE files.id = quarantine_candidates.id
    RETURNING 1
  )
  SELECT COUNT(*)::INTEGER INTO v_tmp_count FROM deleted;
  v_deleted_count := v_deleted_count + v_tmp_count;

  INSERT INTO public.cleanup_logs (type, details)
  VALUES ('scan_records', jsonb_build_object(
    'deleted_count', v_deleted_count,
    'cleaned_at', NOW()
  ));

  RETURN v_deleted_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.update_attachment_scans_timestamp()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public'
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_update_attachment_scans_timestamp ON public.attachment_scans;
CREATE TRIGGER trg_update_attachment_scans_timestamp
  BEFORE UPDATE ON public.attachment_scans
  FOR EACH ROW EXECUTE FUNCTION public.update_attachment_scans_timestamp();

REVOKE ALL ON TABLE public.attachment_scans FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.quarantined_files FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.attachment_scans TO service_role;
GRANT ALL ON public.quarantined_files TO service_role;

REVOKE ALL ON FUNCTION public.cleanup_expired_scan_records() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_scan_records() TO service_role;
REVOKE ALL ON FUNCTION public.update_attachment_scans_timestamp() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.update_attachment_scans_timestamp() TO service_role;

NOTIFY pgrst, 'reload schema';
