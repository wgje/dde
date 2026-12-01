import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const configPath = path.resolve(__dirname, '../../../scripts/codegraph-codex-config.cjs');
const source = fs.readFileSync(configPath, 'utf8');
const localRequire = createRequire(configPath);

function nodeCommandReader(pathApi: typeof path.posix) {
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports, process,
    __filename: configPath, __dirname: path.dirname(configPath),
    require: (name: string) => name === 'node:path' ? pathApi : localRequire(name),
  }, { filename: configPath });
  return (module.exports as { isNodeCommand(command: unknown): boolean }).isNodeCommand;
}

describe.each([
  { platform: 'POSIX', pathApi: path.posix },
  { platform: 'Windows', pathApi: path.win32 },
])('Node command identity observed from $platform', ({ pathApi }) => {
  it('recognizes Node names in native paths and recorded Windows paths', () => {
    const isNodeCommand = nodeCommandReader(pathApi);
    for (const command of ['node', 'node.exe', '/usr/local/bin/node',
      "C:\\Program Files\\nodejs\\node.exe", "C:\\nvm4w\\nodejs\\NODE.EXE"]) {
      expect(isNodeCommand(command), command).toBe(true);
    }
  });

  it('rejects unrelated executables and command strings', () => {
    const isNodeCommand = nodeCommandReader(pathApi);
    for (const command of [undefined, '', 'node-wrapper.exe', '/usr/bin/nodejs',
      "C:\\tools\\run-node.exe", 'node --version']) {
      expect(isNodeCommand(command), String(command)).toBe(false);
    }
  });
});
