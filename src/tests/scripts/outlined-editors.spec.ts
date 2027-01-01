// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const appRoot = resolve(process.cwd(), 'src/app');
const sharedFieldHosts = new Set([
  'shared/modals/new-project-modal.component.ts',
  'shared/modals/login-modal.component.ts',
  'shared/components/reset-password.component.ts',
  'shared/modals/settings-modal-siyuan.component.html',
]);

describe('outlined editing coverage', () => {
  it('accounts for every production native text, number and select editor', () => {
    const missing: string[] = [];
    let editorCount = 0;
    const files = readdirSync(appRoot, { recursive: true }) as string[];
    for (const name of files) {
      const path = name.replaceAll(String.fromCharCode(92), '/');
      if (path.startsWith('dev-preview/')) continue;
      if (!path.endsWith('.component.ts') && !path.endsWith('.component.html')) continue;
      // This emergency export surface displays read-only recovery data.
      if (path === 'shared/modals/storage-escape-modal.component.ts') continue;
      const source = readFileSync(resolve(appRoot, name), 'utf8').replace(/<!--[^]*?-->/g, '');
      for (const match of source.matchAll(/<(input|textarea|select)[^>]*>/g)) {
        const tag = match[0];
        const type = tag.match(/type=["']([^"']+)["']/)?.[1] ?? 'text';
        if (type === 'search' && !tag.includes('nf-search-field')) missing.push(path + ' search');
        if (['checkbox', 'radio', 'range', 'file', 'hidden', 'search', 'button', 'submit'].includes(type)) continue;
        if (tag.includes(' readonly')) continue;
        editorCount += 1;
        if (tag.includes('nf-outlined-') || sharedFieldHosts.has(path)) continue;
        const line = source.slice(0, match.index).split(String.fromCharCode(10)).length;
        missing.push(path + ':' + line);
      }
    }
    expect(editorCount).toBeGreaterThan(30);
    expect(missing, 'Editable fields missing contextual outlined styling').toEqual([]);
  });

  it('keeps the shared focus, invalid, disabled and mobile states available', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8');
    const textEditorCss = readFileSync(
      resolve(process.cwd(), 'src/app/features/text/components/text-task-editor.component.css'),
      'utf8',
    );
    expect(css).toContain('--nf-field-selection: color-mix');
    expect(css).toContain('caret-color: var(--nf-field-accent)');
    expect(css).toContain('@media (forced-colors: active)');
    expect(css).toContain('max(16px, 1rem, var(--nf-field-font-size, 1rem))');
    expect(css).toContain('.nf-outlined-field:focus-within');
    expect(css).toContain('--nf-field-focus: #5265d9');
    expect(css).toContain('--nf-field-focus: #8190ff');
    expect(css).toContain('.nf-outlined-field--compact');
    expect(css).toContain('[aria-invalid="true"]');
    expect(css).toContain('.nf-outlined-field:has(:disabled)');
    expect(css).toContain('@media (pointer: coarse)');
    expect(css).toContain('min-height: max(44px, 2.75rem, var(--nf-field-min-height, 0px))');
    expect(css).toContain('font-family: inherit !important');
    expect(css).not.toContain('resize: vertical');
    expect(css).toContain('height: var(--nf-field-control-height, var(--nf-field-min-height, 2.625rem))');
    expect(css).toContain('--nf-field-min-height: 2.125rem');
    expect(textEditorCss).toContain('--nf-field-font-size: 1rem');
    expect(textEditorCss).toContain('font-size: 1rem;');
    expect(textEditorCss).toContain('width: 3.5rem;');
  });
});
