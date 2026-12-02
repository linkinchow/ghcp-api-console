import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { HttpApiError } from '@ghcp/shared';
import type {
  ManagementQuery,
  ProxyErrorDiagnosticDetailDto,
  ProxyErrorDiagnosticRecordDto,
  ProxyErrorDiagnosticSummaryDto,
  ProxyErrorDiagnosticsListResponse,
} from '@ghcp/shared';
import { maskCredentialsInDiagnosticContent } from './credentialMasking.js';
import {
  formatDiagnosticRecord,
  parseDiagnosticLog,
  scanDiagnosticBlocks,
  toDiagnosticSummary,
  type DiagnosticBlockLocation,
} from './humanDiagnosticFormat.js';

const SHARED_INSTANCES_DIR = 'instances';
const SHARED_CLEAR_CUTOFF_FILE = 'diagnostics.clear-cutoff.json';
const INDEX_SUFFIX = '.idx';
const INDEX_VERSION = 1;
const GET_ATTEMPTS = 3;
const READ_CONCURRENCY = 8;
/** Tolerates clock skew between Pods and the file server when skipping files older than a Clear. */
const CLEAR_CUTOFF_MTIME_MARGIN_MS = 5 * 60 * 1000;

export interface ErrorDiagnosticsStoreOptions {
  enabled: boolean;
  directory: string;
  redacted: boolean;
  maxFileBytes: number;
  maxFiles: number;
  shared?: boolean;
  instanceId?: string;
  /**
   * Appends allowed in flight (queued or writing) at once. When the directory stops responding
   * (for example an unreachable NFS share mounted `hard`), writes never settle; beyond this limit
   * new records are dropped and counted instead of piling up in memory. Unset means unbounded.
   */
  maxPendingWrites?: number;
}

export interface ErrorDiagnosticsWriteStats {
  /** Appends queued or being written right now. */
  pending: number;
  /** Appends rejected because the queue was full, since process start. */
  dropped: number;
}

export class ErrorDiagnosticsDisabledError extends Error {
  constructor() {
    super('Proxy error diagnostics collection is disabled.');
    this.name = 'ErrorDiagnosticsDisabledError';
  }
}

export class ErrorDiagnosticsQueueFullError extends Error {
  constructor(readonly stats: ErrorDiagnosticsWriteStats) {
    super(`Proxy error diagnostics write queue is full (${stats.pending} pending); record dropped (${stats.dropped} dropped so far).`);
    this.name = 'ErrorDiagnosticsQueueFullError';
  }
}

function matchesDiagnostic(record: ProxyErrorDiagnosticsListResponse['items'][number], query: ManagementQuery): boolean {
  if (query.ids && !query.ids.includes(record.id)) return false;
  if (query.q && !`${record.id} ${record.identity} ${record.path} ${record.model ?? ''}`.toLowerCase().includes(query.q.toLowerCase())) return false;
  if (query.identity && record.identity !== query.identity) return false;
  if (query.model && !(record.model ?? '').toLowerCase().includes(query.model.toLowerCase())) return false;
  if (query.status && String(record.status) !== query.status) return false;
  if (query.failureCode && record.failureKind !== query.failureCode) return false;
  const timestamp = asSortTimestamp(record.timestamp);
  if ((query.from || query.to) && !Number.isFinite(timestamp)) return false;
  if (query.from && timestamp < Date.parse(query.from)) return false;
  if (query.to && timestamp >= Date.parse(query.to)) return false;
  return true;
}

interface LocatedSummary extends DiagnosticBlockLocation {
  logPath: string;
}

/** One line of a diagnostics.*.log.idx sidecar. */
interface IndexLine {
  v: number;
  offset: number;
  length: number;
  summary: ProxyErrorDiagnosticSummaryDto;
}

interface IndexCacheEntry {
  firstLine: Buffer;
  consumedBytes: number;
  blocks: DiagnosticBlockLocation[];
}

interface ScanCacheEntry {
  blocks: DiagnosticBlockLocation[];
}

/**
 * Stores human-readable diagnostic blocks in size-rotated log files. Every log file has a small
 * JSON-lines sidecar (`<log>.idx`) with each block's byte offset, length and list summary, so
 * listing never reads record bodies and a lookup reads exactly one block.
 *
 * Writes (append, rotate, clear) are serialized per process; reads are not queued behind them.
 * The number of appends in flight can be capped (maxPendingWrites) so a directory that stops
 * answering cannot grow the queue without bound.
 * A read that races a rotation verifies the block it loaded and retries. Log files written before
 * sidecars existed are scanned once by marker and cached by file identity.
 */
export class ErrorDiagnosticsStore {
  private writeQueue: Promise<void> = Promise.resolve();
  private indexCache = new Map<string, IndexCacheEntry>();
  private scanCache = new Map<string, ScanCacheEntry>();
  private pendingAppends = 0;
  private droppedAppends = 0;

  constructor(readonly options: ErrorDiagnosticsStoreOptions) {
    if (this.sharedModeEnabled()) this.sharedInstanceDirectoryPath();
  }

  writeStats(): ErrorDiagnosticsWriteStats {
    return { pending: this.pendingAppends, dropped: this.droppedAppends };
  }

  /**
   * Queues one record. Rejects at once with ErrorDiagnosticsQueueFullError, without queueing, when
   * maxPendingWrites appends are already in flight.
   */
  append(record: ProxyErrorDiagnosticRecordDto): Promise<void> {
    if (!this.options.enabled) return Promise.resolve();
    const limit = this.options.maxPendingWrites;
    if (limit !== undefined && this.pendingAppends >= limit) {
      this.droppedAppends += 1;
      return Promise.reject(new ErrorDiagnosticsQueueFullError(this.writeStats()));
    }
    this.pendingAppends += 1;
    const written = this.serializedWrite(() => this.writeRecord(record));
    const settle = (): void => { this.pendingAppends -= 1; };
    written.then(settle, settle);
    return written;
  }

  private async writeRecord(record: ProxyErrorDiagnosticRecordDto): Promise<void> {
    const directory = this.writeDirectory();
    await mkdir(directory, { recursive: true });
    const block = formatDiagnosticRecord(record);
    const blockBytes = Buffer.byteLength(block);
    const active = this.filePath(directory, 0);
    const activeIndex = indexPath(active);
    let activeBytes = await fileSize(active);
    if (activeBytes > 0 && !await fileExists(activeIndex)) {
      // A log written before index sidecars existed: freeze it as a rotated, scan-once file.
      await this.rotate(directory);
      activeBytes = 0;
    }
    let prefix = activeBytes > 0 && !await endsWithNewline(active, activeBytes) ? '\n' : '';
    if (activeBytes > 0 && activeBytes + Buffer.byteLength(prefix) + blockBytes > this.options.maxFileBytes) {
      await this.rotate(directory);
      activeBytes = 0;
      prefix = '';
    }
    if (activeBytes === 0) await rm(activeIndex, { force: true });
    const offset = activeBytes + Buffer.byteLength(prefix);
    await appendFile(active, `${prefix}${block}`, 'utf8');
    const line: IndexLine = { v: INDEX_VERSION, offset, length: blockBytes, summary: toDiagnosticSummary(record) };
    await appendFile(activeIndex, `${JSON.stringify(line)}\n`, 'utf8');
  }

  list(page = 1, pageSize = 25, query: ManagementQuery = {}): Promise<ProxyErrorDiagnosticsListResponse> {
    const normalizedPage = Math.max(1, Math.trunc(page));
    const normalizedPageSize = Math.min(100, Math.max(1, Math.trunc(pageSize)));
    if (!this.options.enabled) {
      return Promise.resolve({
        enabled: false,
        redacted: this.options.redacted,
        items: [],
        total: 0,
        page: normalizedPage,
        pageSize: normalizedPageSize,
      });
    }
    return this.snapshot().then((items) => this.pageSnapshot(items, { ...query, page: normalizedPage, pageSize: normalizedPageSize }));
  }

  /** All visible summaries, newest first. Reads only index sidecars (plus unindexed legacy bytes). */
  snapshot(): Promise<ProxyErrorDiagnosticsListResponse['items']> {
    if (!this.options.enabled) throw new HttpApiError(503, 'error_diagnostics_disabled', 'Proxy error diagnostics collection is disabled.');
    return this.collectVisibleSummaries().then((located) => located.map((item) => item.summary));
  }

  pageSnapshot(source: ProxyErrorDiagnosticsListResponse['items'], query: ManagementQuery): ProxyErrorDiagnosticsListResponse {
    if (query.status && !/^[1-5]\d\d$/.test(query.status)) throw new HttpApiError(400, 'invalid_status', 'HTTP status must be a three-digit status code.');
    if (query.failureCode && !['http', 'fetch', 'stream'].includes(query.failureCode)) throw new HttpApiError(400, 'invalid_failure_kind', 'Unknown diagnostic failure kind.');
    const sort = (['timestamp', 'identity', 'model', 'status', 'failureKind'] as const).find((key) => key === (query.sort ?? 'timestamp'));
    if (!sort) throw new HttpApiError(400, 'invalid_sort', 'Unknown diagnostic sort field.');
    const direction = query.dir === 'asc' ? 1 : -1;
    const items = source.filter((item) => matchesDiagnostic(item, query)).sort((left, right) => {
      if (sort === 'timestamp') return -direction * compareRecordsNewestFirst(left, right);
      const a = left[sort]; const b = right[sort];
      return direction * ((typeof a === 'number' && typeof b === 'number' ? a - b : String(a ?? '').localeCompare(String(b ?? ''))) || left.id.localeCompare(right.id));
    });
    const pageSize = Math.min(100, Math.max(1, query.pageSize ?? 25));
    const page = Math.min(Math.max(1, query.page ?? 1), Math.max(1, Math.ceil(items.length / pageSize)));
    return { enabled: true, redacted: this.options.redacted, items: items.slice((page - 1) * pageSize, page * pageSize), total: items.length, page, pageSize };
  }

  get(id: string): Promise<ProxyErrorDiagnosticDetailDto | undefined> {
    this.assertEnabled();
    return this.findRecord(id);
  }

  private async findRecord(id: string): Promise<ProxyErrorDiagnosticDetailDto | undefined> {
    for (let attempt = 0; attempt < GET_ATTEMPTS; attempt += 1) {
      const located = (await this.collectVisibleSummaries()).find((item) => item.summary.id === id);
      if (!located) return undefined;
      const block = await readBlock(located);
      if (block === undefined) continue;
      const record = parseDiagnosticLog(block).find((item) => item.id === id);
      if (!record) continue;
      return { ...record, content: maskCredentialsInDiagnosticContent(record.content) };
    }
    return undefined;
  }

  clear(): Promise<void> {
    this.assertEnabled();
    return this.serializedWrite(async () => {
      if (this.sharedModeEnabled()) {
        const cutoffTimestamp = new Date().toISOString();
        await mkdir(this.options.directory, { recursive: true });
        await this.writeSharedCutoff(cutoffTimestamp);
        await this.clearOwnSharedFiles();
        return;
      }
      const clearingDirectory = `${this.options.directory}.clearing-${randomUUID()}`;
      await mkdir(dirname(this.options.directory), { recursive: true });
      try {
        await rename(this.options.directory, clearingDirectory);
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
      await mkdir(this.options.directory, { recursive: true });
      await rm(clearingDirectory, { recursive: true, force: true });
    });
  }

  private assertEnabled(): void {
    if (!this.options.enabled) throw new ErrorDiagnosticsDisabledError();
  }

  private serializedWrite<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(operation, operation);
    this.writeQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async rotate(directory: string): Promise<void> {
    const oldest = this.filePath(directory, this.options.maxFiles - 1);
    await rm(oldest, { force: true });
    await rm(indexPath(oldest), { force: true });
    for (let index = this.options.maxFiles - 2; index >= 0; index -= 1) {
      const from = this.filePath(directory, index);
      const to = this.filePath(directory, index + 1);
      // Move the index first: a reader then sees at worst an unindexed log, which it scans.
      await renameIfExists(indexPath(from), indexPath(to));
      await renameIfExists(from, to);
    }
  }

  /** Newest-first, de-duplicated summaries visible to readers (shared clear cutoff applied). */
  private async collectVisibleSummaries(): Promise<LocatedSummary[]> {
    const shared = this.sharedModeEnabled();
    const clearCutoff = shared ? await this.readSharedClearCutoff() : undefined;
    const directories = shared ? await this.sharedReadDirectories() : [this.options.directory];
    const nextIndexCache = new Map<string, IndexCacheEntry>();
    const nextScanCache = new Map<string, ScanCacheEntry>();
    const logPaths = directories.flatMap((directory) => Array.from(
      { length: this.options.maxFiles },
      (_, fileIndex) => this.filePath(directory, fileIndex),
    ));
    // Files are independent; a few concurrent reads hide per-file NFS round trips while bounding
    // memory (an unindexed legacy file is read whole once, up to PROXY_ERROR_DIAGNOSTICS_MAX_FILE_MB).
    const located = await mapWithConcurrency(logPaths, READ_CONCURRENCY, async (logPath) => ({
      logPath,
      blocks: await this.locateBlocks(logPath, clearCutoff, nextIndexCache, nextScanCache),
    }));
    const byId = new Map<string, LocatedSummary>();
    for (const { logPath, blocks } of located) {
      for (const block of blocks) {
        if (clearCutoff !== undefined && recordAtOrBeforeCutoff(block.summary, clearCutoff)) continue;
        if (!byId.has(block.summary.id)) byId.set(block.summary.id, { ...block, logPath });
      }
    }
    this.indexCache = nextIndexCache;
    this.scanCache = nextScanCache;
    return [...byId.values()].sort((left, right) => compareRecordsNewestFirst(left.summary, right.summary));
  }

  /**
   * Block locations for one log file: the sidecar index (read incrementally), plus a marker scan of
   * any bytes the index does not cover (legacy files, or a write that has not reached the index).
   */
  private async locateBlocks(
    logPath: string,
    clearCutoff: number | undefined,
    nextIndexCache: Map<string, IndexCacheEntry>,
    nextScanCache: Map<string, ScanCacheEntry>,
  ): Promise<DiagnosticBlockLocation[]> {
    const handle = await openIfExists(logPath);
    if (!handle) return [];
    try {
      const logStat = await handle.stat();
      // Every record in a file last modified well before a shared Clear is hidden: skip the file.
      if (clearCutoff !== undefined && logStat.mtimeMs < clearCutoff - CLEAR_CUTOFF_MTIME_MARGIN_MS) return [];
      const indexed = await this.readIndex(indexPath(logPath), nextIndexCache);
      const valid = indexed.filter((block) => block.offset + block.length <= logStat.size);
      const indexedEnd = valid.reduce((end, block) => Math.max(end, block.offset + block.length), 0);
      if (logStat.size - indexedEnd <= 1) return valid;
      const scanKey = `${fileIdentity(logStat, logPath)}:${indexedEnd}:${logStat.size}:${logStat.mtimeMs}`;
      let scanned = this.scanCache.get(scanKey) ?? nextScanCache.get(scanKey);
      if (!scanned) {
        const length = logStat.size - indexedEnd;
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buffer, 0, length, indexedEnd);
        scanned = { blocks: scanDiagnosticBlocks(buffer.subarray(0, bytesRead), indexedEnd) };
      }
      nextScanCache.set(scanKey, scanned);
      return [...valid, ...scanned.blocks];
    } finally {
      await handle.close();
    }
  }

  /** Reads a sidecar index, only fetching bytes appended since the previous read of the same file. */
  private async readIndex(path: string, nextIndexCache: Map<string, IndexCacheEntry>): Promise<DiagnosticBlockLocation[]> {
    const handle = await openIfExists(path);
    if (!handle) return [];
    try {
      const indexStat = await handle.stat();
      const key = fileIdentity(indexStat, path);
      let entry = this.indexCache.get(key) ?? nextIndexCache.get(key);
      if (entry && (indexStat.size < entry.consumedBytes || !await startsWith(handle, entry.firstLine))) {
        entry = undefined;
      }
      entry ??= { firstLine: Buffer.alloc(0), consumedBytes: 0, blocks: [] };
      if (indexStat.size > entry.consumedBytes) {
        const length = indexStat.size - entry.consumedBytes;
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buffer, 0, length, entry.consumedBytes);
        const chunk = buffer.subarray(0, bytesRead);
        const completeBytes = chunk.lastIndexOf(10) + 1;
        if (completeBytes > 0) {
          const blocks = [...entry.blocks, ...parseIndexLines(chunk.toString('utf8', 0, completeBytes))];
          const consumedBytes = entry.consumedBytes + completeBytes;
          let firstLine = entry.firstLine;
          if (entry.consumedBytes === 0) firstLine = Buffer.from(chunk.subarray(0, chunk.indexOf(10) + 1));
          entry = { firstLine, consumedBytes, blocks };
        }
      }
      nextIndexCache.set(key, entry);
      return entry.blocks;
    } finally {
      await handle.close();
    }
  }

  private async sharedReadDirectories(): Promise<string[]> {
    const directories = [this.options.directory];
    const instancesRoot = this.sharedInstancesRoot();
    let entries: Dirent[];
    try {
      entries = await readdir(instancesRoot, { withFileTypes: true });
    } catch (err) {
      if (isNotFound(err)) return directories;
      throw err;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) directories.push(join(instancesRoot, entry.name));
    }
    return directories;
  }

  private async readSharedClearCutoff(): Promise<number | undefined> {
    let content: string;
    try {
      content = await readFile(this.sharedClearCutoffPath(), 'utf8');
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw err;
    }
    const parsed = JSON.parse(content) as { cutoffTimestamp?: unknown };
    if (typeof parsed.cutoffTimestamp !== 'string') {
      throw new Error(`Invalid shared diagnostics clear marker: ${this.sharedClearCutoffPath()}`);
    }
    const cutoff = Date.parse(parsed.cutoffTimestamp);
    if (Number.isNaN(cutoff)) {
      throw new Error(`Invalid shared diagnostics clear timestamp: ${parsed.cutoffTimestamp}`);
    }
    return cutoff;
  }

  private async writeSharedCutoff(cutoffTimestamp: string): Promise<void> {
    const markerPath = this.sharedClearCutoffPath();
    const pendingPath = `${markerPath}.${randomUUID()}.pending`;
    await writeFile(pendingPath, `${JSON.stringify({ cutoffTimestamp })}\n`, 'utf8');
    let renamed = false;
    try {
      await rename(pendingPath, markerPath);
      renamed = true;
    } finally {
      if (!renamed) await rm(pendingPath, { force: true });
    }
  }

  private async clearOwnSharedFiles(): Promise<void> {
    const directory = this.sharedInstanceDirectoryPath();
    for (let fileIndex = 0; fileIndex < this.options.maxFiles; fileIndex += 1) {
      const logPath = this.filePath(directory, fileIndex);
      await rm(indexPath(logPath), { force: true });
      await rm(logPath, { force: true });
    }
  }

  private writeDirectory(): string {
    return this.sharedModeEnabled() ? this.sharedInstanceDirectoryPath() : this.options.directory;
  }

  private sharedModeEnabled(): boolean {
    return this.options.enabled && this.options.shared === true;
  }

  private sharedInstancesRoot(): string {
    return join(this.options.directory, SHARED_INSTANCES_DIR);
  }

  private sharedClearCutoffPath(): string {
    return join(this.options.directory, SHARED_CLEAR_CUTOFF_FILE);
  }

  private sharedInstanceDirectoryPath(): string {
    const sanitized = sanitizeInstanceId(this.options.instanceId);
    if (!sanitized) {
      throw new Error(`Invalid shared diagnostics instance id: ${String(this.options.instanceId)}`);
    }
    const instancesRoot = resolve(this.sharedInstancesRoot());
    const instanceDirectory = resolve(instancesRoot, sanitized);
    const relativePath = relative(instancesRoot, instanceDirectory);
    if (relativePath === '' || relativePath.startsWith('..') || isAbsolute(relativePath)) {
      throw new Error(`Invalid shared diagnostics instance directory: ${sanitized}`);
    }
    return instanceDirectory;
  }

  private filePath(directory: string, index: number): string {
    return join(directory, index === 0 ? 'diagnostics.log' : `diagnostics.${index}.log`);
  }
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await map(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function indexPath(logPath: string): string {
  return `${logPath}${INDEX_SUFFIX}`;
}

function parseIndexLines(content: string): DiagnosticBlockLocation[] {
  const blocks: DiagnosticBlockLocation[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Partial<IndexLine>;
      if (
        parsed.v !== INDEX_VERSION
        || !Number.isSafeInteger(parsed.offset) || parsed.offset! < 0
        || !Number.isSafeInteger(parsed.length) || parsed.length! <= 0
        || typeof parsed.summary?.id !== 'string'
        || typeof parsed.summary.timestamp !== 'string'
      ) continue;
      blocks.push({ summary: parsed.summary, offset: parsed.offset!, length: parsed.length! });
    } catch {
      continue;
    }
  }
  return blocks;
}

/** Reads exactly one block; undefined when the file moved or no longer holds that block. */
async function readBlock(located: LocatedSummary): Promise<string | undefined> {
  const handle = await openIfExists(located.logPath);
  if (!handle) return undefined;
  try {
    const buffer = Buffer.allocUnsafe(located.length);
    const { bytesRead } = await handle.read(buffer, 0, located.length, located.offset);
    if (bytesRead !== located.length) return undefined;
    const block = buffer.toString('utf8');
    if (!block.startsWith(`===== GHCP PROXY ERROR DIAGNOSTIC BEGIN ${located.summary.id} =====\n`)) return undefined;
    return block;
  } finally {
    await handle.close();
  }
}

async function openIfExists(path: string): Promise<Awaited<ReturnType<typeof open>> | undefined> {
  try {
    return await open(path, 'r');
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
}

async function startsWith(handle: Awaited<ReturnType<typeof open>>, prefix: Buffer): Promise<boolean> {
  if (prefix.byteLength === 0) return true;
  const buffer = Buffer.allocUnsafe(prefix.byteLength);
  const { bytesRead } = await handle.read(buffer, 0, prefix.byteLength, 0);
  return bytesRead === prefix.byteLength && buffer.equals(prefix);
}

function fileIdentity(fileStat: { dev: number; ino: number }, path: string): string {
  return fileStat.ino ? `${fileStat.dev}:${fileStat.ino}` : `path:${path}`;
}

async function renameIfExists(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (err) {
    if (isNotFound(err)) return 0;
    throw err;
  }
}

async function endsWithNewline(path: string, size: number): Promise<boolean> {
  const file = await open(path, 'r');
  try {
    const byte = Buffer.allocUnsafe(1);
    await file.read(byte, 0, 1, size - 1);
    return byte[0] === 10;
  } finally {
    await file.close();
  }
}

function isNotFound(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'ENOENT';
}

function sanitizeInstanceId(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().normalize('NFKC');
  if (!normalized) return undefined;
  if (normalized.includes('/') || normalized.includes('\\') || normalized.includes('..')) return undefined;
  const sanitized = normalized
    .replaceAll(/[^A-Za-z0-9._-]+/g, '-')
    .replaceAll(/-+/g, '-')
    .replaceAll(/^[-._]+|[-._]+$/g, '');
  if (!sanitized || sanitized === '.' || sanitized === '..' || sanitized.length > 120) return undefined;
  return sanitized;
}

function recordAtOrBeforeCutoff(record: Pick<ProxyErrorDiagnosticSummaryDto, 'timestamp'>, cutoff: number): boolean {
  const timestamp = Date.parse(record.timestamp);
  return !Number.isNaN(timestamp) && timestamp <= cutoff;
}

function compareRecordsNewestFirst(
  left: Pick<ProxyErrorDiagnosticSummaryDto, 'id' | 'timestamp'>,
  right: Pick<ProxyErrorDiagnosticSummaryDto, 'id' | 'timestamp'>,
): number {
  const leftTime = asSortTimestamp(left.timestamp);
  const rightTime = asSortTimestamp(right.timestamp);
  if (leftTime !== rightTime) return rightTime - leftTime;
  if (left.timestamp !== right.timestamp) return right.timestamp.localeCompare(left.timestamp);
  return right.id.localeCompare(left.id);
}

function asSortTimestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}
