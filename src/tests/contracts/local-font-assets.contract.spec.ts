import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
const fontUrls = (source: string) => [...source.matchAll(/url\(['"]?(\/fonts\/[^)'"\s]+\.woff2)['"]?\)/g)]
  .map(match => match[1]);

describe('same-origin font availability', () => {
  it('retains every glyph subset as a valid local WOFF2 instead of relying on a CDN', () => {
    const startup = read('public/fonts/lxgw-wenkai-screen.css');
    const supplement = read('public/fonts/lxgw-wenkai-screen-supplement.css');
    const inline = read('index.html');
    expect(supplement.match(/@font-face/g)).toHaveLength(83);
    expect(supplement).not.toMatch(/https?:|@import/i);
    const paths = [...new Set([...fontUrls(startup), ...fontUrls(supplement), ...fontUrls(inline)])];
    expect(paths).toHaveLength(97);
    for (const url of paths) {
      const bytes = fs.readFileSync(path.join(process.cwd(), 'public', url));
      expect(bytes.subarray(0, 4).toString('ascii'), url).toBe('wOF2');
      expect(bytes.length, url).toBeGreaterThan(1000);
    }
  });

  it('keeps fonts in the lazy offline asset group rather than adding startup prefetch', () => {
    const sw = JSON.parse(read('ngsw-config.json')) as {
      assetGroups: Array<{ name: string; installMode: string; updateMode?: string; resources: { files?: string[] } }>;
    };
    const fonts = sw.assetGroups.find(group => group.name === 'local-fonts');
    expect(fonts).toMatchObject({ installMode: 'lazy', updateMode: 'lazy' });
    expect(fonts?.resources.files).toContain('/fonts/**');
    for (const group of sw.assetGroups.filter(group => group.installMode === 'prefetch')) {
      expect(group.resources.files?.some(pattern => pattern.startsWith('/fonts/'))).not.toBe(true);
    }
  });
});
