#!/usr/bin/env bun
/**
 * Markitdown — deterministic TypeScript CLI wrapper around Microsoft's `markitdown`
 * utility for single-file/URL/stdin conversion, safe parallel batch conversion,
 * and environment diagnostics.
 *
 * Replaces legacy Python/Bash scripts with argument-array async subprocess execution,
 * collision-safe batch output, atomic symlink-safe writes, dry-run planning,
 * configurable timeouts, and structured JSON output.
 */

import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';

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
  timeoutMs?: number;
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
  timeoutMs?: number;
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
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_BATCH_EXCLUDED_EXTS = new Set(['.md']);
const BLOCKED_METADATA_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal', 'metadata']);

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
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) {
    throw new CliError('Refusing URL with embedded credentials; pass credentials via environment variables.', 2);
  }
  if (BLOCKED_METADATA_HOSTS.has(u.hostname.toLowerCase())) {
    throw new CliError(`Refusing cloud metadata URL host: ${u.hostname}`, 2);
  }
  return true;
}

function validateDocintelEndpoint(endpoint: string): string {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    throw new CliError(`Invalid Azure Document Intelligence endpoint URL: ${endpoint}`, 2);
  }
  if (u.protocol !== 'https:') {
    throw new CliError('Azure Document Intelligence endpoint must use https:// to protect credentials in transit.', 2);
  }
  if (u.username || u.password) {
    throw new CliError('Refusing Document Intelligence endpoint URL with embedded credentials.', 2);
  }
  return endpoint;
}

function normalizeExtension(ext: string): string {
  const clean = ext.trim().toLowerCase();
  return clean.startsWith('.') ? clean : `.${clean}`;
}

function inferExtension(target: string, isUrl: boolean, explicit?: string): string {
  if (explicit) return normalizeExtension(explicit);
  if (isUrl) {
    try {
      return extname(new URL(target).pathname).toLowerCase();
    } catch {
      return '';
    }
  }
  return extname(target).toLowerCase();
}

/** Counts logical lines without inflating by a single trailing newline. */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const trimmed = text.endsWith('\n') ? text.slice(0, -1).replace(/\r$/, '') : text;
  if (trimmed.length === 0) return 1;
  return trimmed.split(/\r?\n/).length;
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

async function runMarkitdownAsync(
  bin: string,
  args: string[],
  opts: { stdinText?: Buffer; timeoutMs?: number } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const proc = Bun.spawn([bin, ...args], {
    stdin: opts.stdinText ? new Uint8Array(opts.stdinText) : 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode: exitCode ?? 1, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

/** Extracts Python fenced code blocks from MarkItDown Markdown output (fallback for non-local notebooks). */
export function extractPythonCodeCells(markdown: string): string {
  const matches = [...markdown.matchAll(/```python\r?\n([\s\S]*?)```/g)];
  return matches.map((m, idx) => `# Cell ${idx + 1}\n${m[1].trimEnd()}`).join('\n\n');
}

/** Extracts code cells directly from a local `.ipynb` JSON document, ignoring Markdown prose fences. */
export function extractNotebookCodeCells(notebookJson: string): string {
  const parsed = JSON.parse(notebookJson) as {
    cells?: Array<{ cell_type?: string; source?: string | string[] }>;
  };
  if (!Array.isArray(parsed.cells)) {
    throw new CliError('Invalid notebook JSON: missing cells array.', 1);
  }
  const blocks: string[] = [];
  for (const cell of parsed.cells) {
    if (cell?.cell_type !== 'code') continue;
    const raw = Array.isArray(cell.source) ? cell.source.join('') : (cell.source ?? '');
    if (raw.trim().length === 0) continue;
    blocks.push(`# Cell ${blocks.length + 1}\n${raw.trimEnd()}`);
  }
  return blocks.join('\n\n');
}

function writeOutputSafely(outputPath: string, content: string, overwrite: boolean): void {
  mkdirSync(dirname(outputPath), { recursive: true });

  let existingStat: ReturnType<typeof lstatSync> | null = null;
  try {
    existingStat = lstatSync(outputPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  if (existingStat?.isSymbolicLink()) {
    throw new CliError(`Refusing to write through symlink destination: ${outputPath}`, 3);
  }
  if (existingStat && !overwrite) {
    throw new CliError(`Output already exists (pass --overwrite to replace): ${outputPath}`, 3);
  }

  const tmpPath = join(
    dirname(outputPath),
    `.${basename(outputPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );

  try {
    const fd = openSync(tmpPath, 'wx', 0o644);
    try {
      const buf = Buffer.from(content, 'utf8');
      let written = 0;
      while (written < buf.length) {
        written += writeSync(fd, buf, written, buf.length - written);
      }
    } finally {
      closeSync(fd);
    }

    if (overwrite) {
      renameSync(tmpPath, outputPath);
    } else {
      try {
        linkSync(tmpPath, outputPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new CliError(`Output already exists (pass --overwrite to replace): ${outputPath}`, 3);
        }
        throw err;
      }
      unlinkSync(tmpPath);
    }
  } finally {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // best-effort cleanup
      }
    }
  }
}

function preferredInstallHint(tools: DoctorReport['tools']): string {
  if (tools.uv) return "Install markitdown: uv tool install 'markitdown[all]'";
  if (tools.pipx) return "Install markitdown: pipx install 'markitdown[all]' (or install uv first)";
  if (tools.pip) return "Install markitdown: pip install --user 'markitdown[all]' (or install uv first)";
  return "No Python package manager found (uv, pipx, pip). Install uv, then run: uv tool install 'markitdown[all]'";
}

/** Checks installation status of `markitdown`, package managers, ffmpeg, and plugins. */
export async function runDoctor(binOverride?: string, timeoutMs: number = 15_000): Promise<DoctorReport> {
  const bin = resolveMarkitdownBin(binOverride);
  const tools = {
    uv: Bun.which('uv'),
    pipx: Bun.which('pipx'),
    pip: Bun.which('pip3') ?? Bun.which('pip'),
    ffmpeg: Bun.which('ffmpeg'),
  };
  const hints: string[] = [];

  if (!bin) {
    hints.push(preferredInstallHint(tools));
    return {
      ok: false,
      markitdown: { found: false, path: null, version: null, error: 'markitdown executable not found on PATH' },
      tools,
      plugins: [],
      hints,
    };
  }

  const ver = await runMarkitdownAsync(bin, ['--version'], { timeoutMs });
  if (ver.timedOut || ver.exitCode !== 0) {
    const errText = ver.timedOut
      ? `markitdown --version timed out after ${timeoutMs}ms`
      : (ver.stderr || ver.stdout).trim() || `exited ${ver.exitCode}`;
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

  const pluginRes = await runMarkitdownAsync(bin, ['--list-plugins'], { timeoutMs });
  const plugins = !pluginRes.timedOut && pluginRes.exitCode === 0
    ? pluginRes.stdout.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0 && !/^installed plugins/i.test(l))
    : [];
  if (pluginRes.timedOut || pluginRes.exitCode !== 0) {
    const pluginErr = pluginRes.timedOut
      ? `timed out after ${timeoutMs}ms`
      : (pluginRes.stderr || pluginRes.stdout).trim() || `exited ${pluginRes.exitCode}`;
    hints.push(`markitdown --list-plugins failed (${pluginErr}); plugin discovery unavailable.`);
  }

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
export async function convertSingle(opts: ConvertOptions): Promise<ConvertResult> {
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

  const ext = inferExtension(resolvedTarget, isUrl, opts.extension);
  if (opts.codeOnly && ext !== '.ipynb') {
    throw new CliError('--code-only is only valid for Jupyter notebooks (.ipynb).', 2);
  }

  const outputPath = opts.output ? resolve(opts.output) : null;
  if (outputPath) {
    let existingStat: ReturnType<typeof lstatSync> | null = null;
    try {
      existingStat = lstatSync(outputPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (existingStat?.isSymbolicLink()) {
      throw new CliError(`Refusing to write through symlink destination: ${opts.output}`, 3);
    }
    if (existingStat && !opts.overwrite) {
      throw new CliError(`Output already exists (pass --overwrite to replace): ${opts.output}`, 3);
    }
  }

  let markdown: string;
  if (opts.codeOnly && !isStdin && !isUrl) {
    try {
      markdown = extractNotebookCodeCells(readFileSync(resolvedTarget, 'utf8'));
    } catch (err) {
      if (err instanceof CliError) throw err;
      throw new CliError(`Failed to parse notebook ${opts.target}: ${err instanceof Error ? err.message : String(err)}`, 1);
    }
  } else {
    const bin = resolveMarkitdownBin(opts.bin);
    if (!bin) {
      throw new CliError("markitdown is not installed. Run: uv tool install 'markitdown[all]'", 1);
    }

    const args: string[] = [];
    if (opts.extension) args.push('-x', normalizeExtension(opts.extension));
    if (opts.charset) args.push('-c', opts.charset);
    if (opts.plugins) args.push('--use-plugins');
    if (opts.docintel) {
      const rawEndpoint = opts.endpoint ?? process.env.AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT;
      if (!rawEndpoint) {
        throw new CliError('Azure Document Intelligence requires --endpoint <url> or AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT.', 2);
      }
      args.push('-d', '-e', validateDocintelEndpoint(rawEndpoint));
    }
    if (!isStdin) args.push(resolvedTarget);

    const stdinBuffer = isStdin ? Buffer.from(readFileSync(0)) : undefined;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const res = await runMarkitdownAsync(bin, args, { stdinText: stdinBuffer, timeoutMs });
    if (res.timedOut) {
      throw new CliError(`markitdown timed out after ${timeoutMs}ms for ${opts.target}`, 1);
    }
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout).trim() || `markitdown exited ${res.exitCode}`;
      const hint = diagnoseSpawnError(detail);
      throw new CliError(hint ? `${detail}\nHint: ${hint}` : detail, 1);
    }

    markdown = opts.codeOnly ? extractPythonCodeCells(res.stdout) : res.stdout;
  }

  const warnings: string[] = [];
  if (markdown.trim().length === 0) {
    if (ext === '.pdf') {
      warnings.push('PDF conversion returned empty text; the PDF may be scanned/image-only (try OCR or --docintel).');
    } else if (opts.codeOnly) {
      warnings.push('No Python code cells found in notebook.');
    } else {
      warnings.push(`Conversion returned empty content for ${opts.target}.`);
    }
  }

  if (outputPath) {
    writeOutputSafely(outputPath, markdown, Boolean(opts.overwrite));
  }

  const lines = countLines(markdown);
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

interface CollectedFiles {
  files: string[];
  dirErrors: Array<{ path: string; error: string }>;
}

function collectFiles(dir: string, recursive: boolean, allowedExts: Set<string> | null): CollectedFiles {
  const files: string[] = [];
  const dirErrors: Array<{ path: string; error: string }> = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    dirErrors.push({ path: dir, error: err instanceof Error ? err.message : String(err) });
    return { files, dirErrors };
  }

  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive && !entry.name.startsWith('.')) {
        const sub = collectFiles(full, recursive, allowedExts);
        files.push(...sub.files);
        dirErrors.push(...sub.dirErrors);
      }
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = extname(entry.name).toLowerCase();
    if (allowedExts) {
      if (allowedExts.has(ext)) files.push(full);
    } else if (!DEFAULT_BATCH_EXCLUDED_EXTS.has(ext)) {
      files.push(full);
    }
  }
  return { files, dirErrors };
}

function planDestinations(
  inputDir: string,
  outputDir: string,
  files: string[],
  codeOnly: boolean,
): Array<{ source: string; destination: string; useCodeOnly: boolean }> {
  const raw = files.map((source) => {
    const rel = relative(inputDir, source);
    const srcExt = extname(source).toLowerCase();
    const useCodeOnly = codeOnly && srcExt === '.ipynb';
    const outExt = useCodeOnly ? '.py' : '.md';
    const baseRel = join(dirname(rel), `${basename(rel, extname(rel))}${outExt}`);
    return { source, rel, srcExt, outExt, baseRel, useCodeOnly };
  });

  const counts = new Map<string, number>();
  for (const r of raw) counts.set(r.baseRel, (counts.get(r.baseRel) ?? 0) + 1);

  return raw.map((r) => {
    const collides = (counts.get(r.baseRel) ?? 0) > 1;
    const extTag = r.srcExt.replace(/^\./, '') || 'file';
    const destRel = collides
      ? join(dirname(r.rel), `${basename(r.rel, extname(r.rel))}.${extTag}${r.outExt}`)
      : r.baseRel;
    return {
      source: r.source,
      destination: join(outputDir, destRel),
      useCodeOnly: r.useCodeOnly,
    };
  });
}

/** Converts matching files in a directory with bounded async concurrency and collision-safe paths. */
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
  const { files, dirErrors } = collectFiles(inputDir, Boolean(opts.recursive), allowedExts);
  const planned = planDestinations(inputDir, outputDir, files, Boolean(opts.codeOnly));

  const items: BatchItem[] = new Array(planned.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < planned.length) {
      const idx = cursor++;
      const { source, destination, useCodeOnly } = planned[idx];

      if (opts.dryRun) {
        items[idx] = { source, destination, status: existsSync(destination) && !opts.overwrite ? 'skipped' : 'planned' };
        continue;
      }

      if (existsSync(destination) && !opts.overwrite) {
        items[idx] = { source, destination, status: 'skipped' };
        continue;
      }

      try {
        const res = await convertSingle({
          target: source,
          output: destination,
          plugins: opts.plugins,
          codeOnly: useCodeOnly,
          overwrite: opts.overwrite,
          timeoutMs: opts.timeoutMs,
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

  const workerCount = Math.min(jobs, Math.max(1, planned.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  for (const dErr of dirErrors) {
    items.push({
      source: dErr.path,
      destination: '',
      status: 'failed',
      error: `Failed to read directory: ${dErr.error}`,
    });
  }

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

function parsePositiveInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new CliError(`${flag} must be a positive integer (got ${raw})`, 2);
  }
  return n;
}

const HELP = `Markitdown — Bun/TypeScript CLI wrapper for Microsoft MarkItDown

Usage:
  bun skills/markitdown/Tools/Markitdown.ts doctor [--json] [--timeout <ms>]
  bun skills/markitdown/Tools/Markitdown.ts convert <target|-> [-o <out.md>] [-x <ext>] [-c <charset>] [--plugins] [--docintel -e <endpoint>] [--code-only] [--overwrite] [--max-inline-lines <N>] [--timeout <ms>] [--json]
  bun skills/markitdown/Tools/Markitdown.ts batch <inputDir> <outputDir> [-e <ext1,ext2>] [-r|--recursive] [-j|--jobs <N>] [--plugins] [--code-only] [--overwrite] [--dry-run] [--timeout <ms>] [--json]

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
      let timeoutMs = 15_000;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === '--json') continue;
        else if (a === '--timeout') timeoutMs = parsePositiveInt(takeValue(rest, i++, a), a);
        else if (a.startsWith('-')) throw new CliError(`Unknown flag: ${a}`, 2);
        else throw new CliError(`Unexpected positional argument: ${a}`, 2);
      }
      const report = await runDoctor(undefined, timeoutMs);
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
        else if (a === '--max-inline-lines') opts.maxInlineLines = parsePositiveInt(takeValue(rest, i++, a), a);
        else if (a === '--timeout') opts.timeoutMs = parsePositiveInt(takeValue(rest, i++, a), a);
        else if (a !== '-' && a.startsWith('-')) throw new CliError(`Unknown flag: ${a}`, 2);
        else if (!target) target = a;
        else throw new CliError(`Unexpected positional argument: ${a}`, 2);
      }
      if (!target) throw new CliError('convert requires <target> (file path, URL, or "-")', 2);

      const res = await convertSingle({ ...opts, target });
      if (json) console.log(JSON.stringify(res, null, 2));
      else {
        for (const w of res.warnings) console.error(`WARN: ${w}`);
        if (res.outputPath) {
          console.log(`Wrote ${res.outputPath} (${res.lines} lines, ${res.chars} chars)`);
        } else {
          if (res.truncatedForInline) {
            console.error(`WARN: Output has ${res.lines} lines (exceeds inline threshold); pass -o <path.md> to save to disk.`);
          }
          process.stdout.write(res.markdown ?? '');
        }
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
        } else if (a === '-j' || a === '--jobs') opts.jobs = parsePositiveInt(takeValue(rest, i++, a), a);
        else if (a === '-r' || a === '--recursive') opts.recursive = true;
        else if (a === '--plugins' || a === '--use-plugins') opts.plugins = true;
        else if (a === '--code-only') opts.codeOnly = true;
        else if (a === '--overwrite') opts.overwrite = true;
        else if (a === '--dry-run') opts.dryRun = true;
        else if (a === '--timeout') opts.timeoutMs = parsePositiveInt(takeValue(rest, i++, a), a);
        else if (a.startsWith('-')) throw new CliError(`Unknown flag: ${a}`, 2);
        else pos.push(a);
      }
      if (pos.length !== 2) throw new CliError('batch requires <inputDir> <outputDir>', 2);
      const res = await runBatch({ ...opts, inputDir: pos[0], outputDir: pos[1] });
      if (json) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(`${res.dryRun ? 'Dry-run' : 'Batch'} complete: total=${res.total} converted=${res.converted} skipped=${res.skipped} failed=${res.failed}`);
        if (res.dryRun) {
          for (const item of res.items) {
            console.log(`${item.status.toUpperCase()} ${item.source} -> ${item.destination}`);
          }
        }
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
