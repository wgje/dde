BEGIN;
SET LOCAL lock_timeout = '2s';
CREATE INDEX IF NOT EXISTS idx_widget_devices_user_platform_active
  ON public.widget_devices (user_id, platform, updated_at DESC) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_widget_instances_user_platform
  ON public.widget_instances (user_id, platform, updated_at DESC);
COMMIT;
