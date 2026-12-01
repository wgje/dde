// Supabase cloud backup was retired by 20260322143921_remove_cloud_backup_infrastructure.sql.
// Local backups and manual export/import remain available. This endpoint never
// reads user data, credentials, request bodies, or legacy Storage objects.
const RETIRED_ENDPOINT = 'backup-incremental';
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json',
  'X-Content-Type-Options': 'nosniff',
};

Deno.serve((request: Request): Response => {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  return new Response(JSON.stringify({
    ok: false,
    success: false,
    code: 'CLOUD_BACKUP_RETIRED',
    endpoint: RETIRED_ENDPOINT,
    message: 'Cloud backup is retired. Use a local backup or manual export/import.',
    backupCreated: false,
    restoreApplied: false,
    exported: false,
    availableAlternatives: ['local-backup', 'manual-export-import'],
  }), { status: 410, headers });
});
