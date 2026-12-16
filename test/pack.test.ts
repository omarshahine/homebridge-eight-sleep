import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('packs the plugin entry point from a checkout without dist', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'plugin-pack-'));
  try {
    for (const path of ['package.json', 'tsconfig.json', 'src']) {
      cpSync(resolve(path), join(fixture, path), { recursive: true });
    }
    symlinkSync(resolve('node_modules'), join(fixture, 'node_modules'), 'dir');
    const output = execFileSync('npm', ['pack', '--dry-run', '--json'], {
      cwd: fixture,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const packed = JSON.parse(output) as { files: { path: string }[] }[];
    expect(packed[0].files.some(file => file.path === 'dist/index.js')).toBe(true);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}, 30_000);
