import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { angularComponentInlinePlugin } from '../../../vitest-angular-inline.plugin';

const plugin = angularComponentInlinePlugin();
const transform = plugin.transform as unknown as (
  code: string,
  id: string,
) => { code: string } | undefined;

let dir: string | undefined;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('vitest Angular component inline plugin', () => {
  it('merges styleUrls before inline styles instead of creating a duplicate key', () => {
    dir = mkdtempSync(join(tmpdir(), 'nf-inline-styles-'));
    writeFileSync(join(dir, 'shared.css'), '.shared { color: red; }');
    writeFileSync(join(dir, 'local.css'), '.local { color: blue; }');
    const source = [
      '@Component({',
      "  styleUrls: ['./shared.css', './local.css'],",
      "  template: '<div></div>',",
      '  styles: [`.inline { color: green; }`],',
      '})',
      'export class Probe {}',
    ].join('\n');

    const output = transform(source, join(dir, 'probe.component.ts'))!.code;

    expect(output.match(/styles\s*:\s*\[/g)).toHaveLength(1);
    expect(output).not.toContain('styleUrls');
    expect(output).toContain('.shared { color: red; }');
    expect(output).toContain('.local { color: blue; }');
    expect(output).toContain('.inline { color: green; }');
    expect(output.indexOf('.shared')).toBeLessThan(output.indexOf('.inline'));
  });

  it('replaces styleUrl with one styles array when the component has no inline styles', () => {
    dir = mkdtempSync(join(tmpdir(), 'nf-inline-styleurl-'));
    writeFileSync(join(dir, 'only.css'), '.only { display: block; }');
    const source = [
      '@Component({',
      "  styleUrl: './only.css',",
      "  template: '<div></div>',",
      '})',
      'export class Probe {}',
    ].join('\n');

    const output = transform(source, join(dir, 'probe.component.ts'))!.code;

    expect(output.match(/styles\s*:\s*\[/g)).toHaveLength(1);
    expect(output).not.toContain('styleUrl');
    expect(output).toContain('.only { display: block; }');
  });
});
