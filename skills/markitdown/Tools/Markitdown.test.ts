import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CliError,
  convertSingle,
  countLines,
  diagnoseSpawnError,
  extractNotebookCodeCells,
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
if (target.includes('empty.pdf')) {
  process.stdout.write('   \\n');
  process.exit(0);
}
if (target.includes('slow')) {
  await Bun.sleep(120);
}
if (target.includes('hang')) {
  await Bun.sleep(5000);
}
if (target.includes('.ipynb')) {
  console.log('# Notebook\\n\\n\`\`\`python\\nx = 1 + 1\\nprint(x)\\n\`\`\`');
  process.exit(0);
}
if (target.endsWith('.csv')) {
  console.log('| name | role |\\n| --- | --- |\\n| alice | eng |');
  process.exit(0);
}
const content = target && !target.startsWith('http') ? readFileSync(target, 'utf8') : target;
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

  test('countLines handles empty string, trailing newline, and multi-line text accurately', () => {
    expect(countLines('')).toBe(0);
    expect(countLines('\n')).toBe(1);
    expect(countLines('a\nb\n')).toBe(2);
    expect(countLines('a\nb')).toBe(2);
  });

  test('runDoctor reports version and plugins, and surfaces --list-plugins failures', async () => {
    const report = await runDoctor(fakeBin);
    expect(report.ok).toBe(true);
    expect(report.markitdown.found).toBe(true);
    expect(report.markitdown.version).toBe('markitdown 0.1.2');
    expect(report.plugins).toEqual(['sample-plugin']);

    const brokenDir = join(tempRoot, 'broken-plugins');
    mkdirSync(brokenDir, { recursive: true });
    const brokenPluginsBin = createFakeMarkitdown(
      brokenDir,
      `
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('0.1.2'); process.exit(0); }
if (args.includes('--list-plugins')) { console.error('plugin load error'); process.exit(2); }
`,
    );
    const pluginFailReport = await runDoctor(brokenPluginsBin);
    expect(pluginFailReport.ok).toBe(true);
    expect(pluginFailReport.hints.some(h => h.includes('--list-plugins failed'))).toBe(true);
  });

  test('runDoctor reports missing binary cleanly', async () => {
    const report = await runDoctor(join(tempRoot, 'missing-bin'));
    expect(report.ok).toBe(false);
    expect(report.markitdown.found).toBe(false);
    expect(report.hints.length).toBeGreaterThan(0);
  });

  test('convertSingle writes atomically, blocks overwrite unless --overwrite, and refuses symlinks', async () => {
    const src = join(tempRoot, 'notes.csv');
    const out = join(tempRoot, 'notes.md');
    writeFileSync(src, 'name,role\nalice,eng\n', 'utf8');

    const first = await convertSingle({ target: src, output: out, bin: fakeBin });
    expect(first.ok).toBe(true);
    expect(first.outputPath).toBe(out);
    expect(first.lines).toBe(3);
    expect(readFileSync(out, 'utf8')).toContain('| alice | eng |');

    await expect(convertSingle({ target: src, output: out, bin: fakeBin })).rejects.toMatchObject({
      exitCode: 3,
    });

    const second = await convertSingle({ target: src, output: out, overwrite: true, bin: fakeBin });
    expect(second.ok).toBe(true);

    const secretTarget = join(tempRoot, 'target.txt');
    const symlinkOut = join(tempRoot, 'link.md');
    writeFileSync(secretTarget, 'do-not-touch', 'utf8');
    symlinkSync(secretTarget, symlinkOut);
    await expect(
      convertSingle({ target: src, output: symlinkOut, overwrite: true, bin: fakeBin }),
    ).rejects.toMatchObject({ exitCode: 3 });
    expect(readFileSync(secretTarget, 'utf8')).toBe('do-not-touch');
  });

  test('convertSingle extracts only code cells from local .ipynb, ignoring markdown python fences', async () => {
    const nb = join(tempRoot, 'demo.ipynb');
    const notebookPayload = {
      cells: [
        { cell_type: 'markdown', source: ['# Title\n\n```python\nnot_a_code_cell = True\n```'] },
        { cell_type: 'code', source: ['x = 1 + 1\n', 'print(x)\n'] },
        { cell_type: 'code', source: 'y = x * 2' },
      ],
    };
    writeFileSync(nb, JSON.stringify(notebookPayload), 'utf8');

    const nbRes = await convertSingle({ target: nb, codeOnly: true, bin: fakeBin });
    expect(nbRes.markdown).toContain('# Cell 1\nx = 1 + 1');
    expect(nbRes.markdown).toContain('# Cell 2\ny = x * 2');
    expect(nbRes.markdown).not.toContain('not_a_code_cell');

    const pdf = join(tempRoot, 'empty.pdf');
    writeFileSync(pdf, '%PDF-1.4', 'utf8');
    const pdfRes = await convertSingle({ target: pdf, bin: fakeBin });
    expect(pdfRes.warnings.some(w => /image-only/i.test(w))).toBe(true);

    const urlPdf = await convertSingle({ target: 'https://example.com/empty.pdf?download=1', bin: fakeBin });
    expect(urlPdf.warnings.some(w => /image-only/i.test(w))).toBe(true);
  });

  test('convertSingle rejects credentialed URLs, metadata hosts, non-HTTPS docintel, and stdin without -x', async () => {
    await expect(convertSingle({ target: 'https://user:secret@example.com/a.pdf', bin: fakeBin })).rejects.toThrow(CliError);
    await expect(convertSingle({ target: 'http://169.254.169.254/latest/meta-data/', bin: fakeBin })).rejects.toThrow(CliError);
    await expect(convertSingle({ target: '-', bin: fakeBin })).rejects.toThrow(CliError);

    const doc = join(tempRoot, 'doc.pdf');
    writeFileSync(doc, '%PDF', 'utf8');
    await expect(
      convertSingle({ target: doc, docintel: true, endpoint: 'http://insecure.example.com', bin: fakeBin }),
    ).rejects.toMatchObject({ exitCode: 2 });
  });

  test('convertSingle enforces subprocess timeout', async () => {
    const hang = join(tempRoot, 'hang.txt');
    writeFileSync(hang, 'hello', 'utf8');
    await expect(
      convertSingle({ target: hang, timeoutMs: 80, bin: fakeBin }),
    ).rejects.toThrow(/timed out/i);
  });

  test('extractNotebookCodeCells and extractPythonCodeCells format code cells cleanly', () => {
    expect(extractPythonCodeCells('```python\na = 1\n```\n')).toBe('# Cell 1\na = 1');
    const nbJson = JSON.stringify({
      cells: [
        { cell_type: 'markdown', source: '```python\nignored = 1\n```' },
        { cell_type: 'code', source: ['a = 1\n'] },
      ],
    });
    expect(extractNotebookCodeCells(nbJson)).toBe('# Cell 1\na = 1');
  });

  test('runBatch handles mixed --code-only, same-basename collisions, recursive spaces, dry-run, and parallel jobs', async () => {
    const inDir = join(tempRoot, 'in');
    const subDir = join(inDir, 'nested');
    const outDir = join(tempRoot, 'out');
    mkdirSync(subDir, { recursive: true });

    writeFileSync(join(inDir, 'my report.html'), '<p>Top</p>', 'utf8');
    writeFileSync(join(inDir, 'my report.csv'), 'a,b\n1,2\n', 'utf8');
    writeFileSync(join(subDir, 'my report.html'), '<p>Nested</p>', 'utf8');
    writeFileSync(
      join(inDir, 'nb.ipynb'),
      JSON.stringify({ cells: [{ cell_type: 'code', source: 'z = 42' }] }),
      'utf8',
    );
    writeFileSync(join(inDir, 'ignored.md'), '# Already markdown', 'utf8');

    const dry = await runBatch({ inputDir: inDir, outputDir: outDir, recursive: true, dryRun: true, codeOnly: true, bin: fakeBin });
    expect(dry.total).toBe(4);
    expect(dry.items.every(i => i.status === 'planned')).toBe(true);
    expect(dry.items.some(i => i.destination.endsWith('my report.html.md'))).toBe(true);
    expect(dry.items.some(i => i.destination.endsWith('my report.csv.md'))).toBe(true);
    expect(dry.items.some(i => i.destination.endsWith('nb.py'))).toBe(true);

    const run1 = await runBatch({ inputDir: inDir, outputDir: outDir, recursive: true, jobs: 4, codeOnly: true, bin: fakeBin });
    expect(run1.ok).toBe(true);
    expect(run1.converted).toBe(4);
    expect(run1.failed).toBe(0);
    expect(readFileSync(join(outDir, 'my report.html.md'), 'utf8')).toContain('<p>Top</p>');
    expect(readFileSync(join(outDir, 'my report.csv.md'), 'utf8')).toContain('| alice | eng |');
    expect(readFileSync(join(outDir, 'nested', 'my report.md'), 'utf8')).toContain('<p>Nested</p>');
    expect(readFileSync(join(outDir, 'nb.py'), 'utf8')).toBe('# Cell 1\nz = 42');

    const run2 = await runBatch({ inputDir: inDir, outputDir: outDir, recursive: true, codeOnly: true, bin: fakeBin });
    expect(run2.skipped).toBe(4);
    expect(run2.converted).toBe(0);

    const run3 = await runBatch({ inputDir: inDir, outputDir: outDir, recursive: true, codeOnly: true, overwrite: true, bin: fakeBin });
    expect(run3.converted).toBe(4);
  });

  test('runBatch executes jobs concurrently rather than serially', async () => {
    const inDir = join(tempRoot, 'parallel-in');
    const outDir = join(tempRoot, 'parallel-out');
    mkdirSync(inDir, { recursive: true });
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(inDir, `slow-${i}.txt`), `doc ${i}`, 'utf8');
    }
    const start = Date.now();
    const res = await runBatch({ inputDir: inDir, outputDir: outDir, jobs: 4, bin: fakeBin });
    const elapsed = Date.now() - start;
    expect(res.converted).toBe(4);
    // 4 x 120ms serial = 480ms+; parallel across 4 workers completes well under 380ms
    expect(elapsed).toBeLessThan(380);
  });

  test('runBatch records unreadable nested directory as failed item instead of throwing', async () => {
    const inDir = join(tempRoot, 'unreadable-in');
    const locked = join(inDir, 'locked');
    const outDir = join(tempRoot, 'unreadable-out');
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(inDir, 'ok.txt'), 'ok', 'utf8');
    chmodSync(locked, 0o000);
    try {
      const res = await runBatch({ inputDir: inDir, outputDir: outDir, recursive: true, dryRun: true, bin: fakeBin });
      expect(res.ok).toBe(false);
      expect(res.failed).toBe(1);
      expect(res.items.some(i => i.status === 'planned' && i.source.endsWith('ok.txt'))).toBe(true);
      expect(res.items.some(i => i.status === 'failed' && i.source === locked)).toBe(true);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  test('CLI entrypoint validates flags, prints dry-run mappings, and emits JSON', () => {
    const helpProc = Bun.spawnSync(['bun', CLI_PATH, '--help'], { stdout: 'pipe', stderr: 'pipe' });
    expect(helpProc.exitCode).toBe(0);
    expect(helpProc.stdout.toString('utf8')).toContain('Markitdown');

    const badFlag = Bun.spawnSync(['bun', CLI_PATH, 'convert', '-z', 'file.txt'], { stdout: 'pipe', stderr: 'pipe' });
    expect(badFlag.exitCode).toBe(2);
    expect(badFlag.stderr.toString('utf8')).toContain('Unknown flag');

    const badLimit = Bun.spawnSync(['bun', CLI_PATH, 'convert', 'file.txt', '--max-inline-lines', 'abc'], { stdout: 'pipe', stderr: 'pipe' });
    expect(badLimit.exitCode).toBe(2);

    const badDoctor = Bun.spawnSync(['bun', CLI_PATH, 'doctor', '--bogus'], { stdout: 'pipe', stderr: 'pipe' });
    expect(badDoctor.exitCode).toBe(2);

    const inDir = join(tempRoot, 'cli-in');
    const outDir = join(tempRoot, 'cli-out');
    mkdirSync(inDir, { recursive: true });
    writeFileSync(join(inDir, 'sample.csv'), 'a,b\n1,2\n', 'utf8');

    const dryHuman = Bun.spawnSync(['bun', CLI_PATH, 'batch', inDir, outDir, '--dry-run'], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(dryHuman.exitCode).toBe(0);
    expect(dryHuman.stdout.toString('utf8')).toContain('PLANNED');
    expect(dryHuman.stdout.toString('utf8')).toContain('sample.csv');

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
