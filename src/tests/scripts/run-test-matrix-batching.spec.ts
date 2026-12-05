import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
const matrix = createRequire(import.meta.url)('../../../scripts/run-test-matrix.cjs');
describe('matrix subprocess-heavy batching', () => {
  it('bounds tooling batches without dropping, reordering or duplicating files', () => {
    const files = Array.from({ length: 121 }, (_, i) => 'src/tests/scripts/fixture-' + i + '.spec.ts');
    const batches = matrix.splitVitestSegmentFiles(files);
    expect(batches.map((batch: string[]) => batch.length)).toEqual([24, 24, 24, 24, 24, 1]);
    expect(batches.flat()).toEqual(files);
  });
  it('keeps the existing command-line bound for normal tests and handles empty input', () => {
    const files = Array.from({ length: 121 }, (_, i) => 'src/services/fixture-' + i + '.spec.ts');
    expect(matrix.splitVitestSegmentFiles(files).map((batch: string[]) => batch.length)).toEqual([120, 1]);
    expect(matrix.splitVitestSegmentFiles([])).toEqual([]);
  });
  it('applies the smaller bound to mixed batches without widening timeouts', () => {
    const files = ['src/tests/scripts/tool.spec.ts', ...Array.from({ length: 40 }, (_, i) => 'src/utils/f-' + i + '.spec.ts')];
    expect(matrix.splitVitestSegmentFiles(files).map((batch: string[]) => batch.length)).toEqual([24, 17]);
    expect(matrix.splitVitestSegmentFiles(files).flat()).toEqual(files);
  });
});
