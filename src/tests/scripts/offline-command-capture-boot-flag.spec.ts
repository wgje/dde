import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('offline command rollout', () => {
  it('keeps automatic dual delivery off while legacy queues still own project and task writes', () => {
    const source = (file: string) => fs.readFileSync(path.resolve(process.cwd(), file), 'utf8');
    const shared = source('index.html').split('<!-- LAUNCH_SHARED_BOOT_FLAGS_START -->')[1]
      ?.split('<!-- LAUNCH_SHARED_BOOT_FLAGS_END -->')[0];
    expect(shared).toMatch(/__NANOFLOW_BOOT_FLAGS__/);
    expect(shared).not.toMatch(/OFFLINE_COMMAND_CAPTURE_V1\s*:\s*true/);
    expect(source('main.ts')).toContain("readBootFlag('OFFLINE_COMMAND_CAPTURE_V1', false)");
    expect(source('src/config/feature-flags.config.ts'))
      .toContain("readRuntimeBooleanFlag('OFFLINE_COMMAND_CAPTURE_V1', false)");
  });
});
