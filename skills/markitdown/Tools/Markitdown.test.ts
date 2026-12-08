import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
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
  type FetchFn,
  type LookupFn,
  runBatch,
  runDoctor,
} from './Markitdown';

const CLI_PATH = resolve(import.meta.dir, 'Markitdown.ts');

let tempRoot = '';
let fakeBin = '';

const publicLookup: LookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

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
const extIdx = args.indexOf('-x');
const extHint = extIdx >= 0 ? args[extIdx + 1] : '';
const isStdinMode = target === extHint || !args.some(a => a && !a.startsWith('-') && a !== extHint);
const stdinData = isStdinMode ? readFileSync(0, 'utf8') : '';

if (target.includes('empty.pdf') || (extHint === '.pdf' && stdinData.includes('EMPTY_PDF'))) {
  process.stdout.write('   \\n');
  process.exit(0);
}
if (target.includes('huge.txt')) {
  process.stdout.write('A'.repeat(300_000) + '\\n');
  process.exit(0);
}
if (target.includes('leak-pipe')) {
  // Spawn a detached child holding stdout open to verify timeout does not wait on pipe EOF.
  Bun.spawn(['bun', '-e', 'await Bun.sleep(4000)'], { stdout: 'inherit', stderr: 'inherit' });
  await Bun.sleep(4000);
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
const content = isStdinMode ? stdinData : (target && !target.startsWith('http') ? readFileSync(target, 'utf8') : target);
console.log('# Converted\\n\\n' + content.trim());
`;

function createFakeMarkitdown(dir: string, scriptBody: string): string {
  const binPath = join(dir, 'markitdown');
  writeFileSync(binPath, `#!/usr/bin/env bun\n${scriptBody}\n`, 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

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

  test('runDoctor reports version, plugins, --list-plugins failures, missing binary, and non-executable binary', async () => {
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

    const missing = await runDoctor(join(tempRoot, 'missing-bin'));
    expect(missing.ok).toBe(false);
    expect(missing.markitdown.found).toBe(false);

    const nonExec = join(tempRoot, 'non-exec-markitdown');
    writeFileSync(nonExec, '#!/bin/sh\necho hi\n', 'utf8');
    chmodSync(nonExec, 0o644);
    const nonExecReport = await runDoctor(nonExec);
    expect(nonExecReport.ok).toBe(false);
    expect(nonExecReport.markitdown.found).toBe(true);
    expect(nonExecReport.markitdown.error).toBeTruthy();
  });

  test('convertSingle writes atomically, preserves private permissions on overwrite, blocks overwrite unless --overwrite, and refuses symlinks', async () => {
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

    chmodSync(out, 0o600);
    const second = await convertSingle({ target: src, output: out, overwrite: true, bin: fakeBin });
    expect(second.ok).toBe(true);
    expect(statSync(out).mode & 0o777).toBe(0o600);

    const secretTarget = join(tempRoot, 'target.txt');
    const symlinkOut = join(tempRoot, 'link.md');
    writeFileSync(secretTarget, 'do-not-touch', 'utf8');
    symlinkSync(secretTarget, symlinkOut);
    await expect(
      convertSingle({ target: src, output: symlinkOut, overwrite: true, bin: fakeBin }),
    ).rejects.toMatchObject({ exitCode: 3 });
    expect(readFileSync(secretTarget, 'utf8')).toBe('do-not-touch');
  });

  test('convertSingle extracts Python code cells directly for local and URL notebooks, and rejects empty PDFs before writing', async () => {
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

    const urlNbFetch: FetchFn = async () =>
      new Response(JSON.stringify(notebookPayload), {
        status: 200,
        headers: { 'content-type': 'application/x-ipynb+json' },
      });
    const urlNbRes = await convertSingle({
      target: 'https://example.com/demo.ipynb',
      codeOnly: true,
      bin: fakeBin,
      lookupFn: publicLookup,
      fetchFn: urlNbFetch,
    });
    expect(urlNbRes.markdown).toContain('# Cell 1\nx = 1 + 1');
    expect(urlNbRes.markdown).not.toContain('not_a_code_cell');

    const pdf = join(tempRoot, 'empty.pdf');
    const existingOut = join(tempRoot, 'existing.md');
    writeFileSync(pdf, '%PDF-1.4', 'utf8');
    writeFileSync(existingOut, 'keep me', 'utf8');
    await expect(
      convertSingle({ target: pdf, output: existingOut, overwrite: true, bin: fakeBin }),
    ).rejects.toMatchObject({ exitCode: 1 });
    expect(readFileSync(existingOut, 'utf8')).toBe('keep me');

    const urlPdfFetch: FetchFn = async () =>
      new Response('EMPTY_PDF', { status: 200, headers: { 'content-type': 'application/pdf' } });
    await expect(
      convertSingle({
        target: 'https://example.com/empty.pdf?download=1',
        bin: fakeBin,
        lookupFn: publicLookup,
        fetchFn: urlPdfFetch,
      }),
    ).rejects.toThrow(/image-only/i);
  });

  test('convertSingle blocks SSRF targets, private DNS answers, redirect hops to internal hosts, credentialed URLs, non-HTTPS docintel, and stdin without -x', async () => {
    await expect(convertSingle({ target: 'https://user:secret@example.com/a.pdf', bin: fakeBin })).rejects.toThrow(CliError);
    await expect(convertSingle({ target: 'http://169.254.169.254/latest/meta-data/', bin: fakeBin })).rejects.toThrow(CliError);
    await expect(convertSingle({ target: 'http://127.0.0.1:8080/admin', bin: fakeBin })).rejects.toThrow(CliError);
    await expect(convertSingle({ target: 'http://localhost:3000/', bin: fakeBin })).rejects.toThrow(CliError);
    await expect(convertSingle({ target: 'http://[::1]/secret', bin: fakeBin })).rejects.toThrow(CliError);
    await expect(convertSingle({ target: 'http://[::ffff:169.254.169.254]/latest', bin: fakeBin })).rejects.toThrow(CliError);
    await expect(convertSingle({ target: '-', bin: fakeBin })).rejects.toThrow(CliError);

    const privateLookup: LookupFn = async () => [{ address: '10.0.0.5', family: 4 }];
    await expect(
      convertSingle({ target: 'https://rebind.example.com/doc.html', bin: fakeBin, lookupFn: privateLookup }),
    ).rejects.toThrow(/private, loopback, or link-local/i);

    const redirectFetch: FetchFn = async () =>
      new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
    await expect(
      convertSingle({
        target: 'https://public.example.com/doc.html',
        bin: fakeBin,
        lookupFn: publicLookup,
        fetchFn: redirectFetch,
      }),
    ).rejects.toThrow(/internal or metadata/i);

    const doc = join(tempRoot, 'doc.pdf');
    writeFileSync(doc, '%PDF', 'utf8');
    await expect(
      convertSingle({ target: doc, docintel: true, endpoint: 'http://insecure.example.com', bin: fakeBin }),
    ).rejects.toMatchObject({ exitCode: 2 });
  });

  test('convertSingle enforces subprocess timeout even when grandchild retains pipes, and rejects overflow timeouts', async () => {
    const hang = join(tempRoot, 'leak-pipe.txt');
    writeFileSync(hang, 'hello', 'utf8');
    const start = Date.now();
    await expect(
      convertSingle({ target: hang, timeoutMs: 60, bin: fakeBin }),
    ).rejects.toThrow(/timed out/i);
    expect(Date.now() - start).toBeLessThan(1500);

    await expect(
      convertSingle({ target: hang, timeoutMs: 2_147_483_648, bin: fakeBin }),
    ).rejects.toMatchObject({ exitCode: 2 });
  });

  test('extractNotebookCodeCells and extractPythonCodeCells format code cells cleanly and reject non-Python notebooks', () => {
    expect(extractPythonCodeCells('```python\na = 1\n```\n')).toBe('# Cell 1\na = 1');
    const nbJson = JSON.stringify({
      cells: [
        { cell_type: 'markdown', source: '```python\nignored = 1\n```' },
        { cell_type: 'code', source: ['a = 1\n'] },
      ],
    });
    expect(extractNotebookCodeCells(nbJson)).toBe('# Cell 1\na = 1');

    const rNbJson = JSON.stringify({
      metadata: { kernelspec: { language: 'R' } },
      cells: [{ cell_type: 'code', source: 'x <- 1' }],
    });
    expect(() => extractNotebookCodeCells(rNbJson)).toThrow(/Python notebooks/i);
  });

  test('runBatch handles mixed --code-only, chained filename collisions, recursive spaces, dry-run, and parallel jobs', async () => {
    const inDir = join(tempRoot, 'in');
    const subDir = join(inDir, 'nested');
    const outDir = join(tempRoot, 'out');
    mkdirSync(subDir, { recursive: true });

    writeFileSync(join(inDir, 'my report.html'), '<p>Top</p>', 'utf8');
    writeFileSync(join(inDir, 'my report.csv'), 'a,b\n1,2\n', 'utf8');
    writeFileSync(join(inDir, 'my report.html.txt'), 'plain', 'utf8');
    writeFileSync(join(subDir, 'my report.html'), '<p>Nested</p>', 'utf8');
    writeFileSync(
      join(inDir, 'nb.ipynb'),
      JSON.stringify({ cells: [{ cell_type: 'code', source: 'z = 42' }] }),
      'utf8',
    );
    writeFileSync(join(inDir, 'ignored.md'), '# Already markdown', 'utf8');

    const dry = await runBatch({ inputDir: inDir, outputDir: outDir, recursive: true, dryRun: true, codeOnly: true, bin: fakeBin });
    expect(dry.total).toBe(5);
    expect(dry.items.every(i => i.status === 'planned')).toBe(true);
    const dests = new Set(dry.items.map(i => i.destination));
    expect(dests.size).toBe(5);
    expect(dry.items.some(i => i.destination.endsWith('nb.py'))).toBe(true);

    const run1 = await runBatch({ inputDir: inDir, outputDir: outDir, recursive: true, jobs: 4, codeOnly: true, bin: fakeBin });
    expect(run1.ok).toBe(true);
    expect(run1.converted).toBe(5);
    expect(run1.failed).toBe(0);
    expect(readFileSync(join(outDir, 'nested', 'my report.md'), 'utf8')).toContain('<p>Nested</p>');
    expect(readFileSync(join(outDir, 'nb.py'), 'utf8')).toBe('# Cell 1\nz = 42');

    const run2 = await runBatch({ inputDir: inDir, outputDir: outDir, recursive: true, codeOnly: true, bin: fakeBin });
    expect(run2.skipped).toBe(5);
    expect(run2.converted).toBe(0);

    const run3 = await runBatch({ inputDir: inDir, outputDir: outDir, recursive: true, codeOnly: true, overwrite: true, bin: fakeBin });
    expect(run3.converted).toBe(5);
  });

  test('runBatch confines writes to outputDir, refuses overwriting batch inputs, and aligns dry-run with real failures', async () => {
    const inDir = join(tempRoot, 'safe-in');
    const outDir = join(tempRoot, 'safe-out');
    const outsideDir = join(tempRoot, 'outside');
    mkdirSync(join(inDir, 'sub'), { recursive: true });
    mkdirSync(outDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    writeFileSync(join(inDir, 'sub', 'doc.txt'), 'secret', 'utf8');
    symlinkSync(outsideDir, join(outDir, 'sub'));

    const drySym = await runBatch({ inputDir: inDir, outputDir: outDir, recursive: true, overwrite: true, dryRun: true, bin: fakeBin });
    expect(drySym.ok).toBe(false);
    expect(drySym.failed).toBe(1);
    expect(drySym.items[0].status).toBe('failed');
    expect(existsSync(join(outsideDir, 'doc.md'))).toBe(false);

    const inplaceDir = join(tempRoot, 'inplace');
    mkdirSync(inplaceDir, { recursive: true });
    writeFileSync(join(inplaceDir, 'demo.ipynb'), JSON.stringify({ cells: [{ cell_type: 'code', source: 'x = 1' }] }), 'utf8');
    writeFileSync(join(inplaceDir, 'demo.py'), 'print("keep hand-written source")', 'utf8');

    const inplaceRes = await runBatch({
      inputDir: inplaceDir,
      outputDir: inplaceDir,
      codeOnly: true,
      overwrite: true,
      jobs: 1,
      bin: fakeBin,
    });
    expect(inplaceRes.ok).toBe(false);
    expect(inplaceRes.items.some(i => i.source.endsWith('demo.ipynb') && i.status === 'failed')).toBe(true);
    expect(readFileSync(join(inplaceDir, 'demo.py'), 'utf8')).toBe('print("keep hand-written source")');
  });

  test('runBatch executes jobs concurrently via barrier without wall-clock flakiness', async () => {
    const inDir = join(tempRoot, 'parallel-in');
    const outDir = join(tempRoot, 'parallel-out');
    const barrierDir = join(tempRoot, 'barrier');
    mkdirSync(inDir, { recursive: true });
    mkdirSync(barrierDir, { recursive: true });
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(inDir, `job-${i}.txt`), `doc ${i}`, 'utf8');
    }

    const barrierBin = createFakeMarkitdown(
      join(tempRoot, 'barrier-bin-dir') && (mkdirSync(join(tempRoot, 'barrier-bin-dir'), { recursive: true }), join(tempRoot, 'barrier-bin-dir')),
      `
import { readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const target = process.argv.at(-1) ?? '';
const barrierDir = ${JSON.stringify(barrierDir)};
writeFileSync(join(barrierDir, basename(target) + '.arrived'), '1', 'utf8');
const deadline = Date.now() + 3000;
while (readdirSync(barrierDir).length < 4) {
  if (Date.now() > deadline) {
    console.error('workers did not overlap before barrier deadline');
    process.exit(1);
  }
  await Bun.sleep(10);
}
console.log('# Concurrent ' + basename(target));
`,
    );

    const res = await runBatch({ inputDir: inDir, outputDir: outDir, jobs: 4, bin: barrierBin });
    expect(res.ok).toBe(true);
    expect(res.converted).toBe(4);
  });

  test('runBatch records unreadable nested directory as failed item regardless of runner privileges', async () => {
    const inDir = join(tempRoot, 'unreadable-in');
    const locked = join(inDir, 'locked');
    const outDir = join(tempRoot, 'unreadable-out');
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(inDir, 'ok.txt'), 'ok', 'utf8');

    const mockReaddir = ((dir: string, options?: Parameters<typeof readdirSync>[1]) => {
      if (dir === locked) {
        const err = new Error(`EACCES: permission denied, scandir '${locked}'`) as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return readdirSync(dir, options as never);
    }) as typeof readdirSync;

    const res = await runBatch({
      inputDir: inDir,
      outputDir: outDir,
      recursive: true,
      dryRun: true,
      bin: fakeBin,
      readdirFn: mockReaddir,
    });
    expect(res.ok).toBe(false);
    expect(res.failed).toBe(1);
    expect(res.items.some(i => i.status === 'planned' && i.source.endsWith('ok.txt'))).toBe(true);
    expect(res.items.some(i => i.status === 'failed' && i.source === locked)).toBe(true);
  });

  test('CLI entrypoint validates flags, rejects overflow timeouts, prints dry-run mappings, emits JSON, and flushes large piped stdout', () => {
    const helpProc = Bun.spawnSync(['bun', CLI_PATH, '--help'], { stdout: 'pipe', stderr: 'pipe' });
    expect(helpProc.exitCode).toBe(0);
    expect(helpProc.stdout.toString('utf8')).toContain('Markitdown');

    const badFlag = Bun.spawnSync(['bun', CLI_PATH, 'convert', '-z', 'file.txt'], { stdout: 'pipe', stderr: 'pipe' });
    expect(badFlag.exitCode).toBe(2);
    expect(badFlag.stderr.toString('utf8')).toContain('Unknown flag');

    const badTimeout = Bun.spawnSync(['bun', CLI_PATH, 'convert', 'file.txt', '--timeout', '2147483648'], { stdout: 'pipe', stderr: 'pipe' });
    expect(badTimeout.exitCode).toBe(2);

    const badDoctor = Bun.spawnSync(['bun', CLI_PATH, 'doctor', '--bogus'], { stdout: 'pipe', stderr: 'pipe' });
    expect(badDoctor.exitCode).toBe(2);

    const hugeFile = join(tempRoot, 'huge.txt');
    writeFileSync(hugeFile, 'seed', 'utf8');
    const hugeProc = Bun.spawnSync(['bun', CLI_PATH, 'convert', hugeFile], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, MARKITDOWN_BIN: fakeBin },
    });
    expect(hugeProc.exitCode).toBe(0);
    expect(hugeProc.stdout.toString('utf8').length).toBeGreaterThanOrEqual(300_000);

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
