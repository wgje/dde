import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
const read = (file: string) => readFileSync(path.join(process.cwd(), file), 'utf8');
describe('development preview production import boundary', () => {
  it('replaces all three production import edges at compilation, not runtime flags', () => {
    const config = JSON.parse(read('angular.json'));
    const production = config.projects.app.architect.build.configurations.production;
    const base = 'src/app/dev-preview/';
    for (const [source, target] of [['demo-preview-routes.ts', 'demo-preview-routes.production.ts'], ['demo-preview-bootstrap.ts', 'demo-preview-bootstrap.production.ts'], ['demo-preview-panel.component.ts', 'demo-preview-panel.production.ts']]) {
      expect(production.fileReplacements).toContainEqual({ replace: base + source, with: base + target });
      const replacement = read(base + target);
      expect(replacement).not.toMatch(/import\s*\(|from ['"]\./);
    }
    expect(config.projects.app.architect.build.configurations.development.fileReplacements).not.toContainEqual(expect.objectContaining({ replace: base + 'demo-preview-routes.ts' }));
  });
  it('keeps the isolated preview composition independent of application route guards', () => {
    expect(read('src/app/dev-preview/demo-preview-bootstrap.ts')).toContain("from './demo-preview-routes'");
    expect(read('src/app/dev-preview/demo-preview-bootstrap.ts')).not.toContain("from '../../app.routes'");
    expect(read('src/app.routes.ts')).not.toContain("import('./app/dev-preview/demo-preview-page.component')");
    expect(read('src/app/dev-preview/demo-preview-routes.ts')).toContain("import('./demo-preview-page.component')");
  });
});
