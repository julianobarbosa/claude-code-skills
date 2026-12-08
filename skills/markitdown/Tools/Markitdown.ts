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

import { lookup } from 'node:dns/promises';
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';

export interface DoctorReport {
  ok: boolean;
  markitdown: { found: boolean; path: string | null; version: string | null; error: string | null };
  tools: Record<'uv' | 'pipx' | 'pip' | 'ffmpeg', string | null>;
  plugins: string[];
  hints: string[];
}

export type LookupFn = (hostname: string, options: { all: true }) => Promise<Array<{ address: string; family: number }>>;
export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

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
  lookupFn?: LookupFn;
  fetchFn?: FetchFn;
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
  readdirFn?: typeof readdirSync;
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
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_URL_REDIRECTS = 5;
const DEFAULT_BATCH_EXCLUDED_EXTS = new Set(['.md']);
const BLOCKED_METADATA_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal', 'metadata']);
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);

const CONTENT_TYPE_EXTENSIONS: Record<string, string> = {
  'text/html': '.html',
  'application/xhtml+xml': '.html',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/json': '.json',
  'application/x-ipynb+json': '.ipynb',
  'application/pdf': '.pdf',
  'application/xml': '.xml',
  'text/xml': '.xml',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
};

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

function validateTimeoutMs(timeoutMs: number, flag = '--timeout'): number {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new CliError(`${flag} must be an integer between 1 and ${MAX_TIMEOUT_MS} (got ${timeoutMs})`, 2);
  }
  return timeoutMs;
}

function parseIpv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    val = (val << 8) | n;
  }
  return val >>> 0;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const n = parseIpv4ToInt(ip);
  if (n === null) return true;
  const inRange = (cidrBase: string, bits: number) => {
    const base = parseIpv4ToInt(cidrBase)!;
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (base & mask);
  };
  return (
    inRange('0.0.0.0', 8) ||
    inRange('10.0.0.0', 8) ||
    inRange('100.64.0.0', 10) ||
    inRange('127.0.0.0', 8) ||
    inRange('169.254.0.0', 16) ||
    inRange('172.16.0.0', 12) ||
    inRange('192.0.0.0', 24) ||
    inRange('192.0.2.0', 24) ||
    inRange('192.168.0.0', 16) ||
    inRange('198.18.0.0', 15) ||
    inRange('198.51.100.0', 24) ||
    inRange('203.0.113.0', 24) ||
    inRange('224.0.0.0', 4)
  );
}

function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.split('%')[0].toLowerCase();
  const kind = isIP(ip);
  if (kind === 4) return isPrivateOrReservedIpv4(ip);
  if (kind !== 6) return true;
  if (ip === '::' || ip === '::1') return true;
  const mappedDotted = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mappedDotted) return isPrivateOrReservedIpv4(mappedDotted[1]);
  const mappedHex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = Number.parseInt(mappedHex[1], 16);
    const lo = Number.parseInt(mappedHex[2], 16);
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isPrivateOrReservedIpv4(v4);
  }
  const firstHextet = Number.parseInt(ip.split(':')[0] || '0', 16);
  if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (includes fd00:ec2::254)
  if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

function parseHttpUrl(value: string): URL | null {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) {
    throw new CliError('Refusing URL with embedded credentials; pass credentials via environment variables.', 2);
  }
  return u;
}

async function validatePublicUrl(value: string, lookupFn: LookupFn): Promise<URL> {
  const u = parseHttpUrl(value);
  if (!u) {
    throw new CliError(`Refusing non-HTTP(S) redirect or URL target: ${value}`, 2);
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    BLOCKED_METADATA_HOSTS.has(host) ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new CliError(`Refusing internal or metadata URL host: ${u.hostname}`, 2);
  }

  if (isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new CliError(`Refusing private, loopback, or link-local IP URL: ${u.hostname}`, 2);
    }
    return u;
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookupFn(host, { all: true });
  } catch (err) {
    throw new CliError(`Failed to resolve URL host ${u.hostname}: ${err instanceof Error ? err.message : String(err)}`, 1);
  }
  if (records.length === 0 || records.some(r => isPrivateOrReservedIp(r.address))) {
    throw new CliError(`Refusing URL whose DNS resolves to a private, loopback, or link-local address: ${u.hostname}`, 2);
  }
  return u;
}

function extensionFromContentType(contentType: string | null): string {
  if (!contentType) return '';
  const mime = contentType.split(';')[0].trim().toLowerCase();
  return CONTENT_TYPE_EXTENSIONS[mime] ?? '';
}

async function fetchPublicUrlWithValidatedRedirects(
  rawUrl: string,
  opts: { timeoutMs: number; lookupFn: LookupFn; fetchFn: FetchFn },
): Promise<{ finalUrl: string; body?: Buffer; contentType: string | null; isYouTube: boolean }> {
  let current = rawUrl;
  for (let hop = 0; hop <= MAX_URL_REDIRECTS; hop++) {
    const parsed = await validatePublicUrl(current, opts.lookupFn);
    const host = parsed.hostname.toLowerCase();
    const res = await opts.fetchFn(current, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        throw new CliError(`Redirect response (${res.status}) missing Location header for ${current}`, 1);
      }
      current = new URL(location, parsed).toString();
      continue;
    }

    if (!res.ok) {
      throw new CliError(`HTTP ${res.status} fetching ${current}`, 1);
    }

    const contentType = res.headers.get('content-type');
    if (YOUTUBE_HOSTS.has(host)) {
      return { finalUrl: current, contentType, isYouTube: true };
    }
    const body = Buffer.from(await res.arrayBuffer());
    return { finalUrl: current, body, contentType, isYouTube: false };
  }
  throw new CliError(`Too many redirects (>${MAX_URL_REDIRECTS}) fetching ${rawUrl}`, 1);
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

async function drainStream(stream: ReadableStream<Uint8Array> | null, signal: AbortSignal): Promise<string> {
  if (!stream) return '';
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) {
    onAbort();
    return '';
  }
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return '';
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // ignore lock release errors after cancel
    }
  }
}

async function runMarkitdownAsync(
  bin: string,
  args: string[],
  opts: { stdinText?: Buffer; timeoutMs?: number } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
  const timeoutMs = validateTimeoutMs(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const proc = Bun.spawn([bin, ...args], {
    stdin: opts.stdinText ? new Uint8Array(opts.stdinText) : 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const ac = new AbortController();
  let timedOut = false;
  let resolveTimeout!: () => void;
  const timeoutPromise = new Promise<void>((res) => {
    resolveTimeout = res;
  });

  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore if already exited
    }
    resolveTimeout();
  }, timeoutMs);

  const stdoutPromise = drainStream(proc.stdout, ac.signal);
  const stderrPromise = drainStream(proc.stderr, ac.signal);

  try {
    const raced = await Promise.race([
      Promise.all([stdoutPromise, stderrPromise, proc.exited]).then(
        ([stdout, stderr, exitCode]) => ({ done: true as const, stdout, stderr, exitCode: exitCode ?? 1 }),
      ),
      timeoutPromise.then(() => ({ done: false as const })),
    ]);
    if (!raced.done || timedOut) {
      return { stdout: '', stderr: '', exitCode: 1, timedOut: true };
    }
    return { stdout: raced.stdout, stderr: raced.stderr, exitCode: raced.exitCode, timedOut: false };
  } finally {
    clearTimeout(timer);
  }
}

/** Extracts Python fenced code blocks from MarkItDown Markdown output (compatibility helper). */
export function extractPythonCodeCells(markdown: string): string {
  const matches = [...markdown.matchAll(/```python\r?\n([\s\S]*?)```/g)];
  return matches.map((m, idx) => `# Cell ${idx + 1}\n${m[1].trimEnd()}`).join('\n\n');
}

/** Extracts Python code cells directly from a `.ipynb` JSON document, ignoring Markdown prose fences. */
export function extractNotebookCodeCells(notebookJson: string): string {
  const parsed = JSON.parse(notebookJson) as {
    metadata?: {
      kernelspec?: { language?: string };
      language_info?: { name?: string };
    };
    cells?: Array<{ cell_type?: string; source?: string | string[] }>;
  };
  if (!Array.isArray(parsed.cells)) {
    throw new CliError('Invalid notebook JSON: missing cells array.', 1);
  }
  const declaredLang = parsed.metadata?.kernelspec?.language ?? parsed.metadata?.language_info?.name;
  if (typeof declaredLang === 'string' && declaredLang.trim().length > 0 && !/^python/i.test(declaredLang.trim())) {
    throw new CliError(`--code-only only supports Python notebooks (found language: ${declaredLang}).`, 2);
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

function lstatOrNull(targetPath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function checkBatchDestinationSafety(
  outputDir: string,
  destination: string,
  overwrite: boolean,
  sourceSet: Set<string>,
): { status: 'planned' | 'skipped' | 'failed'; error?: string } {
  if (sourceSet.has(resolve(destination))) {
    return { status: 'failed', error: `Refusing to overwrite batch input file: ${destination}` };
  }

  const rootStat = lstatOrNull(outputDir);
  if (rootStat?.isSymbolicLink()) {
    return { status: 'failed', error: `Refusing to write through symlink output directory: ${outputDir}` };
  }

  const rel = relative(outputDir, destination);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) {
    return { status: 'failed', error: `Destination escapes output directory: ${destination}` };
  }

  let cur = outputDir;
  let deepestExisting = rootStat ? outputDir : null;
  for (const part of rel.split(sep).filter(Boolean)) {
    cur = join(cur, part);
    const st = lstatOrNull(cur);
    if (!st) break;
    if (st.isSymbolicLink()) {
      return { status: 'failed', error: `Refusing to write through symlink destination: ${cur}` };
    }
    deepestExisting = cur;
  }

  if (rootStat && deepestExisting && deepestExisting !== outputDir) {
    const realRoot = realpathSync(outputDir);
    const realDeep = realpathSync(deepestExisting);
    if (realDeep !== realRoot && !realDeep.startsWith(`${realRoot}${sep}`)) {
      return { status: 'failed', error: `Destination resolves outside output directory: ${destination}` };
    }
  }

  const destStat = lstatOrNull(destination);
  if (destStat && !overwrite) {
    return { status: 'skipped' };
  }
  return { status: 'planned' };
}

function ensureBatchParentDirs(outputDir: string, destination: string): void {
  const rootStat = lstatOrNull(outputDir);
  if (rootStat?.isSymbolicLink()) {
    throw new CliError(`Refusing to write through symlink output directory: ${outputDir}`, 3);
  }
  if (!rootStat) {
    mkdirSync(outputDir, { recursive: true });
  }

  const relParent = relative(outputDir, dirname(destination));
  if (relParent === '..' || relParent.startsWith(`..${sep}`)) {
    throw new CliError(`Destination escapes output directory: ${destination}`, 3);
  }

  let cur = outputDir;
  for (const part of relParent.split(sep).filter(Boolean)) {
    cur = join(cur, part);
    const st = lstatOrNull(cur);
    if (st) {
      if (st.isSymbolicLink()) {
        throw new CliError(`Refusing to write through symlink path component: ${cur}`, 3);
      }
      if (!st.isDirectory()) {
        throw new CliError(`Parent path is not a directory: ${cur}`, 3);
      }
    } else {
      mkdirSync(cur);
    }
  }

  const realRoot = realpathSync(outputDir);
  const realParent = realpathSync(dirname(destination));
  if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${sep}`)) {
    throw new CliError(`Destination resolves outside output directory: ${destination}`, 3);
  }
}

function writeOutputSafely(outputPath: string, content: string, overwrite: boolean, batchRootDir?: string): void {
  if (batchRootDir) {
    ensureBatchParentDirs(batchRootDir, outputPath);
  } else {
    mkdirSync(dirname(outputPath), { recursive: true });
  }

  const existingStat = lstatOrNull(outputPath);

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
    const initialMode = existingStat ? 0o600 : 0o644;
    const fd = openSync(tmpPath, 'wx', initialMode);
    try {
      const buf = Buffer.from(content, 'utf8');
      let written = 0;
      while (written < buf.length) {
        written += writeSync(fd, buf, written, buf.length - written);
      }
    } finally {
      closeSync(fd);
    }

    if (existingStat && overwrite) {
      chmodSync(tmpPath, existingStat.mode & 0o777);
      renameSync(tmpPath, outputPath);
    } else if (overwrite) {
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
  validateTimeoutMs(timeoutMs);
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

  let ver: { stdout: string; stderr: string; exitCode: number; timedOut: boolean };
  try {
    ver = await runMarkitdownAsync(bin, ['--version'], { timeoutMs });
  } catch (err) {
    const errText = err instanceof Error ? err.message : String(err);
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

  let plugins: string[] = [];
  try {
    const pluginRes = await runMarkitdownAsync(bin, ['--list-plugins'], { timeoutMs });
    if (!pluginRes.timedOut && pluginRes.exitCode === 0) {
      plugins = pluginRes.stdout.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0 && !/^installed plugins/i.test(l));
    } else {
      const pluginErr = pluginRes.timedOut
        ? `timed out after ${timeoutMs}ms`
        : (pluginRes.stderr || pluginRes.stdout).trim() || `exited ${pluginRes.exitCode}`;
      hints.push(`markitdown --list-plugins failed (${pluginErr}); plugin discovery unavailable.`);
    }
  } catch (err) {
    const pluginErr = err instanceof Error ? err.message : String(err);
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
export async function convertSingle(opts: ConvertOptions, batchRootDir?: string): Promise<ConvertResult> {
  const timeoutMs = validateTimeoutMs(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const isStdin = opts.target === '-';
  const parsedUrl = !isStdin ? parseHttpUrl(opts.target) : null;
  const isUrl = parsedUrl !== null;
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

  let fetchedUrlResult: { finalUrl: string; body?: Buffer; contentType: string | null; isYouTube: boolean } | null = null;
  if (isUrl) {
    fetchedUrlResult = await fetchPublicUrlWithValidatedRedirects(opts.target, {
      timeoutMs,
      lookupFn: opts.lookupFn ?? lookup,
      fetchFn: opts.fetchFn ?? fetch,
    });
  }

  const effectiveTarget = fetchedUrlResult?.finalUrl ?? resolvedTarget;
  const inferredUrlExt = fetchedUrlResult
    ? (opts.extension ? normalizeExtension(opts.extension) : (extensionFromContentType(fetchedUrlResult.contentType) || inferExtension(effectiveTarget, true) || '.html'))
    : inferExtension(effectiveTarget, isUrl, opts.extension);
  const ext = isUrl ? inferredUrlExt : inferExtension(resolvedTarget, false, opts.extension);

  if (opts.codeOnly && ext !== '.ipynb') {
    throw new CliError('--code-only is only valid for Jupyter notebooks (.ipynb).', 2);
  }

  const outputPath = opts.output ? resolve(opts.output) : null;
  if (outputPath) {
    if (batchRootDir) {
      const check = checkBatchDestinationSafety(batchRootDir, outputPath, Boolean(opts.overwrite), new Set());
      if (check.status === 'failed') {
        throw new CliError(check.error ?? `Unsafe batch output path: ${opts.output}`, 3);
      }
      if (check.status === 'skipped') {
        throw new CliError(`Output already exists (pass --overwrite to replace): ${opts.output}`, 3);
      }
    } else {
      const existingStat = lstatOrNull(outputPath);
      if (existingStat?.isSymbolicLink()) {
        throw new CliError(`Refusing to write through symlink destination: ${opts.output}`, 3);
      }
      if (existingStat && !opts.overwrite) {
        throw new CliError(`Output already exists (pass --overwrite to replace): ${opts.output}`, 3);
      }
    }
  }

  let markdown: string;
  if (opts.codeOnly) {
    let rawNotebookJson: string;
    if (!isStdin && !isUrl) {
      rawNotebookJson = readFileSync(resolvedTarget, 'utf8');
    } else if (isStdin) {
      rawNotebookJson = readFileSync(0, 'utf8');
    } else if (fetchedUrlResult?.body) {
      rawNotebookJson = fetchedUrlResult.body.toString('utf8');
    } else {
      throw new CliError('--code-only requires direct notebook JSON content for URL inputs.', 2);
    }
    try {
      markdown = extractNotebookCodeCells(rawNotebookJson);
    } catch (err) {
      if (err instanceof CliError) throw err;
      throw new CliError(`Failed to parse notebook ${opts.target}: ${err instanceof Error ? err.message : String(err)}`, 1);
    }
  } else {
    const bin = resolveMarkitdownBin(opts.bin);
    if (!bin) {
      throw new CliError("markitdown is not installed. Run: uv tool install 'markitdown[all]'", 1);
    }

    const useFetchedStdin = Boolean(fetchedUrlResult && !fetchedUrlResult.isYouTube);
    const args: string[] = [];
    if (useFetchedStdin) {
      args.push('-x', ext);
    } else if (opts.extension) {
      args.push('-x', normalizeExtension(opts.extension));
    }
    if (opts.charset) args.push('-c', opts.charset);
    if (opts.plugins) args.push('--use-plugins');
    if (opts.docintel) {
      const rawEndpoint = opts.endpoint ?? process.env.AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT;
      if (!rawEndpoint) {
        throw new CliError('Azure Document Intelligence requires --endpoint <url> or AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT.', 2);
      }
      args.push('-d', '-e', validateDocintelEndpoint(rawEndpoint));
    }
    if (!isStdin && !useFetchedStdin) args.push(effectiveTarget);

    const stdinBuffer = isStdin ? Buffer.from(readFileSync(0)) : (useFetchedStdin ? fetchedUrlResult?.body : undefined);
    const res = await runMarkitdownAsync(bin, args, { stdinText: stdinBuffer, timeoutMs });
    if (res.timedOut) {
      throw new CliError(`markitdown timed out after ${timeoutMs}ms for ${opts.target}`, 1);
    }
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout).trim() || `markitdown exited ${res.exitCode}`;
      const hint = diagnoseSpawnError(detail);
      throw new CliError(hint ? `${detail}\nHint: ${hint}` : detail, 1);
    }

    markdown = res.stdout;
  }

  const warnings: string[] = [];
  if (markdown.trim().length === 0) {
    if (ext === '.pdf') {
      throw new CliError('PDF conversion returned empty text; the PDF may be scanned/image-only (try OCR or --docintel).', 1);
    } else if (opts.codeOnly) {
      warnings.push('No Python code cells found in notebook.');
    } else {
      warnings.push(`Conversion returned empty content for ${opts.target}.`);
    }
  }

  if (outputPath) {
    writeOutputSafely(outputPath, markdown, Boolean(opts.overwrite), batchRootDir);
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

function collectFiles(
  dir: string,
  recursive: boolean,
  allowedExts: Set<string> | null,
  readdirFn: typeof readdirSync = readdirSync,
  files: string[] = [],
  dirErrors: Array<{ path: string; error: string }> = [],
): CollectedFiles {
  let entries;
  try {
    entries = readdirFn(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    dirErrors.push({ path: dir, error: err instanceof Error ? err.message : String(err) });
    return { files, dirErrors };
  }

  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (recursive && !entry.name.startsWith('.')) {
        collectFiles(full, recursive, allowedExts, readdirFn, files, dirErrors);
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
    const stem = basename(rel, extname(rel));
    const dirRel = dirname(rel);
    const baseRel = join(dirRel, `${stem}${outExt}`);
    return { source, rel, dirRel, stem, srcExt, outExt, baseRel, useCodeOnly };
  });

  const counts = new Map<string, number>();
  for (const r of raw) counts.set(r.baseRel, (counts.get(r.baseRel) ?? 0) + 1);

  const used = new Set<string>();
  return raw.map((r) => {
    const extTag = r.srcExt.replace(/^\./, '') || 'file';
    let candidate = (counts.get(r.baseRel) ?? 0) > 1
      ? join(r.dirRel, `${r.stem}.${extTag}${r.outExt}`)
      : r.baseRel;

    if (used.has(candidate)) {
      const tagged = join(r.dirRel, `${r.stem}.${extTag}${r.outExt}`);
      if (!used.has(tagged)) {
        candidate = tagged;
      } else {
        let n = 2;
        while (used.has(join(r.dirRel, `${r.stem}.${extTag}-${n}${r.outExt}`))) {
          n++;
        }
        candidate = join(r.dirRel, `${r.stem}.${extTag}-${n}${r.outExt}`);
      }
    }
    used.add(candidate);

    return {
      source: r.source,
      destination: join(outputDir, candidate),
      useCodeOnly: r.useCodeOnly,
    };
  });
}

/** Converts matching files in a directory with bounded async concurrency and collision-safe paths. */
export async function runBatch(opts: BatchOptions): Promise<BatchResult> {
  if (opts.timeoutMs !== undefined) validateTimeoutMs(opts.timeoutMs);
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
  const { files, dirErrors } = collectFiles(inputDir, Boolean(opts.recursive), allowedExts, opts.readdirFn ?? readdirSync);
  const planned = planDestinations(inputDir, outputDir, files, Boolean(opts.codeOnly));
  const sourceSet = new Set(files.map(f => resolve(f)));

  const items: BatchItem[] = new Array(planned.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < planned.length) {
      const idx = cursor++;
      const { source, destination, useCodeOnly } = planned[idx];

      const safety = checkBatchDestinationSafety(outputDir, destination, Boolean(opts.overwrite), sourceSet);
      if (safety.status === 'failed') {
        items[idx] = { source, destination, status: 'failed', error: safety.error };
        continue;
      }
      if (safety.status === 'skipped') {
        items[idx] = { source, destination, status: 'skipped' };
        continue;
      }
      if (opts.dryRun) {
        items[idx] = { source, destination, status: 'planned' };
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
        }, outputDir);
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

function parsePositiveInt(raw: string, flag: string, max?: number): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || (max !== undefined && n > max)) {
    const limitNote = max !== undefined ? ` <= ${max}` : '';
    throw new CliError(`${flag} must be a positive integer${limitNote} (got ${raw})`, 2);
  }
  return n;
}

function writeStdoutAsync(text: string): Promise<void> {
  return new Promise((resolveWrite, rejectWrite) => {
    process.stdout.write(text, (err) => {
      if (err) rejectWrite(err);
      else resolveWrite();
    });
  });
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
    await writeStdoutAsync(`${HELP}\n`);
    return argv.length === 0 ? 2 : 0;
  }

  const [sub, ...rest] = argv;
  try {
    if (sub === 'doctor') {
      let timeoutMs = 15_000;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === '--json') continue;
        else if (a === '--timeout') timeoutMs = parsePositiveInt(takeValue(rest, i++, a), a, MAX_TIMEOUT_MS);
        else if (a.startsWith('-')) throw new CliError(`Unknown flag: ${a}`, 2);
        else throw new CliError(`Unexpected positional argument: ${a}`, 2);
      }
      const report = await runDoctor(undefined, timeoutMs);
      if (json) await writeStdoutAsync(`${JSON.stringify(report, null, 2)}\n`);
      else {
        const lines = [
          `markitdown: ${report.markitdown.found ? `${report.markitdown.path} (${report.markitdown.version ?? 'error'})` : 'not found'}`,
          ...(report.markitdown.error ? [`error: ${report.markitdown.error}`] : []),
          `tools: uv=${report.tools.uv ?? 'no'} pipx=${report.tools.pipx ?? 'no'} pip=${report.tools.pip ?? 'no'} ffmpeg=${report.tools.ffmpeg ?? 'no'}`,
          ...(report.plugins.length ? [`plugins: ${report.plugins.join(', ')}`] : []),
          ...report.hints.map(h => `hint: ${h}`),
        ];
        await writeStdoutAsync(`${lines.join('\n')}\n`);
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
        else if (a === '--timeout') opts.timeoutMs = parsePositiveInt(takeValue(rest, i++, a), a, MAX_TIMEOUT_MS);
        else if (a !== '-' && a.startsWith('-')) throw new CliError(`Unknown flag: ${a}`, 2);
        else if (!target) target = a;
        else throw new CliError(`Unexpected positional argument: ${a}`, 2);
      }
      if (!target) throw new CliError('convert requires <target> (file path, URL, or "-")', 2);

      const res = await convertSingle({ ...opts, target });
      if (json) await writeStdoutAsync(`${JSON.stringify(res, null, 2)}\n`);
      else {
        for (const w of res.warnings) console.error(`WARN: ${w}`);
        if (res.outputPath) {
          await writeStdoutAsync(`Wrote ${res.outputPath} (${res.lines} lines, ${res.chars} chars)\n`);
        } else {
          if (res.truncatedForInline) {
            console.error(`WARN: Output has ${res.lines} lines (exceeds inline threshold); pass -o <path.md> to save to disk.`);
          }
          await writeStdoutAsync(res.markdown ?? '');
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
        else if (a === '--timeout') opts.timeoutMs = parsePositiveInt(takeValue(rest, i++, a), a, MAX_TIMEOUT_MS);
        else if (a.startsWith('-')) throw new CliError(`Unknown flag: ${a}`, 2);
        else pos.push(a);
      }
      if (pos.length !== 2) throw new CliError('batch requires <inputDir> <outputDir>', 2);
      const res = await runBatch({ ...opts, inputDir: pos[0], outputDir: pos[1] });
      if (json) await writeStdoutAsync(`${JSON.stringify(res, null, 2)}\n`);
      else {
        const outLines = [`${res.dryRun ? 'Dry-run' : 'Batch'} complete: total=${res.total} converted=${res.converted} skipped=${res.skipped} failed=${res.failed}`];
        if (res.dryRun) {
          for (const item of res.items) {
            outLines.push(`${item.status.toUpperCase()} ${item.source} -> ${item.destination}`);
          }
        }
        await writeStdoutAsync(`${outLines.join('\n')}\n`);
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
    if (json) await writeStdoutAsync(`${JSON.stringify({ ok: false, error: message, exitCode: code })}\n`);
    else console.error(`ERROR: ${message}`);
    return code;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
