#!/usr/bin/env bun
/**
 * Markitdown — deterministic TypeScript CLI wrapper around Microsoft's `markitdown`
 * utility for single-file/URL/stdin conversion, safe parallel batch conversion,
 * and environment diagnostics.
 *
 * Replaces legacy Python/Bash scripts with argument-array subprocess execution,
 * collision-safe recursive output paths, overwrite protection, dry-run planning,
 * and structured JSON output.
 */

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';

export interface DoctorReport {
  ok: boolean;
  markitdown: { found: boolean; path: string | null; version: string | null; error: string | null };
  tools: Record<'uv' | 'pipx' | 'pip' | 'ffmpeg', string | null>;
  plugins: string[];
  hints: string[];
}

export interface ConvertOptions {
  target: string;
  output?: string;
  extension?: string;
  charset?: string;
  plugins?: boolean;
  docintel?: boolean;
  endpoint?: string;
  codeOnly?: boolean;
  overwrite?: boolean;
  maxInlineLines?: number;
  bin?: string;
}

export interface ConvertResult {
  ok: boolean;
  target: string;
  outputPath: string | null;
  lines: number;
  chars: number;
  truncatedForInline: boolean;
  warnings: string[];
  markdown?: string;
  error?: string;
}

export interface BatchOptions {
  inputDir: string;
  outputDir: string;
  extensions?: string[];
  recursive?: boolean;
  jobs?: number;
  plugins?: boolean;
  codeOnly?: boolean;
  overwrite?: boolean;
  dryRun?: boolean;
  bin?: string;
}

export interface BatchItem {
  source: string;
  destination: string;
  status: 'converted' | 'skipped' | 'failed' | 'planned';
  lines?: number;
  error?: string;
}

export interface BatchResult {
  ok: boolean;
  dryRun: boolean;
  inputDir: string;
  outputDir: string;
  total: number;
  converted: number;
  skipped: number;
  failed: number;
  items: BatchItem[];
}

export class CliError extends Error {
  constructor(message: string, public readonly exitCode: number = 1) {
    super(message);
    this.name = 'CliError';
  }
}

const DEFAULT_INLINE_LIMIT = 200;
const DEFAULT_BATCH_EXCLUDED_EXTS = new Set(['.md']);

/** Resolves the `markitdown` executable path from override, PATH, or active virtualenv. */
export function resolveMarkitdownBin(override?: string): string | null {
  if (override) return existsSync(override) ? override : null;
  const envBin = process.env.MARKITDOWN_BIN;
  if (envBin && existsSync(envBin)) return envBin;
  const onPath = Bun.which('markitdown');
  if (onPath) return onPath;
  const venv = process.env.VIRTUAL_ENV;
  if (venv) {
    const candidate = join(venv, 'bin', 'markitdown');
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.username || u.password) {
      throw new CliError('Refusing URL with embedded credentials; pass credentials via environment variables.', 2);
    }
    return true;
  } catch (err) {
    if (err instanceof CliError) throw err;
    return false;
  }
}

function normalizeExtension(ext: string): string {
  const clean = ext.trim().toLowerCase();
  return clean.startsWith('.') ? clean : `.${clean}`;
}

/** Formats actionable diagnostics for common `markitdown` runtime failures. */
export function diagnoseSpawnError(stderr: string): string | null {
  if (/PermissionError:.*\.env/i.test(stderr)) {
    return 'markitdown dependency `magika` calls `dotenv.find_dotenv()`, which failed on an unreadable ancestor `.env` file. Check `.env` permissions or invoke from an environment where `.env` is readable.';
  }
  if (/No module named|ModuleNotFoundError/i.test(stderr)) {
    return "Missing optional dependency. Reinstall with: uv tool install 'markitdown[all]'";
  }
  if (/ffmpeg/i.test(stderr)) {
    return 'Audio transcription requires ffmpeg on PATH (e.g., brew install ffmpeg / apt install ffmpeg).';
  }
  return null;
}

function runMarkitdown(bin: string, args: string[], stdinText?: Buffer): { stdout: string; stderr: string; exitCode: number } {
  const proc = Bun.spawnSync([bin, ...args], {
    stdin: stdinText ? new Uint8Array(stdinText) : 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    stdout: proc.stdout.toString('utf8'),
    stderr: proc.stderr.toString('utf8'),
    exitCode: proc.exitCode ?? 1,
  };
}

/** Extracts Python fenced code blocks from MarkItDown notebook output. */
export function extractPythonCodeCells(markdown: string): string {
  const matches = [...markdown.matchAll(/```python\r?\n([\s\S]*?)```/g)];
  return matches.map((m, idx) => `# Cell ${idx + 1}\n${m[1].trimEnd()}`).join('\n\n');
}

/** Checks installation status of `markitdown`, package managers, ffmpeg, and plugins. */
export function runDoctor(binOverride?: string): DoctorReport {
  const bin = resolveMarkitdownBin(binOverride);
  const tools = {
    uv: Bun.which('uv'),
    pipx: Bun.which('pipx'),
    pip: Bun.which('pip3') ?? Bun.which('pip'),
    ffmpeg: Bun.which('ffmpeg'),
  };
  const hints: string[] = [];

  if (!bin) {
    hints.push("Install markitdown: uv tool install 'markitdown[all]'");
    return {
      ok: false,
      markitdown: { found: false, path: null, version: null, error: 'markitdown executable not found on PATH' },
      tools,
      plugins: [],
      hints,
    };
  }

  const ver = runMarkitdown(bin, ['--version']);
  if (ver.exitCode !== 0) {
    const errText = (ver.stderr || ver.stdout).trim() || `exited ${ver.exitCode}`;
    const hint = diagnoseSpawnError(errText);
    if (hint) hints.push(hint);
    return {
      ok: false,
      markitdown: { found: true, path: bin, version: null, error: errText },
      tools,
      plugins: [],
      hints,
    };
  }

  const pluginRes = runMarkitdown(bin, ['--list-plugins']);
  const plugins = pluginRes.exitCode === 0
    ? pluginRes.stdout.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0 && !/^installed plugins/i.test(l))
    : [];

  if (!tools.ffmpeg) {
    hints.push('ffmpeg not found: audio transcription (.mp3/.wav) will be unavailable until ffmpeg is installed.');
  }

  return {
    ok: true,
    markitdown: { found: true, path: bin, version: ver.stdout.trim() || 'unknown', error: null },
    tools,
    plugins,
    hints,
  };
}

/** Converts a single file, URL, or stdin stream (`target === "-"`) to Markdown. */
export function convertSingle(opts: ConvertOptions): ConvertResult {
  const bin = resolveMarkitdownBin(opts.bin);
  if (!bin) {
    throw new CliError("markitdown is not installed. Run: uv tool install 'markitdown[all]'", 1);
  }

  const isStdin = opts.target === '-';
  const isUrl = !isStdin && isHttpUrl(opts.target);
  const resolvedTarget = isStdin || isUrl ? opts.target : resolve(opts.target);

  if (!isStdin && !isUrl) {
    if (!existsSync(resolvedTarget)) {
      throw new CliError(`Input file does not exist: ${opts.target}`, 2);
    }
    if (statSync(resolvedTarget).isDirectory()) {
      throw new CliError(`Target is a directory; use the 'batch' subcommand: ${opts.target}`, 2);
    }
  }

  if (isStdin && !opts.extension) {
    throw new CliError('Reading from stdin ("-") requires --extension <ext> (e.g. -x .html).', 2);
  }

  const outputPath = opts.output ? resolve(opts.output) : null;
  if (outputPath && existsSync(outputPath) && !opts.overwrite) {
    throw new CliError(`Output already exists (pass --overwrite to replace): ${opts.output}`, 3);
  }

  const args: string[] = [];
  if (opts.extension) args.push('-x', normalizeExtension(opts.extension));
  if (opts.charset) args.push('-c', opts.charset);
  if (opts.plugins) args.push('--use-plugins');
  if (opts.docintel) {
    const endpoint = opts.endpoint ?? process.env.AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT;
    if (!endpoint) {
      throw new CliError('Azure Document Intelligence requires --endpoint <url> or AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT.', 2);
    }
    args.push('-d', '-e', endpoint);
  }
  if (!isStdin) args.push(resolvedTarget);

  const stdinBuffer = isStdin ? Buffer.from(require('node:fs').readFileSync(0)) : undefined;
  const res = runMarkitdown(bin, args, stdinBuffer);
  if (res.exitCode !== 0) {
    const detail = (res.stderr || res.stdout).trim() || `markitdown exited ${res.exitCode}`;
    const hint = diagnoseSpawnError(detail);
    throw new CliError(hint ? `${detail}\nHint: ${hint}` : detail, 1);
  }

  let markdown = res.stdout;
  if (opts.codeOnly) {
    const ext = opts.extension ? normalizeExtension(opts.extension) : extname(resolvedTarget).toLowerCase();
    if (ext !== '.ipynb') {
      throw new CliError('--code-only is only valid for Jupyter notebooks (.ipynb).', 2);
    }
    markdown = extractPythonCodeCells(markdown);
  }

  const warnings: string[] = [];
  const ext = opts.extension ? normalizeExtension(opts.extension) : extname(resolvedTarget).toLowerCase();
  if (ext === '.pdf' && markdown.trim().length === 0) {
    warnings.push('PDF conversion returned empty text; the PDF may be scanned/image-only (try OCR or --docintel).');
  }
  if (opts.codeOnly && markdown.trim().length === 0) {
    warnings.push('No Python code cells found in notebook.');
  }

  if (outputPath) {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, markdown, 'utf8');
  }

  const lines = markdown.length === 0 ? 0 : markdown.split(/\r?\n/).length;
  const inlineCap = opts.maxInlineLines ?? DEFAULT_INLINE_LIMIT;

  return {
    ok: true,
    target: opts.target,
    outputPath,
    lines,
    chars: markdown.length,
    truncatedForInline: lines > inlineCap,
    warnings,
    markdown: outputPath ? undefined : markdown,
  };
}

function collectFiles(root: string, dir: string, recursive: boolean, allowedExts: Set<string> | null): string[] {
  const out: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive && !entry.name.startsWith('.')) out.push(...collectFiles(root, full, recursive, allowedExts));
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = extname(entry.name).toLowerCase();
    if (allowedExts) {
      if (allowedExts.has(ext)) out.push(full);
    } else if (!DEFAULT_BATCH_EXCLUDED_EXTS.has(ext)) {
      out.push(full);
    }
  }
  return out;
}

/** Converts matching files in a directory with bounded concurrency and collision-safe paths. */
export async function runBatch(opts: BatchOptions): Promise<BatchResult> {
  const inputDir = resolve(opts.inputDir);
  const outputDir = resolve(opts.outputDir);
  if (!existsSync(inputDir) || !statSync(inputDir).isDirectory()) {
    throw new CliError(`Input directory does not exist: ${opts.inputDir}`, 2);
  }

  const jobs = opts.jobs ?? 4;
  if (!Number.isInteger(jobs) || jobs < 1) {
    throw new CliError(`--jobs must be a positive integer (got ${opts.jobs})`, 2);
  }

  if (!opts.dryRun && !resolveMarkitdownBin(opts.bin)) {
    throw new CliError("markitdown is not installed. Run: uv tool install 'markitdown[all]'", 1);
  }

  const allowedExts = opts.extensions?.length
    ? new Set(opts.extensions.map(normalizeExtension))
    : null;
  const files = collectFiles(inputDir, inputDir, Boolean(opts.recursive), allowedExts);

  const items: BatchItem[] = new Array(files.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < files.length) {
      const idx = cursor++;
      const source = files[idx];
      const rel = relative(inputDir, source);
      const outExt = opts.codeOnly && extname(source).toLowerCase() === '.ipynb' ? '.py' : '.md';
      const destRel = join(dirname(rel), `${basename(rel, extname(rel))}${outExt}`);
      const destination = join(outputDir, destRel);

      if (opts.dryRun) {
        items[idx] = { source, destination, status: existsSync(destination) && !opts.overwrite ? 'skipped' : 'planned' };
        continue;
      }

      if (existsSync(destination) && !opts.overwrite) {
        items[idx] = { source, destination, status: 'skipped' };
        continue;
      }

      try {
        const res = convertSingle({
          target: source,
          output: destination,
          plugins: opts.plugins,
          codeOnly: opts.codeOnly,
          overwrite: opts.overwrite,
          bin: opts.bin,
        });
        items[idx] = { source, destination, status: 'converted', lines: res.lines };
      } catch (err) {
        items[idx] = {
          source,
          destination,
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  const workerCount = Math.min(jobs, Math.max(1, files.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const converted = items.filter(i => i.status === 'converted').length;
  const skipped = items.filter(i => i.status === 'skipped').length;
  const failed = items.filter(i => i.status === 'failed').length;

  return {
    ok: failed === 0,
    dryRun: Boolean(opts.dryRun),
    inputDir,
    outputDir,
    total: items.length,
    converted,
    skipped,
    failed,
    items,
  };
}

function takeValue(argv: string[], idx: number, flag: string): string {
  const next = argv[idx + 1];
  if (next === undefined || next.startsWith('-')) {
    throw new CliError(`${flag} requires a value`, 2);
  }
  return next;
}

const HELP = `Markitdown — Bun/TypeScript CLI wrapper for Microsoft MarkItDown

Usage:
  bun skills/markitdown/Tools/Markitdown.ts doctor [--json]
  bun skills/markitdown/Tools/Markitdown.ts convert <target|-> [-o <out.md>] [-x <ext>] [-c <charset>] [--plugins] [--docintel -e <endpoint>] [--code-only] [--overwrite] [--json]
  bun skills/markitdown/Tools/Markitdown.ts batch <inputDir> <outputDir> [-e <ext1,ext2>] [-r|--recursive] [-j|--jobs <N>] [--plugins] [--code-only] [--overwrite] [--dry-run] [--json]

Run with --help or read Tools/Markitdown.help.md for exit codes and flag details.`;

async function main(argv: string[]): Promise<number> {
  const json = argv.includes('--json');
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    console.log(HELP);
    return argv.length === 0 ? 2 : 0;
  }

  const [sub, ...rest] = argv;
  try {
    if (sub === 'doctor') {
      const report = runDoctor();
      if (json) console.log(JSON.stringify(report, null, 2));
      else {
        console.log(`markitdown: ${report.markitdown.found ? `${report.markitdown.path} (${report.markitdown.version ?? 'error'})` : 'not found'}`);
        if (report.markitdown.error) console.log(`error: ${report.markitdown.error}`);
        console.log(`tools: uv=${report.tools.uv ?? 'no'} pipx=${report.tools.pipx ?? 'no'} pip=${report.tools.pip ?? 'no'} ffmpeg=${report.tools.ffmpeg ?? 'no'}`);
        if (report.plugins.length) console.log(`plugins: ${report.plugins.join(', ')}`);
        for (const h of report.hints) console.log(`hint: ${h}`);
      }
      return report.ok ? 0 : 1;
    }

    if (sub === 'convert') {
      let target: string | undefined;
      const opts: Partial<ConvertOptions> = {};
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === '--json') continue;
        else if (a === '-o' || a === '--output') opts.output = takeValue(rest, i++, a);
        else if (a === '-x' || a === '--extension') opts.extension = takeValue(rest, i++, a);
        else if (a === '-c' || a === '--charset') opts.charset = takeValue(rest, i++, a);
        else if (a === '-e' || a === '--endpoint') opts.endpoint = takeValue(rest, i++, a);
        else if (a === '--plugins' || a === '--use-plugins') opts.plugins = true;
        else if (a === '-d' || a === '--docintel') opts.docintel = true;
        else if (a === '--code-only') opts.codeOnly = true;
        else if (a === '--overwrite') opts.overwrite = true;
        else if (a === '--max-inline-lines') opts.maxInlineLines = Number(takeValue(rest, i++, a));
        else if (a.startsWith('--')) throw new CliError(`Unknown flag: ${a}`, 2);
        else if (!target) target = a;
        else throw new CliError(`Unexpected positional argument: ${a}`, 2);
      }
      if (!target) throw new CliError('convert requires <target> (file path, URL, or "-")', 2);

      const res = convertSingle({ ...opts, target });
      if (json) console.log(JSON.stringify(res, null, 2));
      else {
        for (const w of res.warnings) console.error(`WARN: ${w}`);
        if (res.outputPath) console.log(`Wrote ${res.outputPath} (${res.lines} lines, ${res.chars} chars)`);
        else process.stdout.write(res.markdown ?? '');
      }
      return 0;
    }

    if (sub === 'batch') {
      const pos: string[] = [];
      const opts: Partial<BatchOptions> = {};
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === '--json') continue;
        else if (a === '-e' || a === '--extensions') {
          opts.extensions = takeValue(rest, i++, a).split(',').map(s => s.trim()).filter(Boolean);
        } else if (a === '-j' || a === '--jobs') opts.jobs = Number(takeValue(rest, i++, a));
        else if (a === '-r' || a === '--recursive') opts.recursive = true;
        else if (a === '--plugins' || a === '--use-plugins') opts.plugins = true;
        else if (a === '--code-only') opts.codeOnly = true;
        else if (a === '--overwrite') opts.overwrite = true;
        else if (a === '--dry-run') opts.dryRun = true;
        else if (a.startsWith('-')) throw new CliError(`Unknown flag: ${a}`, 2);
        else pos.push(a);
      }
      if (pos.length !== 2) throw new CliError('batch requires <inputDir> <outputDir>', 2);
      const res = await runBatch({ ...opts, inputDir: pos[0], outputDir: pos[1] });
      if (json) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(`${res.dryRun ? 'Dry-run' : 'Batch'} complete: total=${res.total} converted=${res.converted} skipped=${res.skipped} failed=${res.failed}`);
        for (const item of res.items) {
          if (item.status === 'failed') console.error(`FAIL ${item.source}: ${item.error}`);
        }
      }
      return res.ok ? 0 : 1;
    }

    throw new CliError(`Unknown subcommand "${sub}". Expected: doctor, convert, batch.`, 2);
  } catch (err) {
    const code = err instanceof CliError ? err.exitCode : 1;
    const message = err instanceof Error ? err.message : String(err);
    if (json) console.log(JSON.stringify({ ok: false, error: message, exitCode: code }));
    else console.error(`ERROR: ${message}`);
    return code;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(code => process.exit(code));
}
