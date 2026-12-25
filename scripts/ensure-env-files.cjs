const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
const {
  resolveSupabaseBrowserCredentials,
} = require('./lib/supabase-browser-key-safety.cjs');
const {
  resolveCloudflareOriginGateEnv,
} = require('./lib/cloudflare-origin-gate-env.cjs');

function escapeString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function parseBooleanEnv(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function parseNumberEnv(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function buildEnvironmentContent(options) {
  const {
    production,
    supabaseUrl,
    supabaseAnonKey,
    sentryDsn,
    gojsLicenseKey,
    devAutoLogin,
    sentryEnvironment,
    canonicalOrigin,
    originGateMode,
    readOnlyPreview,
    deploymentTarget,
    supabaseProjectAlias,
    sentryRelease,
    syncRpcEnabled,
    syncLeaseEnabled,
    syncProtocolVersion,
    deploymentEpoch,
  } = options;

  const devAutoLoginConfig = devAutoLogin
    ? `{ email: '${escapeString(devAutoLogin.email)}', password: '${escapeString(devAutoLogin.password)}' }`
    : 'null';

  return `// Auto-generated fallback for test/build bootstrap. Safe to regenerate.\n\nexport const environment = {\n  production: ${production ? 'true' : 'false'},\n  supabaseUrl: '${escapeString(supabaseUrl)}',\n  supabaseAnonKey: '${escapeString(supabaseAnonKey)}',\n  SENTRY_DSN: '${escapeString(sentryDsn)}',\n  gojsLicenseKey: '${escapeString(gojsLicenseKey)}',\n  sentryEnvironment: '${escapeString(sentryEnvironment)}',\n  canonicalOrigin: '${escapeString(canonicalOrigin)}',\n  originGateMode: '${escapeString(originGateMode)}' as 'off' | 'redirect' | 'read-only' | 'export-only',\n  readOnlyPreview: ${readOnlyPreview ? 'true' : 'false'},\n  deploymentTarget: '${escapeString(deploymentTarget)}',\n  supabaseProjectAlias: '${escapeString(supabaseProjectAlias)}',\n  sentryRelease: '${escapeString(sentryRelease)}',\n  syncRpcEnabled: ${syncRpcEnabled ? 'true' : 'false'},\n  syncLeaseEnabled: ${syncLeaseEnabled ? 'true' : 'false'},\n  syncProtocolVersion: ${syncProtocolVersion},\n  deploymentEpoch: ${deploymentEpoch},\n  devAutoLogin: ${production ? 'null' : `${devAutoLoginConfig} as { email: string; password: string } | null`}\n};\n`;
}

function writeIfMissing(filePath, content, logs) {
  if (fs.existsSync(filePath)) {
    logs.push(`[ensure-env-files] preserved ${path.relative(process.cwd(), filePath)}`);
    return false;
  }

  fs.writeFileSync(filePath, content);
  logs.push(`[ensure-env-files] created ${path.relative(process.cwd(), filePath)}`);
  return true;
}

function ensureEnvFiles() {
  const envDir = path.resolve(__dirname, '../src/environments');
  const devPath = path.join(envDir, 'environment.development.ts');
  const prodPath = path.join(envDir, 'environment.ts');
  const envLocalPath = path.resolve(__dirname, '../.env.local');
  const processSupabaseUrl = process.env.NG_APP_SUPABASE_URL;
  const processSupabaseAnonKey = process.env.NG_APP_SUPABASE_ANON_KEY;
  const localEnvSource = fs.existsSync(envLocalPath) ? fs.readFileSync(envLocalPath) : null;
  if (localEnvSource) resolveSupabaseBrowserCredentials({ localEnvSource });
  const localEnv = localEnvSource ? dotenv.parse(localEnvSource) : {};
  const supabaseReceipt = resolveSupabaseBrowserCredentials({
    processUrl: processSupabaseUrl,
    processKey: processSupabaseAnonKey,
    localUrl: localEnv.NG_APP_SUPABASE_URL,
    localKey: localEnv.NG_APP_SUPABASE_ANON_KEY,
  });
  const supabaseUrl = (supabaseReceipt.urlSource === 'process'
    ? processSupabaseUrl
    : supabaseReceipt.urlSource === 'local' ? localEnv.NG_APP_SUPABASE_URL : undefined)
    || 'YOUR_SUPABASE_URL';
  const supabaseAnonKey = (supabaseReceipt.keySource === 'process'
    ? processSupabaseAnonKey
    : supabaseReceipt.keySource === 'local' ? localEnv.NG_APP_SUPABASE_ANON_KEY : undefined)
    || 'YOUR_SUPABASE_ANON_KEY';

  const sentryDsn = process.env.NG_APP_SENTRY_DSN || process.env.SENTRY_DSN || localEnv.NG_APP_SENTRY_DSN || localEnv.SENTRY_DSN || '';
  const devSentryDsn = process.env.NG_APP_DEV_SENTRY_DSN || process.env.DEV_SENTRY_DSN || localEnv.NG_APP_DEV_SENTRY_DSN || localEnv.DEV_SENTRY_DSN || '';
  const gojsLicenseKey = process.env.NG_APP_GOJS_LICENSE_KEY || localEnv.NG_APP_GOJS_LICENSE_KEY || '';
  const devAutoLoginEmail = process.env.NG_APP_DEV_AUTO_LOGIN_EMAIL || localEnv.NG_APP_DEV_AUTO_LOGIN_EMAIL;
  const devAutoLoginPassword = process.env.NG_APP_DEV_AUTO_LOGIN_PASSWORD || localEnv.NG_APP_DEV_AUTO_LOGIN_PASSWORD;
  const devAutoLogin = devAutoLoginEmail && devAutoLoginPassword
    ? { email: devAutoLoginEmail, password: devAutoLoginPassword }
    : null;
  // Cloudflare 迁移注入（§16.7）— preview 默认 fail-closed；local/production 保留既有回退语义。
  const sentryEnvironment = process.env.NG_APP_SENTRY_ENVIRONMENT || localEnv.NG_APP_SENTRY_ENVIRONMENT || '';
  const canonicalOrigin = process.env.NG_APP_CANONICAL_ORIGIN || localEnv.NG_APP_CANONICAL_ORIGIN || '';
  const deploymentTarget = process.env.NG_APP_DEPLOYMENT_TARGET || localEnv.NG_APP_DEPLOYMENT_TARGET || 'local';
  const {
    originGateMode,
    readOnlyPreview,
  } = resolveCloudflareOriginGateEnv({
    deploymentTarget,
    originGateMode: process.env.NG_APP_ORIGIN_GATE_MODE || localEnv.NG_APP_ORIGIN_GATE_MODE,
    readOnlyPreview: process.env.NG_APP_READ_ONLY_PREVIEW || localEnv.NG_APP_READ_ONLY_PREVIEW,
    normalizeNonPreviewMode: false,
    nonPreviewReadOnlyParser: 'raw',
  });
  const supabaseProjectAlias = process.env.NG_APP_SUPABASE_PROJECT_ALIAS || localEnv.NG_APP_SUPABASE_PROJECT_ALIAS || 'local';
  const sentryRelease = process.env.NG_APP_SENTRY_RELEASE || localEnv.NG_APP_SENTRY_RELEASE || '';
  const syncRpcEnabled = parseBooleanEnv(process.env.NG_APP_SYNC_RPC_ENABLED || localEnv.NG_APP_SYNC_RPC_ENABLED, false);
  const syncLeaseEnabled = parseBooleanEnv(process.env.NG_APP_SYNC_LEASE_ENABLED || localEnv.NG_APP_SYNC_LEASE_ENABLED, true);
  const syncProtocolVersion = parseNumberEnv(process.env.NG_APP_SYNC_PROTOCOL_VERSION || localEnv.NG_APP_SYNC_PROTOCOL_VERSION, 1);
  const deploymentEpoch = parseNumberEnv(process.env.NG_APP_DEPLOYMENT_EPOCH || localEnv.NG_APP_DEPLOYMENT_EPOCH, 0);
  const logs = [];

  if (!fs.existsSync(envDir)) {
    fs.mkdirSync(envDir, { recursive: true });
  }

  writeIfMissing(
    devPath,
    buildEnvironmentContent({
      production: false,
      supabaseUrl,
      supabaseAnonKey,
      sentryDsn: devSentryDsn,
      gojsLicenseKey,
      devAutoLogin,
      sentryEnvironment: 'development',
      canonicalOrigin,
      originGateMode,
      readOnlyPreview,
      deploymentTarget: 'local',
      supabaseProjectAlias,
      sentryRelease,
      syncRpcEnabled,
      syncLeaseEnabled,
      syncProtocolVersion,
      deploymentEpoch,
    }),
    logs,
  );

  writeIfMissing(
    prodPath,
    buildEnvironmentContent({
      production: true,
      supabaseUrl,
      supabaseAnonKey,
      sentryDsn,
      gojsLicenseKey,
      devAutoLogin: null,
      sentryEnvironment: sentryEnvironment || 'production',
      canonicalOrigin,
      originGateMode,
      readOnlyPreview,
      deploymentTarget,
      supabaseProjectAlias,
      sentryRelease,
      syncRpcEnabled,
      syncLeaseEnabled,
      syncProtocolVersion,
      deploymentEpoch,
    }),
    logs,
  );

  for (const line of logs) {
    console.log(line);
  }
}

module.exports = { ensureEnvFiles };

if (require.main === module) {
  try {
    ensureEnvFiles();
  } catch (error) {
    console.error(`[ensure-env-files] ${error.code || error.message}`);
    process.exitCode = 1;
  }
}
