import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CliError,
  convertSingle,
  diagnoseSpawnError,
  extractPythonCodeCells,
  runBatch,
  runDoctor,
} from './Markitdown';

const CLI_PATH = resolve(import.meta.dir, 'Markitdown.ts');

let tempRoot = '';
let fakeBin = '';

function createFakeMarkitdown(dir: string, scriptBody: string): string {
  const binPath = join(dir, 'markitdown');
  writeFileSync(binPath, `#!/usr/bin/env bun\n${scriptBody}\n`, 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

const DEFAULT_FAKE_SCRIPT = `
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('markitdown 0.1.2');
  process.exit(0);
}
if (args.includes('--list-plugins')) {
  console.log('Installed plugins:\\n  sample-plugin');
  process.exit(0);
}
const target = args.at(-1) ?? '';
if (target.endsWith('empty.pdf')) {
  process.stdout.write('   \\n');
  process.exit(0);
}
if (target.endsWith('.ipynb')) {
  console.log('# Notebook\\n\\n\`\`\`python\\nx = 1 + 1\\nprint(x)\\n\`\`\`\\n\\n\`\`\`python\\ny = x * 2\\n\`\`\`');
  process.exit(0);
}
if (target.endsWith('.csv')) {
  console.log('| name | role |\\n| --- | --- |\\n| alice | eng |');
  process.exit(0);
}
const content = target ? readFileSync(target, 'utf8') : '';
console.log('# Converted\\n\\n' + content.trim());
`;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'markitdown-skill-test-'));
  fakeBin = createFakeMarkitdown(tempRoot, DEFAULT_FAKE_SCRIPT);
});

afterEach(() => {
  if (tempRoot && existsSync(tempRoot)) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe('Markitdown CLI tool', () => {
  test('diagnoseSpawnError identifies magika dotenv permission trap', () => {
    const err = "PermissionError: [Errno 13] Permission denied: '/path/to/.env'";
    const hint = diagnoseSpawnError(err);
    expect(hint).toContain('magika');
    expect(hint).toContain('.env');
  });

  test('runDoctor reports version and plugins for working binary', () => {
    const report = runDoctor(fakeBin);
    expect(report.ok).toBe(true);
    expect(report.markitdown.found).toBe(true);
    expect(report.markitdown.version).toBe('markitdown 0.1.2');
    expect(report.plugins).toEqual(['sample-plugin']);
  });

  test('runDoctor reports missing binary cleanly', () => {
    const report = runDoctor(join(tempRoot, 'missing-bin'));
    expect(report.ok).toBe(false);
    expect(report.markitdown.found).toBe(false);
    expect(report.hints.length).toBeGreaterThan(0);
  });

  test('convertSingle writes output and blocks overwrite unless --overwrite', () => {
    const src = join(tempRoot, 'notes.csv');
    const out = join(tempRoot, 'notes.md');
    writeFileSync(src, 'name,role\nalice,eng\n', 'utf8');

    const first = convertSingle({ target: src, output: out, bin: fakeBin });
    expect(first.ok).toBe(true);
    expect(first.outputPath).toBe(out);
    expect(readFileSync(out, 'utf8')).toContain('| alice | eng |');

    expect(() => convertSingle({ target: src, output: out, bin: fakeBin })).toThrow(CliError);
    try {
      convertSingle({ target: src, output: out, bin: fakeBin });
    } catch (err) {
      expect((err as CliError).exitCode).toBe(3);
    }

    const second = convertSingle({ target: src, output: out, overwrite: true, bin: fakeBin });
    expect(second.ok).toBe(true);
  });

  test('convertSingle extracts Python cells with --code-only and warns on empty PDF', () => {
    const nb = join(tempRoot, 'demo.ipynb');
    writeFileSync(nb, '{}', 'utf8');
    const nbRes = convertSingle({ target: nb, codeOnly: true, bin: fakeBin });
    expect(nbRes.markdown).toContain('# Cell 1');
    expect(nbRes.markdown).toContain('x = 1 + 1');
    expect(nbRes.markdown).toContain('# Cell 2');

    const pdf = join(tempRoot, 'empty.pdf');
    writeFileSync(pdf, '%PDF-1.4', 'utf8');
    const pdfRes = convertSingle({ target: pdf, bin: fakeBin });
    expect(pdfRes.warnings.some(w => /image-only/i.test(w))).toBe(true);
  });

  test('convertSingle rejects credentialed URLs and stdin without -x', () => {
    expect(() => convertSingle({ target: 'https://user:secret@example.com/a.pdf', bin: fakeBin })).toThrow(CliError);
    expect(() => convertSingle({ target: '-', bin: fakeBin })).toThrow(CliError);
  });

  test('extractPythonCodeCells formats code cells cleanly', () => {
    const extracted = extractPythonCodeCells('```python\na = 1\n```\n');
    expect(extracted).toBe('# Cell 1\na = 1');
  });

  test('runBatch supports --dry-run, spaces in filenames, recursive paths, and skip/overwrite', async () => {
    const inDir = join(tempRoot, 'in');
    const subDir = join(inDir, 'nested');
    const outDir = join(tempRoot, 'out');
    mkdirSync(subDir, { recursive: true });

    writeFileSync(join(inDir, 'my report.html'), '<p>Top</p>', 'utf8');
    writeFileSync(join(subDir, 'my report.html'), '<p>Nested</p>', 'utf8');
    writeFileSync(join(inDir, 'ignored.md'), '# Already markdown', 'utf8');

    const dry = await runBatch({ inputDir: inDir, outputDir: outDir, recursive: true, dryRun: true, bin: fakeBin });
    expect(dry.total).toBe(2);
    expect(dry.items.every(i => i.status === 'planned')).toBe(true);
    expect(existsSync(join(outDir, 'my report.md'))).toBe(false);

    const run1 = await runBatch({ inputDir: inDir, outputDir: outDir, recursive: true, jobs: 2, bin: fakeBin });
    expect(run1.ok).toBe(true);
    expect(run1.converted).toBe(2);
    expect(readFileSync(join(outDir, 'my report.md'), 'utf8')).toContain('<p>Top</p>');
    expect(readFileSync(join(outDir, 'nested', 'my report.md'), 'utf8')).toContain('<p>Nested</p>');

    const run2 = await runBatch({ inputDir: inDir, outputDir: outDir, recursive: true, bin: fakeBin });
    expect(run2.skipped).toBe(2);
    expect(run2.converted).toBe(0);

    const run3 = await runBatch({ inputDir: inDir, outputDir: outDir, recursive: true, overwrite: true, bin: fakeBin });
    expect(run3.converted).toBe(2);
  });

  test('CLI entrypoint --help and batch --dry-run --json work end-to-end', () => {
    const helpProc = Bun.spawnSync(['bun', CLI_PATH, '--help'], { stdout: 'pipe', stderr: 'pipe' });
    expect(helpProc.exitCode).toBe(0);
    expect(helpProc.stdout.toString('utf8')).toContain('Markitdown');

    const inDir = join(tempRoot, 'cli-in');
    const outDir = join(tempRoot, 'cli-out');
    mkdirSync(inDir, { recursive: true });
    writeFileSync(join(inDir, 'sample.csv'), 'a,b\n1,2\n', 'utf8');

    const batchProc = Bun.spawnSync(['bun', CLI_PATH, 'batch', inDir, outDir, '--dry-run', '--json'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(batchProc.exitCode).toBe(0);
    const parsed = JSON.parse(batchProc.stdout.toString('utf8'));
    expect(parsed.dryRun).toBe(true);
    expect(parsed.total).toBe(1);
    expect(parsed.items[0].status).toBe('planned');
  });
});
