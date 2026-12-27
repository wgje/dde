import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const manifestPath = 'scripts/release-manifests/20261216-widget-ticket-observability.json';
const predecessorPath = 'scripts/release-manifests/20261216-widget-summary-binding-finalize.json';
const receiptPath = 'docs/audits/2026-12-16-widget-summary-binding-finalize-production-receipt.json';
const expectedManifestSha256 = '980f689a28a26249f6c0b4399036b3a4260b006461e9420cc65a28d17a673fa9';
const expectedPredecessorSha256 = 'ab242e392d0d15ca7a8a2db162cd247761377e2c45bebc6e0ed80475d2134cfa';
const expectedReceiptSha256 = '0b4e11adedb51e247c5578c55748833d20ef3e8081b8577c8cee91b39139a37c';
const expectedHistoricalTicketSha256 = '700253780b613d4cbcf2e96fd93b13947db68dae6e2e3238d7129d516596f9c8';
// This commit contains the exact five sources recorded for the historical successor.
const successorGitSha = 'f74e90c750f5935edee272ced207797b28d03054';
const expectedCurrentTicketSha256 = 'b679b560a73ce857c63a6430b707430ae020e05e44fcaf4fb2fabc8d2060dc72';
const expectedRollbackEvidenceSha256 = 'ac6d81da1aded7a599d95313a42b967e9d6a4341f6ddc194387627fdcf2af640';
const expectedV2EzbrSha256 = '6496db31b901672ee15ccded7c2ab10834a3d96c40221f7a8e3e3e853a4d288f';
const expectedCurrentFiles = [
  ['supabase/functions/widget-bootstrap-ticket/index.ts', expectedCurrentTicketSha256],
  ['supabase/functions/widget-bootstrap-ticket/bootstrap-ticket-codec.ts', '9ce6cfa696c0f3d406e58f945a691c9b7ea361228b3c2f3b14ec059d44752c92'],
  ['supabase/functions/_shared/widget-common.ts', 'add2ba66badf4ab0af8fa876244993b6797021aa6597a38ed5ac96a048cce3a3'],
  ['supabase/functions/_shared/cors-headers.ts', '6b1bfc003c5e457c5885af1ba01f884eb253b019ef1e50ce95d8ee7768a0327b'],
  ['supabase/functions/_shared/widget-normalization.ts', '86db9729b95c06ddbb22ca838e169b0a0603fd1c88c71bf91ebacb7536db917d'],
] as const;
const expectedDeployedFiles = [
  'functions/widget-bootstrap-ticket/index.ts',
  'functions/widget-bootstrap-ticket/bootstrap-ticket-codec.ts',
  'functions/_shared/widget-common.ts',
  'functions/_shared/cors-headers.ts',
  'functions/_shared/widget-normalization.ts',
];

const read = (relative: string) => JSON.parse(readFileSync(path.join(root, relative), 'utf8'));
const sha256 = (relative: string) => createHash('sha256').update(readFileSync(path.join(root, relative))).digest('hex');
const gitObjectBytes = (revision: string, relative: string): Buffer =>
  execFileSync('git', ['show', `${revision}:${relative}`], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
const gitObjectSha256 = (revision: string, relative: string): string =>
  createHash('sha256').update(gitObjectBytes(revision, relative)).digest('hex');

function relativeImports(file: string): string[] {
  const source = gitObjectBytes(successorGitSha, file).toString('utf8');
  return [...source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)].map(match => match[1]);
}

function resolveRelative(fromFile: string, spec: string): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
}

const manifest = read(manifestPath);
const predecessor = read(predecessorPath);

describe('widget ticket observability successor release manifest', () => {
  it('freezes the successor and links the immutable predecessor without replacing historical evidence', () => {
    expect(manifest.format).toBe('NANOFLOW_EDGE_OBSERVABILITY_SUCCESSOR_V1');
    expect(manifest.releaseId).toBe('20261216-widget-ticket-observability');
    expect(manifest.status).toBe('candidate_not_deployed');
    expect(manifest.targetProjectRef).toBe('fkhihclpghmmtbbywvoj');
    expect(manifest.productionProof).toBe(false);
    expect(manifest.productionWrites).toBe(0);
    expect(sha256(manifestPath)).toBe(expectedManifestSha256);

    expect(manifest.predecessor).toMatchObject({
      releaseId: '20261216-widget-summary-binding-finalize',
      manifestPath: predecessorPath,
      manifestSha256: expectedPredecessorSha256,
      reviewHeadGitSha: '78e9166894746619ed4548502533dd470af6bb8d',
    });
    expect(sha256(predecessorPath)).toBe(expectedPredecessorSha256);
    expect(sha256(receiptPath)).toBe(expectedReceiptSha256);
    expect(predecessor.releaseId).toBe(manifest.predecessor.releaseId);
    expect(predecessor.reviewHeadGitSha).toBe(manifest.predecessor.reviewHeadGitSha);
    expect(predecessor.frozenArtifacts.edgeWidgetBootstrapTicket).toMatchObject({
      path: 'supabase/functions/widget-bootstrap-ticket/index.ts',
      sha256: expectedHistoricalTicketSha256.toUpperCase(),
    });
    expect(gitObjectSha256(manifest.predecessor.reviewHeadGitSha, 'supabase/functions/widget-bootstrap-ticket/index.ts'))
      .toBe(expectedHistoricalTicketSha256);
    expect(gitObjectSha256(successorGitSha, 'supabase/functions/widget-bootstrap-ticket/index.ts'))
      .toBe(expectedCurrentTicketSha256);
    expect(expectedCurrentTicketSha256).not.toBe(expectedHistoricalTicketSha256);
  });

  it('locks the historical successor exact transitive Edge closure and hashes', () => {
    const successor = manifest.successor;
    expect(successor.slug).toBe('widget-bootstrap-ticket');
    expect(successor.entrypointPath).toBe('supabase/functions/widget-bootstrap-ticket/index.ts');
    expect(successor.deployedEntrypointName).toBe(expectedDeployedFiles[0]);
    expect(successor.verifyJwt).toBe(false);
    expect(successor.deploymentMode).toBe('direct-supabase-mcp-explicit-files');
    const files = successor.files as Array<{ path: string; deployedName: string; sha256: string }>;
    expect(files).toHaveLength(5);
    expect(files.map(file => [file.path, file.sha256.toLowerCase()])).toEqual(expectedCurrentFiles);
    expect(files.map(file => file.deployedName)).toEqual(expectedDeployedFiles);

    const closure = new Set<string>([successor.entrypointPath]);
    const queue = [successor.entrypointPath];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      for (const spec of relativeImports(file)) {
        const resolved = resolveRelative(file, spec);
        if (!closure.has(resolved)) {
          closure.add(resolved);
          queue.push(resolved);
        }
      }
    }
    expect([...closure].sort()).toEqual(files.map(file => file.path).sort());
    for (const file of files) {
      expect(gitObjectSha256(successorGitSha, file.path)).toBe(file.sha256.toLowerCase());
    }
  });

  it('declares no migration and binds the v2 rollback boundary without claiming production proof', () => {
    expect(manifest.migration).toMatchObject({
      required: false,
      appliedByThisRelease: false,
      migrations: [],
    });
    expect(manifest.migration.reason).toContain('wire format');
    expect(manifest.productionState).toEqual({
      candidateDeployed: false,
      candidateVersion: null,
      requiresMigration: false,
      expectedRollbackVersion: 2,
      expectedRollbackEzbrSha256: expectedV2EzbrSha256,
    });

    const previous = manifest.predecessor.widgetBootstrapTicket;
    expect(previous).toEqual({
      slug: 'widget-bootstrap-ticket',
      functionId: '961ca4bf-0cad-4db9-8071-ad2628d58526',
      activeVersion: 2,
      verifyJwt: false,
      ezbrSha256: expectedV2EzbrSha256,
      sourceRootSha256: expectedHistoricalTicketSha256,
      sourceGitSha: manifest.predecessor.reviewHeadGitSha,
    });
    expect(manifest.rollback).toMatchObject({
      strategy: 'activate-captured-v2-or-redeploy-v2-preimage',
      expectedVersion: 2,
      expectedStatus: 'ACTIVE',
      verifyJwt: false,
      expectedEzbrSha256: expectedV2EzbrSha256,
      expectedSourceRootSha256: expectedHistoricalTicketSha256,
      sourceGitSha: manifest.predecessor.reviewHeadGitSha,
      requiresDatabaseRollback: false,
    });
    expect(manifest.rollback.evidence).toMatchObject({
      path: 'D:/Tools/artemis-local/widget-ticket-observability-20261216/rollback-v2-direct.json',
      sha256: expectedRollbackEvidenceSha256,
      functionId: previous.functionId,
      version: 2,
      verifyJwt: false,
      ezbrSha256: expectedV2EzbrSha256,
    });
    expect([...manifest.rollback.evidence.deployedFileNames].sort()).toEqual([...expectedDeployedFiles].sort());
    expect(manifest.productionProof).toBe(false);
    expect(manifest.productionWrites).toBe(0);
  });
});
