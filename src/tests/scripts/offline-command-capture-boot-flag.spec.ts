import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('production offline command capture boot flag', () => {
  it('keeps the command-envelope sync path enabled in the launch manifest', () => {
    const indexHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
    expect(indexHtml).toMatch(/OFFLINE_COMMAND_CAPTURE_V1\s*:\s*true/);
  });
});
