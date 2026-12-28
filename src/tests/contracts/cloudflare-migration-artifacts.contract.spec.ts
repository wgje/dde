import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const root = process.cwd();
const read = (relativePath: string): string =>
  fs.readFileSync(path.join(root, relativePath), 'utf-8');
const EXPECTED_WRANGLER_VERSION = '3.112.0';
const WRANGLER_VERSION_REFERENCE = '${WRANGLER_VERSION}';
const collectWranglerInvocations = (workflow: string): string[] =>
  Array.from(workflow.matchAll(/wrangler@([^\s"']+)/g), (match) => match[1]);
const extractWorkflowStep = (workflow: string, stepName: string): string => {
  const marker = `      - name: ${stepName}`;
  const start = workflow.indexOf(marker);

  if (start < 0) {
    return '';
  }

  const nextStep = workflow.indexOf('\n      - name: ', start + marker.length);
  return workflow.slice(start, nextStep < 0 ? undefined : nextStep);
};

interface HeaderExactAssertion {
  path: string;
  allowedPattern: string;
  forbiddenPattern: string;
  description: string;
}

const extractHeaderRuleValues = (
  headersText: string,
  rulePattern: string,
  headerName: string,
): string[] => {
  const lines = headersText.replace(/\r\n/g, '\n').split('\n');
  const start = lines.indexOf(rulePattern);
  if (start < 0) return [];

  const values: string[] = [];
  for (let index = start + 1; index < lines.length; index++) {
    const line = lines[index] ?? '';
    if (!/^[ \t]/.test(line)) break;
    const match = line.match(/^[ \t]+([^:]+):[ \t]*(.*?)[ \t]*$/);
    if (match && match[1]?.toLowerCase() === headerName.toLowerCase()) {
      values.push(match[2] ?? '');
    }
  }
  return values;
};

const extractHeaderExactAssertion = (smoke: string): HeaderExactAssertion | null => {
  const match = smoke.match(
    /^\s*assert_header_exact\s+"([^"]+)"\s+"([^"]+)"\s+"([^"]+)"\s+"([^"]+)"\s*$/m,
  );
  if (!match) return null;
  return {
    path: match[1] ?? '',
    allowedPattern: match[2] ?? '',
    forbiddenPattern: match[3] ?? '',
    description: match[4] ?? '',
  };
};

const headerLineMatches = (pattern: string, lines: string[]): boolean =>
  lines.some((line) => new RegExp(pattern, 'i').test(line));

const readAllMigrations = (): string =>
  fs.readdirSync(path.join(root, 'supabase', 'migrations'))
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((file) => read(path.join('supabase', 'migrations', file)))
    .join('\n');

describe('Cloudflare migration artifact contracts', () => {
  it('does not install an explicit wildcard _redirects rule that turns missing chunks into HTML 200', () => {
    const redirectsPath = path.join(root, 'public', '_redirects');

    if (!fs.existsSync(redirectsPath)) {
      expect(fs.existsSync(redirectsPath)).toBe(false);
      return;
    }

    const redirects = read('public/_redirects');
    expect(redirects).not.toMatch(/^\s*\/\*\s+\/index\.html\s+200\b/m);
  });

  it('keeps the production workflow split into secret-free tests and deploy-only Cloudflare credentials', () => {
    const workflow = read('.github/workflows/deploy-cloudflare-pages.yml');

    expect(workflow).not.toContain('pull_request_target');
    expect(workflow).toMatch(/\n  test:\n/);
    expect(workflow).toMatch(/\n  build-deploy:\n/);
    expect(workflow).toContain('needs: test');
    expect(workflow).toContain('wrangler@${WRANGLER_VERSION}');
    expect(workflow).toContain('CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}');
    expect(workflow).toContain('vars.CLOUDFLARE_PAGES_PROJECT_NAME');
    expect(workflow).toContain('Inferred Cloudflare Pages project name from CANONICAL_PRODUCTION_ORIGIN');

    const beforeDeploy = workflow.split('- name: Deploy to Cloudflare Pages')[0] ?? workflow;
    expect(beforeDeploy).not.toContain('CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}');
    expect(beforeDeploy).not.toContain('CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}');
  });

  it('keeps pull request builds testable and gates uploads to main pushes or opt-in manual dispatch', () => {
    const workflow = read('.github/workflows/deploy-cloudflare-pages.yml');
    const dispatchStart = workflow.indexOf('  workflow_dispatch:');
    const dispatchEnd = workflow.indexOf('\nconcurrency:', dispatchStart);
    const dispatch = workflow.slice(dispatchStart, dispatchEnd < 0 ? undefined : dispatchEnd);
    const normalizedWorkflow = workflow.replace(/\r\n/g, '\n');
    const buildDeployStart = normalizedWorkflow.indexOf('\n  build-deploy:');
    const buildDeployGate = [
      '    if: >-',
      '      ${{',
      "        (github.event_name == 'push' && github.ref == 'refs/heads/main') ||",
      "        github.event_name == 'workflow_dispatch' ||",
      "        (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository)",
      '      }}',
    ].join('\n');

    expect(workflow).toMatch(/^  push:\r?\n/m);
    expect(workflow).toMatch(/^  pull_request:\r?\n/m);
    expect(workflow).toContain('run: npm run test:run');
    expect(buildDeployStart).toBeGreaterThanOrEqual(0);
    expect(normalizedWorkflow.slice(buildDeployStart)).toContain(buildDeployGate);
    expect(workflow).toContain('needs: test');
    expect(workflow).toContain('run: npm run build:strict');
    expect(dispatch).toMatch(/^      deploy:\s*$/m);
    expect(dispatch).toMatch(/^        default: false\s*$/m);
    expect(dispatch).toMatch(/^        type: boolean\s*$/m);
    expect(normalizedWorkflow.slice(buildDeployStart)).toContain(
      "SHOULD_DEPLOY: ${{ (github.event_name == 'push' && github.ref == 'refs/heads/main') || (github.event_name == 'workflow_dispatch' && github.event.inputs.deploy == 'true') }}",
    );
  });

  it('requires production manual builds to run from main and uploads production to the main branch', () => {
    const workflow = read('.github/workflows/deploy-cloudflare-pages.yml');
    const selectionStep = extractWorkflowStep(workflow, 'Select Supabase build env');
    const deployStep = extractWorkflowStep(workflow, 'Deploy to Cloudflare Pages');

    expect(workflow).toContain(
      "DEPLOYMENT_TARGET: ${{ (github.event_name == 'push' && github.ref == 'refs/heads/main') && 'production' || (github.event_name == 'workflow_dispatch' && inputs.target == 'production' && 'production' || 'preview') }}",
    );
    expect(selectionStep).toContain('Production workflow_dispatch deploy/build must run from main');
    expect(selectionStep).toContain(
      'if [ "$DEPLOYMENT_TARGET" = "production" ] && [ "${GITHUB_EVENT_NAME}" = "workflow_dispatch" ] && [ "${{ github.ref }}" != "refs/heads/main" ]; then',
    );
    expect(selectionStep).toContain('[ "${{ github.ref }}" != "refs/heads/main" ]');
    expect(deployStep).toContain('if [ "$DEPLOYMENT_TARGET" = "production" ]; then');
    expect(deployStep).toContain('BRANCH_FLAG="--branch=main"');
  });

  it('keeps the sole Pages upload command inside the main-push or manual-deploy-gated step', () => {
    const workflow = read('.github/workflows/deploy-cloudflare-pages.yml');
    const deployStep = extractWorkflowStep(workflow, 'Deploy to Cloudflare Pages');
    const uploadCommand = 'npx --yes wrangler@${WRANGLER_VERSION} pages deploy dist/browser';

    const deployGates = Array.from(deployStep.matchAll(/^\s*if:\s*(.+)$/gm), match => match[1].trim());
    expect(deployGates).toEqual(["success() && env.SHOULD_DEPLOY == 'true'"]);
    expect(workflow).toContain(
      "SHOULD_DEPLOY: ${{ (github.event_name == 'push' && github.ref == 'refs/heads/main') || (github.event_name == 'workflow_dispatch' && github.event.inputs.deploy == 'true') }}",
    );
    expect(deployStep).toContain(uploadCommand);
    expect(workflow.match(/npx --yes wrangler@\$\{WRANGLER_VERSION\} pages deploy dist\/browser/g)).toHaveLength(1);
    expect(workflow.replace(deployStep, '')).not.toContain(uploadCommand);
  });

  it('uses NanoFlow-Preview environment for preview builds while keeping public Sentry DSN optional but validated', () => {
    const workflow = read('.github/workflows/deploy-cloudflare-pages.yml');
    const previewEnvironmentExpression = "${{ (github.event_name == 'pull_request' || (github.event_name == 'workflow_dispatch' && inputs.target == 'preview')) && 'NanoFlow-Preview' || '' }}";

    expect(workflow).toContain('environment:');
    expect(workflow).toContain(`name: ${previewEnvironmentExpression}`);
    expect(workflow).toContain(`GITHUB_ENVIRONMENT_NAME: ${previewEnvironmentExpression}`);
    expect(workflow).toContain('NG_APP_SUPABASE_URL: ${{ secrets.NG_APP_SUPABASE_URL }}');
    expect(workflow).toContain('NG_APP_SUPABASE_ANON_KEY: ${{ secrets.NG_APP_SUPABASE_ANON_KEY }}');
    expect(workflow).toContain("NG_APP_SENTRY_DSN: ${{ secrets.NG_APP_SENTRY_DSN || vars.NG_APP_SENTRY_DSN || '' }}");
    expect(workflow).toContain('does not define NG_APP_SENTRY_DSN; Sentry error capture will be disabled on Cloudflare');
    expect(workflow).not.toContain('must define NG_APP_SENTRY_DSN so Sentry error capture is active on Cloudflare');
    expect(workflow).toContain('NG_APP_SENTRY_DSN must be a valid public https Sentry browser DSN without a secret for one of: o4508391513718784.ingest.us.sentry.io, o4510686195023872.ingest.de.sentry.io');
    expect(workflow).toMatch(
      /if \[ -z "\$\{NG_APP_SENTRY_DSN:-\}" \]; then[\s\S]*::warning::\$public_config_source does not define NG_APP_SENTRY_DSN;[\s\S]*else[\s\S]*node -e "const dsn = process\.env\.NG_APP_SENTRY_DSN \|\| '';/,
    );
    expect(workflow).toContain("allowedHosts.includes(url.hostname)");
    expect(workflow).toContain("url.password === ''");
    expect(workflow).toContain('/^[a-f0-9]{32}$/i.test(url.username)');
    expect(workflow).toContain('actions/checkout@v6');
    expect(workflow).toContain('actions/setup-node@v6');
    expect(workflow).toContain('actions/upload-artifact@v7');
    expect(workflow).toContain('actions/github-script@v9');
    expect(workflow).toContain('if-no-files-found: ignore');
    expect(workflow).not.toContain('actions/checkout@v4');
    expect(workflow).not.toContain('actions/setup-node@v4');
    expect(workflow).not.toContain('actions/upload-artifact@v4');
    expect(workflow).not.toContain('actions/github-script@v7');
    expect(workflow).toContain('public_config_source="Repository secrets or variables"');
    expect(workflow).toContain('public_config_source="GitHub Environment');
    expect(workflow).toContain('if: always()');
    expect(workflow).toContain('CF_COMMIT_MESSAGE: ${{ github.event.head_commit.message || github.event.pull_request.title ||');
    expect(workflow).toContain('--commit-message="$safe_commit_message"');
    expect(workflow).not.toContain('--commit-message="${{ github.event.head_commit.message || github.event.pull_request.title');
    expect(workflow).toContain('short_sha="${GITHUB_SHA:0:7}"');
    expect(workflow).toContain('lookup_deploy_url_for_commit()');
    expect(workflow).toContain('querying deployments for commit $short_sha on branch $expected_branch');
    expect(workflow).toContain('grep -F "$short_sha"');
    expect(workflow).toContain('grep -F "$expected_branch"');
    expect(workflow).toContain('Wrangler finished without a deployment URL for commit $short_sha on branch $expected_branch');
    expect(workflow).not.toContain('deploy_url="https://${CLOUDFLARE_PAGES_PROJECT_NAME}.pages.dev"');
    expect(workflow).toContain('deployed_sha="$(printf \'%s\' "$version_json"');
    expect(workflow).toContain('if [ "$root_code" != "200" ] || [ "$deployed_sha" != "$GITHUB_SHA" ]; then');
    expect(workflow).toContain('canonical_origin="${CANONICAL_PRODUCTION_ORIGIN%/}"');
    expect(workflow).toContain('origins+=("$canonical_origin")');
    expect(workflow).toContain('Cloudflare Pages deployment did not become healthy for GITHUB_SHA=$GITHUB_SHA');
    expect(workflow).toContain('if: steps.deploy.outputs.deploy_url != \'\'');
    expect(workflow).toContain('origin="${{ steps.deploy.outputs.deploy_url }}"');
    expect(workflow).toContain('bash scripts/smoke/cloudflare-header-smoke.sh "${{ steps.deploy.outputs.deploy_url }}"');
    expect(workflow).toContain('secret_source="Repository secrets"');
    expect(workflow).toContain('secret_source="GitHub Environment');
    expect(workflow).not.toContain('PREVIEW_NG_APP_SUPABASE_URL');
    expect(workflow).not.toContain('PREVIEW_NG_APP_SUPABASE_ANON_KEY');
    expect(workflow).not.toContain('NG_APP_SUPABASE_URL_PREVIEW');
    expect(workflow).not.toContain('NG_APP_SUPABASE_ANON_KEY_PREVIEW');
    expect(workflow).not.toContain('NG_APP_SUPABASE_URL_PROD');
    expect(workflow).not.toContain('NG_APP_SUPABASE_ANON_KEY_PROD');
    expect(workflow).not.toContain('ALLOW_PROD_SUPABASE_FOR_PREVIEW_SMOKE');
    expect(workflow).not.toContain("'Production'");
    expect(workflow).not.toContain("'Preview'");
  });

  it('runs deterministic build and local wrangler smoke in the dry-run workflow', () => {
    const workflow = read('.github/workflows/deploy-cloudflare-pages-dry-run.yml');

    expect(workflow).toContain('npm run quality:guard:build-deterministic');
    expect(workflow).toContain('wrangler@${WRANGLER_VERSION} pages dev dist/browser');
    expect(workflow).toContain('scripts/smoke/cloudflare-header-smoke.sh');
    expect(workflow).toContain('wrangler.workers-static-assets.dry-run.toml');
    expect(workflow).toContain('wrangler@${WRANGLER_VERSION} deploy --config wrangler.workers-static-assets.dry-run.toml --dry-run');
    expect(workflow).not.toContain('CLOUDFLARE_API_TOKEN');
    expect(workflow).not.toContain('SENTRY_AUTH_TOKEN');
  });

  it('keeps native Pages preview fail-closed while dry-run remains explicitly controlled', () => {
    const deployWorkflow = read('.github/workflows/deploy-cloudflare-pages.yml');
    const dryRunWorkflow = read('.github/workflows/deploy-cloudflare-pages-dry-run.yml');
    const versionIdentity = read('docs/cloudflare-version-identity.md');
    const migrationPlan = read('docs/cloudflare-migration-plan.md');

    expect(deployWorkflow).toContain("NG_APP_ORIGIN_GATE_MODE: ${{ env.DEPLOYMENT_TARGET == 'production' && 'redirect' || 'read-only' }}");
    expect(deployWorkflow).toContain("NG_APP_READ_ONLY_PREVIEW: ${{ env.DEPLOYMENT_TARGET == 'preview' && env.READ_ONLY_PREVIEW || 'false' }}");
    expect(dryRunWorkflow).toContain("NG_APP_DEPLOYMENT_TARGET: 'preview-dryrun'");
    expect(dryRunWorkflow).toContain("NG_APP_ORIGIN_GATE_MODE: 'off'");
    expect(dryRunWorkflow).toContain("NG_APP_READ_ONLY_PREVIEW: 'true'");
    expect(versionIdentity).toContain('preview-*');
    expect(versionIdentity).toContain('NG_APP_ORIGIN_GATE_MODE');
    expect(migrationPlan).toContain('preview/preview-*');
  });

  it('passes the dry-run workflow browser credentials through the actual build validator', () => {
    const workflow = read('.github/workflows/deploy-cloudflare-pages-dry-run.yml');
    const step = extractWorkflowStep(workflow, 'Deterministic build guard');
    const processUrl = step.match(/NG_APP_SUPABASE_URL: '([^']+)'/)?.[1];
    const processKey = step.match(/NG_APP_SUPABASE_ANON_KEY: '([^']+)'/)?.[1];
    expect(processUrl).toBe('https://dryrun.invalid');
    expect(processKey).toBeTruthy();
    const { resolveSupabaseBrowserCredentials } = createRequire(import.meta.url)(
      path.join(root, 'scripts/lib/supabase-browser-key-safety.cjs'),
    ) as { resolveSupabaseBrowserCredentials: (sources: Record<string, unknown>) => { keyKind: string } };
    expect(resolveSupabaseBrowserCredentials({ processUrl, processKey }).keyKind).toBe('publishable');
  });

  it('keeps the Workers Static Assets fallback as a non-production dry-run path', () => {
    const config = read('wrangler.workers-static-assets.dry-run.toml');
    const worker = read('cloudflare/workers-static-assets/shell-worker.js');

    expect(config).toContain('name = "nanoflow-workers-static-assets-dry-run"');
    expect(config).toContain('main = "cloudflare/workers-static-assets/shell-worker.js"');
    expect(config).toContain('workers_dev = false');
    expect(config).toContain('directory = "./dist/browser"');
    expect(config).toContain('binding = "ASSETS"');
    expect(config).toContain('not_found_handling = "single-page-application"');
    expect(config).toContain('run_worker_first = true');
    expect(config).not.toContain('routes');
    expect(config).not.toContain('account_id');
    expect(worker).toContain('env.ASSETS.fetch(request)');
    expect(worker).toContain("headers.delete('Link')");
    expect(worker).toContain("'/ngsw.json'");
    expect(worker).toContain("'/version.json'");
    expect(worker).toContain("'no-store, no-cache, must-revalidate'");
  });

  it('keeps legacy Git deployment disabled without a recovery workflow', () => {
    expect(fs.existsSync(path.join(root, '.github', 'workflows', 'vercel-prebuilt-recovery.yml'))).toBe(false);
    expect(JSON.parse(read('vercel.json'))).toEqual({ git: { deploymentEnabled: false } });
  });

  it('generates a final artifact manifest after headers are installed', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    const deployWorkflow = read('.github/workflows/deploy-cloudflare-pages.yml');
    const dryRunWorkflow = read('.github/workflows/deploy-cloudflare-pages-dry-run.yml');

    expect(fs.existsSync(path.join(root, 'scripts', 'generate-artifact-manifest.cjs'))).toBe(true);
    expect(pkg.scripts.build).toContain('node scripts/generate-artifact-manifest.cjs');
    expect(pkg.scripts['build:strict']).toContain('node scripts/generate-artifact-manifest.cjs');
    expect(deployWorkflow.indexOf('Install Cloudflare headers')).toBeLessThan(
      deployWorkflow.indexOf('Generate artifact manifest')
    );
    expect(dryRunWorkflow.indexOf('Install Cloudflare headers')).toBeLessThan(
      dryRunWorkflow.indexOf('Generate artifact manifest')
    );
    expect(deployWorkflow).toContain('dist/browser/artifact-manifest.json');
    expect(dryRunWorkflow).toContain('node scripts/generate-artifact-manifest.cjs');
  });

  it('deploy artifact guard validates the final artifact manifest', () => {
    const guard = read('scripts/ci/check-deploy-artifacts.cjs');

    expect(guard).toContain('artifact-manifest.json');
    expect(guard).toContain('artifact manifest');
    expect(guard).toContain('modulepreload');
    expect(guard).toContain('cachePolicy');
  });

  it('runs artifact trend checks against the last main baseline before deploy', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    const deployWorkflow = read('.github/workflows/deploy-cloudflare-pages.yml');
    const dryRunWorkflow = read('.github/workflows/deploy-cloudflare-pages-dry-run.yml');
    const generator = read('scripts/generate-artifact-manifest.cjs');

    expect(pkg.scripts['quality:guard:artifact-trends']).toBe('node scripts/ci/check-artifact-trends.cjs');
    expect(fs.existsSync(path.join(root, 'scripts', 'ci', 'check-artifact-trends.cjs'))).toBe(true);
    expect(deployWorkflow).toContain('npm run quality:guard:artifact-trends');
    expect(dryRunWorkflow).toContain('npm run quality:guard:artifact-trends');
    expect(generator).toContain('gojsFlowChunkBytes');
  });

  it('anchors the trend baseline to a verified production deployment and its artifact manifest', () => {
    const baseline = JSON.parse(read('docs/cloudflare-artifact-baseline.json')) as {
      gitSha: string;
      source: {
        versionManifest: string;
        artifactManifest: string;
        verifiedAt: string;
        versionManifestSha256: string;
        artifactManifestSha256: string;
      };
      metrics: Record<string, unknown>;
    };
    const manifestUrl = new URL(baseline.source.artifactManifest);
    const versionUrl = new URL(baseline.source.versionManifest);

    expect(versionUrl.pathname).toBe('/version.json');
    expect(manifestUrl.pathname).toBe('/artifact-manifest.json');
    expect(versionUrl.origin).toBe('https://nanoflow.pages.dev');
    expect(manifestUrl.origin).toBe(versionUrl.origin);
    expect(baseline.source.verifiedAt).toBe('2026-11-30T19:35:50.021Z');
    expect(baseline.source.versionManifestSha256).toBe('C4D5E292402B5FBB30EC7BC5C3BE99014C4D2633E506F56406597AAA50389835');
    expect(baseline.source.artifactManifestSha256).toBe('272F74D2C3E49ECF62030D62D9167F0B35F571C841DD195444B640C836F4D526');
    expect(baseline.gitSha).toBe('e345d4920401caba1cca673b6c8f49cf1a15f1ba');
    expect(baseline.metrics).toEqual({
      fileCount: 371,
      totalBytes: 13_100_335,
      rootJsCount: 250,
      headerRuleCount: 21,
      ngswAssetCount: 361,
      gojsFlowChunkBytes: 1_728_383,
    });
  });

  it('blocks deployment on no-JIT, font, and Supabase readiness guards', () => {
    const deployWorkflow = read('.github/workflows/deploy-cloudflare-pages.yml');
    const dryRunWorkflow = read('.github/workflows/deploy-cloudflare-pages-dry-run.yml');

    for (const workflow of [deployWorkflow, dryRunWorkflow]) {
      expect(workflow).toContain('npm run perf:guard:nojit');
      expect(workflow).toContain('npm run quality:guard:font-contract');
      expect(workflow).toContain('npm run quality:guard:supabase-ready');
    }
  });

  it('strict production builds emit stats for the deploy no-JIT guard', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    const deployWorkflow = read('.github/workflows/deploy-cloudflare-pages.yml');

    expect(deployWorkflow).toContain('run: npm run build:strict');
    expect(deployWorkflow.indexOf('run: npm run build:strict')).toBeLessThan(
      deployWorkflow.indexOf('npm run perf:guard:nojit')
    );
    expect(pkg.scripts['build:strict']).toContain('node scripts/run-ng.cjs build --stats-json');
    expect(pkg.scripts['build:strict:clean']).toContain('node scripts/run-ng.cjs build --stats-json');
  });

  it('keeps widget-bootstrap Angular specs in the deploy gate without widening minimal lanes', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    const deployWorkflow = read('.github/workflows/deploy-cloudflare-pages.yml');
    const testJobStep = extractWorkflowStep(deployWorkflow, 'Run contracts and local matrix');

    expect(pkg.scripts['test:widget-bootstrap']).toBe(
      'vitest run --config vitest.config.mts src/widget-bootstrap'
    );
    expect(pkg.scripts['test:run:deploy']).toBe(
      'npm run test:contracts && npm run test:widget-bootstrap && node scripts/run-test-matrix.cjs --mode=local --max-procs=auto --lane=lane_node_minimal,lane_browser_minimal --quarantine=scripts/test-quarantine.json --lpt --exclude-codegraph'
    );
    expect(pkg.scripts['test:run']).not.toContain('test:widget-bootstrap');
    expect(testJobStep).toContain('run: npm run test:run:deploy');

    for (const spec of [
      'widget-bootstrap-entry.spec.ts',
      'widget-bootstrap-protocol.client.spec.ts',
      'widget-bootstrap-runtime.spec.ts',
    ]) {
      expect(fs.existsSync(path.join(root, 'src/widget-bootstrap', spec))).toBe(true);
    }
  });

  it('runs the canonical origin gate before resource hints and leaves updates to the worker', () => {
    const indexHtml = read('index.html');
    const gateIndex = indexHtml.indexOf('id="canonical-origin-gate"');

    expect(gateIndex).toBeGreaterThan(-1);
    expect(gateIndex).toBeLessThan(indexHtml.indexOf('rel="preconnect"'));
    expect(gateIndex).toBeLessThan(indexHtml.indexOf('Anti-FOUC'));
    expect(indexHtml).toContain('nanoflow.originGate.cleanup');
    expect(indexHtml).not.toContain('ngswHashMismatch');
    expect(indexHtml).not.toContain("cleanupStaleSwAndCaches('redirect'");
    expect(indexHtml).toContain('if (forceSwReset && navigator.onLine)');
    expect(indexHtml).toContain('caches.keys');
    expect(indexHtml).toContain('__NANOFLOW_WRITE_GUARD__');
  });

  it.each([
    ['https://nanoflow.pages.dev', true, false],
    ['https://other.nanoflow.pages.dev', true, true],
    ['https://other.nanoflow.pages.dev', false, false],
  ] as const)('preserves the offline shell when opening %s (online: %s)', async (origin, online, redirects) => {
    const html = read('index.html');
    const script = html.match(/<script id="canonical-origin-gate">([\s\S]*?)<\/script>/)?.[1];
    if (!script) throw new Error('Missing origin gate');
    const location = {
      origin, pathname: '/', search: '?source=app', hash: '#/projects/demo/text',
      replace: vi.fn(), reload: vi.fn(),
    };
    const unregister = vi.fn();
    const deleteCache = vi.fn();
    const fetchVersion = vi.fn(async () => ({ ok: true, json: async () => ({ ngswHash: 'new-build' }) }));
    const caches = { keys: async () => ['ngsw:old-shell'], delete: deleteCache };
    vm.runInNewContext(script.replace("var CANONICAL_ORIGIN = '';", "var CANONICAL_ORIGIN = 'https://nanoflow.pages.dev';")
      .replace("var ORIGIN_GATE_MODE = 'off';", "var ORIGIN_GATE_MODE = 'redirect';"), {
      window: { location, caches }, caches, fetch: fetchVersion, setTimeout: vi.fn(),
      navigator: { onLine: online, serviceWorker: { getRegistrations: async () => [{ unregister }] } },
      localStorage: { getItem: () => 'old-build', setItem: vi.fn() },
      sessionStorage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
    });
    await Promise.resolve();

    expect(fetchVersion).not.toHaveBeenCalled();
    expect(unregister).not.toHaveBeenCalled();
    expect(deleteCache).not.toHaveBeenCalled();
    expect(location.reload).not.toHaveBeenCalled();
    if (redirects) {
      expect(location.replace).toHaveBeenCalledExactlyOnceWith('https://nanoflow.pages.dev/?source=app#/projects/demo/text');
    } else {
      expect(location.replace).not.toHaveBeenCalled();
    }
  });

  it('Cloudflare headers explicitly keep the root app shell fresh and suppress Link headers', () => {
    const headers = read('public/_headers');
    const guard = read('scripts/ci/check-deploy-artifacts.cjs');
    const wildcardBlock = headers.match(/^\/\*\r?\n((?:[ \t].*\r?\n)*)/m)?.[1] ?? '';

    expect(headers).toMatch(/^\/\r?\n(?:[ \t].*\r?\n)+/m);
    expect(headers).toMatch(/^\/\r?\n(?:[ \t].*\r?\n)*[ \t]+Cache-Control: .*no-store/im);
    expect(headers).toMatch(/^\/index\.html\r?\n(?:[ \t].*\r?\n)*[ \t]+Cache-Control: .*no-store/im);
    expect(headers).toMatch(/^\/launch\r?\n(?:[ \t].*\r?\n)*[ \t]+Cache-Control: .*no-store/im);
    expect(headers).toMatch(/^\/launch\.html\r?\n(?:[ \t].*\r?\n)*[ \t]+Cache-Control: .*no-store/im);
    expect(headers).toMatch(/^\/\*\r?\n(?:[ \t].*\r?\n)*[ \t]+! Link/im);
    expect(wildcardBlock).not.toMatch(/Cache-Control:/i);
    expect(guard).toContain('Cloudflare Pages serves the app shell at /');
    expect(guard).toContain('suppresses automatic Link/modulepreload headers');
  });

  it('keeps header smoke strictly aligned with the declared DENY framing policy', () => {
    const headers = read('public/_headers');
    const smoke = read('scripts/smoke/cloudflare-header-smoke.sh');
    const declaredXFrameOptions = extractHeaderRuleValues(headers, '/*', 'X-Frame-Options')[0] ?? '';
    const assertion = extractHeaderExactAssertion(smoke);

    expect(declaredXFrameOptions).toBe('DENY');
    expect(headers).not.toContain('SAMEORIGIN');
    expect(assertion).not.toBeNull();
    if (!assertion) return;

    expect(assertion.path).toBe('/');
    expect(assertion.description).toContain('X-Frame-Options');
    expect(assertion.allowedPattern).toContain(declaredXFrameOptions);

    const smokePasses = (lines: string[]): boolean =>
      headerLineMatches(assertion.allowedPattern, lines)
      && !headerLineMatches(assertion.forbiddenPattern, lines);

    expect(smokePasses([`X-Frame-Options: ${declaredXFrameOptions}`])).toBe(true);
    expect(smokePasses([])).toBe(false);
    expect(smokePasses(['X-Frame-Options: DENY-extra'])).toBe(false);
    expect(smokePasses(['X-Frame-Options: DENY, SAMEORIGIN'])).toBe(false);
    expect(smokePasses(['X-Frame-Options: DENY', 'X-Frame-Options: SAMEORIGIN'])).toBe(false);
    expect(smokePasses(['X-Frame-Options: sameorigin'])).toBe(false);
  });

  it('header smoke follows clean URL redirects and checks the final launch response', () => {
    const smoke = read('scripts/smoke/cloudflare-header-smoke.sh');

    expect(smoke).toContain('fetch_final_headers()');
    expect(smoke).toContain('assert_final_freshness()');
    expect(smoke).toContain('assert_status_follow()');
    expect(smoke).toContain('assert_final_url()');
    expect(smoke).toContain('-o /dev/null -D -');
    expect(smoke).toContain('url_effective');
    expect(smoke).toContain('assert_status_follow "/launch.html" "200"');
    expect(smoke).toContain('assert_final_url "/launch.html" "/launch"');
    expect(smoke).toContain('assert_final_freshness "/launch"');
    expect(smoke).toContain('assert_final_freshness "/launch.html"');
    expect(smoke).toContain('assert_status_follow "/index.html" "200"');
    expect(smoke).toContain('assert_final_freshness "/index.html"');
  });

  it('CSP allows Cloudflare Pages analytics beacon injected after deployment', () => {
    const indexHtml = read('index.html');

    expect(indexHtml).toContain('https://static.cloudflareinsights.com');
    expect(indexHtml).toContain('https://cloudflareinsights.com');
  });

  it('CSP allows Sentry regional ingest endpoints used by the production DSN', () => {
    const indexHtml = read('index.html');
    const csp = indexHtml.match(/http-equiv="Content-Security-Policy" content="([\s\S]*?)"/)?.[1] ?? '';
    const connectSrc = csp.match(/connect-src\s+([^;]+);/)?.[1] ?? '';

    expect(connectSrc).toContain('https://o4508391513718784.ingest.us.sentry.io');
    expect(connectSrc).toContain('https://o4510686195023872.ingest.de.sentry.io');
    expect(connectSrc).not.toContain('https://*.sentry.io');
    expect(connectSrc).not.toContain('https://*.ingest.sentry.io');
    expect(connectSrc).not.toContain('https://*.ingest.us.sentry.io');
    expect(connectSrc).not.toContain('https://*.ingest.de.sentry.io');
  });

  it('shard balance gate fails only when max/min and max/median both show imbalance', () => {
    const workflow = read('.github/workflows/test-full-suite.yml');

    expect(workflow).toContain('FAIL_MAX_MEDIAN_THRESHOLD');
    expect(workflow).toContain('maxMin >= FAIL_THRESHOLD && maxMedian !== null && maxMedian >= FAIL_MAX_MEDIAN_THRESHOLD');
    expect(workflow).toContain('Required: max/min < 1.5 or max/median < 1.4.');
  });

  it('header smoke accepts Cloudflare default SPA fallback only with chunk self-heal proof', () => {
    const smoke = read('scripts/smoke/cloudflare-header-smoke.sh');

    expect(smoke).toContain('Pages SPA fallback');
    expect(smoke).toContain('GlobalErrorHandler chunk self-heal contract present');
    expect(smoke).toContain('src/services/global-error-handler.service.ts');
    expect(smoke).toContain('src/services/global-error-handler.service.spec.ts');
    expect(smoke).toContain('Failed to fetch dynamically imported module');
  });

  it('header smoke tolerates missing optional Cloudflare cache metadata headers', () => {
    const smoke = read('scripts/smoke/cloudflare-header-smoke.sh');

    expect(smoke).toContain("grep -i '^cf-cache-status:' || true");
    expect(smoke).toContain("grep -i '^age:' || true");
    expect(smoke).toContain('freshness OK (cf=${cf:-none}, age=${age:-0})');
  });

  it('provides a browser smoke for Cloudflare production pages', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    const scriptPath = path.join(root, 'scripts', 'smoke', 'cloudflare-playwright-smoke.cjs');

    expect(pkg.scripts['smoke:cloudflare-playwright']).toBe('node scripts/smoke/cloudflare-playwright-smoke.cjs');
    expect(fs.existsSync(scriptPath)).toBe(true);

    const smoke = read('scripts/smoke/cloudflare-playwright-smoke.cjs');
    expect(smoke).toContain('/version.json');
    expect(smoke).toContain('pageerror');
    expect(smoke).toContain('console');
    expect(smoke).toContain('serviceWorker');
    expect(smoke).toContain('setViewportSize');
    expect(smoke).toContain('hasLocalChunkSelfHealContract');
    expect(smoke).toContain('GlobalErrorHandler chunk self-heal contract present');
  });

  it('keeps the standalone Cloudflare browser smoke off local dev-server origins', () => {
    const smoke = read('scripts/smoke/cloudflare-playwright-smoke.cjs');
    const helper = read('scripts/smoke/deployed-smoke-origin.cjs');

    expect(smoke).toContain('isDeployedSmokeOrigin');
    expect(smoke).toContain("require('./deployed-smoke-origin.cjs')");
    expect(helper).toContain('function isBlockedIpv4');
    expect(helper).toContain('function isBlockedIpv6');
    expect(helper).toContain('ipv4FromMappedIpv6');
    expect(helper).toContain('a === 0');
    expect(helper).toContain('a === 10');
    expect(helper).toContain('a === 127');
    expect(helper).toContain('a === 192 && b === 168');
    expect(helper).toContain("replace(/^\\[|\\]$/g, '')");
    expect(helper).toContain("'::1'");
    expect(smoke).toContain('PLAYWRIGHT_BASE_URL must be an http(s) deployed origin');
  });

  it('standalone Cloudflare browser smoke rejects loopback and private network origins at runtime', async () => {
    const smoke = await import(pathToFileURL(path.join(root, 'scripts', 'smoke', 'deployed-smoke-origin.cjs')).href) as {
      isDeployedSmokeOrigin?: (url: string | undefined) => boolean;
    };

    expect(smoke.isDeployedSmokeOrigin).toBeTypeOf('function');

    for (const localOrigin of [
      'http://localhost:4200',
      'http://127.0.0.1:4200',
      'http://127.0.0.2:4200',
      'http://10.0.0.5',
      'http://172.16.0.5',
      'http://172.31.255.255',
      'http://192.168.1.10',
      'http://[::1]:4200',
      'http://[fc00::1]',
      'http://[fd12:3456::1]',
      'http://[fe80::1]',
      'http://[2001:db8::1]',
      'http://[::ffff:127.0.0.1]:4200',
      'http://[::ffff:10.0.0.1]',
      'http://[::ffff:c0a8:0101]',
      'http://[0:0:0:0:0:ffff:c0a8:0101]',
    ]) {
      expect(smoke.isDeployedSmokeOrigin?.(localOrigin), localOrigin).toBe(false);
    }

    expect(smoke.isDeployedSmokeOrigin?.('https://nanoflow.pages.dev')).toBe(true);
    expect(smoke.isDeployedSmokeOrigin?.('https://8.8.8.8')).toBe(true);
  });

  it('keeps the PR cloudflare smoke spec aligned with the Pages fallback self-heal contract', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    const specPath = path.join(root, 'e2e', 'cloudflare-smoke.spec.ts');

    expect(pkg.scripts['smoke:cloudflare-e2e']).toBe('playwright test e2e/cloudflare-smoke.spec.ts --project=chromium');
    expect(fs.existsSync(specPath)).toBe(true);

    const spec = read('e2e/cloudflare-smoke.spec.ts');
    expect(spec).toContain('/projects');
    expect(spec).toContain('intent=open-workspace');
    expect(spec).toContain('X-Robots-Tag');
    expect(spec).toContain('GlobalErrorHandler chunk self-heal contract present');
    expect(spec).not.toContain('缺失的 hashed chunk 必须返回 4xx 或 application/javascript');
  });

  it('keeps the PR cloudflare smoke spec off local dev-server origins', () => {
    const spec = read('e2e/cloudflare-smoke.spec.ts');

    expect(spec).toContain('isDeployedSmokeOrigin');
    expect(spec).toContain('createRequire');
    expect(spec).toContain('../scripts/smoke/deployed-smoke-origin.cjs');
    expect(spec).toContain('PLAYWRIGHT_BASE_URL must point at a deployed http(s) origin');
  });

  it('Cloudflare workflows use the pinned Wrangler version env instead of hardcoded command versions', () => {
    const deployWorkflow = read('.github/workflows/deploy-cloudflare-pages.yml');
    const dryRunWorkflow = read('.github/workflows/deploy-cloudflare-pages-dry-run.yml');
    const deployWranglerInvocations = collectWranglerInvocations(deployWorkflow);
    const dryRunWranglerInvocations = collectWranglerInvocations(dryRunWorkflow);

    expect(deployWorkflow).toContain(`WRANGLER_VERSION: '${EXPECTED_WRANGLER_VERSION}'`);
    expect(dryRunWorkflow).toContain(`WRANGLER_VERSION: '${EXPECTED_WRANGLER_VERSION}'`);
    expect(deployWranglerInvocations.length).toBeGreaterThan(0);
    expect(dryRunWranglerInvocations.length).toBeGreaterThan(0);
    expect(deployWranglerInvocations).toEqual(
      expect.arrayContaining([WRANGLER_VERSION_REFERENCE]),
    );
    expect(dryRunWranglerInvocations).toEqual(
      expect.arrayContaining([WRANGLER_VERSION_REFERENCE]),
    );
    expect(deployWranglerInvocations.every((invocation) => invocation === WRANGLER_VERSION_REFERENCE)).toBe(true);
    expect(dryRunWranglerInvocations.every((invocation) => invocation === WRANGLER_VERSION_REFERENCE)).toBe(true);
    expect(deployWorkflow).not.toContain('wrangler@latest');
    expect(dryRunWorkflow).not.toContain('wrangler@latest');
    expect(deployWorkflow).not.toContain(`wrangler@${EXPECTED_WRANGLER_VERSION}`);
    expect(dryRunWorkflow).not.toContain(`wrangler@${EXPECTED_WRANGLER_VERSION}`);
  });

  it('keeps Supabase resource hints aligned with the injected Supabase URL', () => {
    const indexHtml = read('index.html');
    const setEnv = read('scripts/set-env.cjs');
    const supabaseUrl = indexHtml.match(/var SUPABASE_URL = '([^']+)';/)?.[1];
    const preconnect = indexHtml.match(/<link rel="preconnect" href="([^"]+\.supabase\.co)" crossorigin>/)?.[1];
    const dnsPrefetch = indexHtml.match(/<link rel="dns-prefetch" href="([^"]+\.supabase\.co)">/)?.[1];

    expect(supabaseUrl).toBeTruthy();
    expect(preconnect).toBe(supabaseUrl);
    expect(dnsPrefetch).toBe(supabaseUrl);
    expect(setEnv).toContain('supabasePreconnectPattern');
    expect(setEnv).toContain('supabaseDnsPrefetchPattern');
  });

  it('keeps repo index.html environment-driven instead of checking in live production values', () => {
    const indexHtml = read('index.html');

    expect(indexHtml).toContain("var CANONICAL_ORIGIN = '';\n");
    expect(indexHtml).toContain('https://your-project.supabase.co');
    expect(indexHtml).toContain('YOUR_SUPABASE_ANON_KEY');
    expect(indexHtml).not.toContain('https://fkhihclpghmmtbbywvoj.supabase.co');
  });

  it('builds from a generated ignored index.html without mutating the repo template', () => {
    const angularJson = JSON.parse(read('angular.json')) as {
      projects: {
        app: {
          architect: {
            build: { options: { index: { input: string; output: string } } };
          };
        };
      };
    };
    const setEnv = read('scripts/set-env.cjs');
    const gitignore = read('.gitignore');

    expect(angularJson.projects.app.architect.build.options.index).toEqual({
      input: '.tmp/index.generated.html',
      output: 'index.html',
    });
    expect(gitignore).toMatch(/(?:^|\n)\.tmp\/\r?\n/);
    expect(setEnv).toContain('generatedIndexHtmlPath');
    expect(setEnv).toContain('index.generated.html');
    expect(setEnv).not.toContain('fs.writeFileSync(indexHtmlPath, indexHtml)');
  });

  it('deterministic guard normalizes volatile ngsw timestamp while comparing stable SW content', () => {
    const guard = read('scripts/ci/check-build-deterministic.cjs');

    expect(guard).toContain('normalizeNgswManifest');
    expect(guard).toContain('delete normalized.timestamp');
    expect(guard).toContain('launch.html modulepreload');
    expect(guard).toContain('stableVersionJson');
  });

  it('deployment fingerprints do not let volatile ngsw timestamp or buildTime break deterministic guard', () => {
    const versionScript = read('scripts/generate-version-json.cjs');
    const deterministicGuard = read('scripts/ci/check-build-deterministic.cjs');

    expect(versionScript).toContain('stableNgswHash');
    expect(deterministicGuard).toContain('normalizeArtifactManifest');
    expect(deterministicGuard).not.toContain('sha256(artifactA) !== sha256(artifactB)');
  });

  it('artifact guard explicitly validates manifest id and TWA assetlinks', () => {
    const guard = read('scripts/ci/check-deploy-artifacts.cjs');
    const deployWorkflow = read('.github/workflows/deploy-cloudflare-pages.yml');
    const dryRunWorkflow = read('.github/workflows/deploy-cloudflare-pages-dry-run.yml');

    expect(guard).toContain('manifest.webmanifest id');
    expect(guard).toContain('assetlinks.json');
    expect(guard).toContain('ANDROID_TWA_PACKAGE_NAME');
    expect(guard).toContain('ANDROID_TWA_EXPECTED_SHA256_CERT_FINGERPRINTS');
    expect(guard).toContain('ANDROID_TWA_SHA256_FINGERPRINTS');
    expect(deployWorkflow).toContain('ANDROID_TWA_EXPECTED_SHA256_CERT_FINGERPRINTS');
    expect(dryRunWorkflow).toContain('ANDROID_TWA_EXPECTED_SHA256_CERT_FINGERPRINTS');
  });

  it('sync write protection RPCs carry deployment fences and full entity payloads', () => {
    const migration = readAllMigrations();

    expect(migration).toContain('deployment_epoch BIGINT');
    expect(migration).toContain('deployment_epoch_below_min');
    expect(migration).toContain('deployment_target TEXT');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.sync_upsert_project(payload JSONB)');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.sync_delete_project(payload JSONB)');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.sync_delete_tasks(payload JSONB)');
    expect(migration).toContain('INSERT INTO public.connections AS c (id, project_id, source_id, target_id, title, description, deleted_at, updated_at)');
    expect(migration).toContain('focus_meta');
    expect(migration).toContain('snooze_count');
  });

  it('task delete sync RPC owns delete_mode validation in its own SQL function body', () => {
    const migration = read('supabase/migrations/20260430100000_sync_rpc_project_and_delete_coverage.sql');
    const start = migration.indexOf('CREATE OR REPLACE FUNCTION public.sync_delete_tasks(payload JSONB)');
    const end = migration.indexOf('GRANT EXECUTE ON FUNCTION public.sync_delete_tasks(JSONB)', start);
    const body = migration.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(body).toContain("v_delete_mode TEXT := COALESCE(NULLIF(payload->>'delete_mode', ''), 'purge');");
    expect(body).toContain("IF v_delete_mode NOT IN ('soft', 'purge') THEN");
    expect(body).toContain("IF v_delete_mode = 'soft' THEN");
  });

  it('keeps the pre-baseline optimization migration schema-independent for clean database pushes', () => {
    const migration = read('supabase/migrations/20260126000000_database_optimization.sql');

    expect(migration).toContain('Compatibility placeholder');
    expect(migration).not.toMatch(/\b(?:CREATE|DROP|ALTER|ANALYZE)\b[\s\S]*?\bpublic\.(?:connection_tombstones|task_tombstones|quarantined_files|black_box_entries|tasks|connections|projects)\b/i);
  });

  it('guards retired cloud backup migrations for clean database pushes', () => {
    const retiredBackupMigrationPaths = [
      'supabase/migrations/20260315210000_full_optimization_audit_fixes.sql',
      'supabase/migrations/20260315220000_advisor_driven_full_optimization.sql',
      'supabase/migrations/20260318140000_mcp_advisor_full_remediation.sql',
      'supabase/migrations/20260318180000_final_advisor_unindexed_fk_repair.sql',
      'supabase/migrations/20260318193000_readd_backup_fk_covering_indexes.sql',
      'supabase/migrations/20260322090113_backup_metadata_payload_v2.sql',
      'supabase/migrations/20260322143921_remove_cloud_backup_infrastructure.sql',
    ];
    const directRetiredBackupStatements =
      /^\s*(?!EXECUTE\s)(?:ALTER TABLE|CREATE(?:\s+UNIQUE)?\s+INDEX|ANALYZE|DROP\s+TRIGGER|DROP\s+POLICY|COMMENT\s+ON\s+(?:COLUMN|INDEX)|UPDATE|REVOKE|GRANT)\b.*\b(?:public\.)?backup_(?:metadata|restore_history|encryption_keys)\b/im;

    for (const migrationPath of retiredBackupMigrationPaths) {
      const migration = read(migrationPath);
      const migrationWithoutDynamicSql = migration.replace(
        /EXECUTE\s+\$sql\$[\s\S]*?\$sql\$/g,
        'EXECUTE $sql$...$sql$',
      );

      expect(migration, migrationPath).toContain("to_regclass('public.backup_metadata')");
      expect(migrationWithoutDynamicSql, migrationPath).not.toMatch(directRetiredBackupStatements);
    }
  });

  it('guards optional pg_cron operations for clean database pushes', () => {
    const migration = read('supabase/migrations/20260319153259_personal_backend_slimdown.sql');

    expect(migration).toContain("to_regclass('cron.job')");
    expect(migration).toContain("to_regclass('cron.job_run_details')");
    expect(migration).not.toMatch(/^\s*DELETE\s+FROM\s+cron\.job_run_details\s*;/im);
    expect(migration).not.toMatch(/^\s*SELECT\s+public\.apply_backup_schedules\(\)\s*;/im);
  });

  it('creates access helper functions after the baseline schema before later migrations use them', () => {
    const advisorHardening = read('supabase/migrations/20260318073814_advisor_security_followup_hardening.sql');
    const personalBackendSlimdown = read('supabase/migrations/20260319153259_personal_backend_slimdown.sql');

    expect(advisorHardening).toContain('to_regprocedure(procedure_signature)');
    expect(advisorHardening).toContain("'public.current_user_id()'");
    expect(advisorHardening).toContain("'public.user_has_project_access(uuid)'");
    expect(advisorHardening).toContain("'public.user_is_project_owner(uuid)'");
    expect(advisorHardening).toContain("'public.user_accessible_project_ids()'");
    expect(advisorHardening).not.toContain('ALTER FUNCTION public.current_user_id() SET search_path');
    expect(advisorHardening).not.toContain('ALTER FUNCTION public.user_has_project_access(uuid) SET search_path');

    expect(personalBackendSlimdown).toContain('CREATE OR REPLACE FUNCTION public.current_user_id()');
    expect(personalBackendSlimdown).toContain('CREATE OR REPLACE FUNCTION public.user_is_project_owner(p_project_id uuid)');
    expect(personalBackendSlimdown.indexOf('CREATE OR REPLACE FUNCTION public.current_user_id()')).toBeLessThan(
      personalBackendSlimdown.indexOf('CREATE OR REPLACE FUNCTION public.user_accessible_project_ids()'),
    );
    expect(personalBackendSlimdown.indexOf('CREATE OR REPLACE FUNCTION public.user_is_project_owner(p_project_id uuid)')).toBeLessThan(
      personalBackendSlimdown.indexOf('CREATE OR REPLACE FUNCTION public.get_vault_secret(p_name text)'),
    );
  });

  it('Android TWA default origin no longer points at the retired Vercel host', () => {
    const gradle = read('android/app/build.gradle.kts');

    expect(gradle).not.toContain('https://dde-eight.vercel.app');
    expect(gradle).toContain('https://nanoflow.pages.dev');
  });
});
