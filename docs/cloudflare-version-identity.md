# Cloudflare Pages version identity

The Pages `nanoflow` project uses `npm run build:strict`. Production and preview deployments must set these non-secret identity values in the Cloudflare Pages build environment:

| Variable | Production | Preview |
|---|---|---|
| `NG_APP_SENTRY_ENVIRONMENT` | `production` | `preview` |
| `NG_APP_DEPLOYMENT_TARGET` | `production` | `preview` |
| `NG_APP_SUPABASE_PROJECT_ALIAS` | `production` | `preview` |

The executable contract is `scripts/cloudflare-pages-version-identity-contract.json`. `build:strict` fails before the Angular build when a production identity is missing or falls back to `local`/`development`.

The generic `scripts/generate-version-json.cjs` remains environment-aware. Local builds retain their existing local defaults; published Pages artifacts must be read back from `/version.json` and match the configured identity and target Git SHA.

## Preview write protection

`set-env.cjs`, `ensure-env-files.cjs`, and `validate-env.cjs` share one target-aware preview origin-gate resolver. For `preview` and any `preview-*` target, omitted `NG_APP_ORIGIN_GATE_MODE` / `NG_APP_READ_ONLY_PREVIEW` values default fail-closed to `read-only` / `true`; invalid values fail the build, and an effective preview requires either `NG_APP_READ_ONLY_PREVIEW=true` or `NG_APP_ORIGIN_GATE_MODE=read-only`/`export-only`.

Explicit `NG_APP_ORIGIN_GATE_MODE=off` is accepted only with explicit `NG_APP_READ_ONLY_PREVIEW=true` (the controlled `preview-dryrun` configuration). Local defaults (`off`/`false`) and production behavior remain unchanged; native Cloudflare Pages previews inherit the fail-closed defaults even when built outside GitHub Actions.
