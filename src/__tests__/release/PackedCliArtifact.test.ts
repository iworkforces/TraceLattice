import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

type FixtureManifest = Record<string, unknown>;
type FixtureCase = {
	readonly label: string;
	readonly code: string;
	readonly packSucceeded?: boolean;
	readonly mutate: (root: string, manifest: FixtureManifest) => Promise<void>;
};
type ProcessResult = {
	readonly code: number | null;
	readonly stdout: string;
	readonly stderr: string;
};
/** npm 11 prints an array of results, npm 12 an object keyed by package name. */
type PackShape = 'array' | 'keyed';
type VerifierOptions = {
	readonly loader?: string;
	readonly env?: NodeJS.ProcessEnv;
};

const verifier = fileURLToPath(new URL('../../../scripts/verify-packed-cli.mjs', import.meta.url));
const verifierModuleUrl = new URL('../../../scripts/verify-packed-cli.mjs', import.meta.url).href;
const cleanupModuleUrl = new URL('../../../scripts/packed-cli-cleanup.mjs', import.meta.url).href;
const temporaryRoots: string[] = [];
const packShapes: readonly PackShape[] = ['array', 'keyed'];
/** Fake npm: delegates to the real npm and prints its pack result in the requested JSON shape. */
const npmShimBody = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const { FAKE_NPM_REAL_PATH, FAKE_NPM_PACK_SHAPE, FAKE_NPM_PACK_PATCHES, FAKE_NPM_PACK_TEXT } = process.env;
const child = spawnSync('npm', args, {
  env: { ...process.env, PATH: FAKE_NPM_REAL_PATH },
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
});
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
if (args[0] !== 'pack' || child.status !== 0) {
  process.stdout.write(child.stdout);
} else if (FAKE_NPM_PACK_TEXT !== undefined) {
  process.stdout.write(FAKE_NPM_PACK_TEXT);
} else {
  const [packed] = Object.values(JSON.parse(child.stdout));
  const results = JSON.parse(FAKE_NPM_PACK_PATCHES ?? '[{}]').map((patch) => {
    const result = { ...packed, ...patch };
    for (const [key, value] of Object.entries(patch)) if (value === null) delete result[key];
    return [result.name ?? packed.name, result];
  });
  const output = FAKE_NPM_PACK_SHAPE === 'keyed' ? Object.fromEntries(results) : results.map(([, result]) => result);
  process.stdout.write(JSON.stringify(output));
}
`;
const cliBody = `#!/usr/bin/env bun
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
const config = process.env.TRACELATTICE_CONFIG ? JSON.parse(readFileSync(process.env.TRACELATTICE_CONFIG, 'utf8')) : {};
const dbPath = config.persistence?.options?.dbPath;
const stored = dbPath && existsSync(dbPath) ? JSON.parse(readFileSync(dbPath, 'utf8')) : [];
const dataDir = config.persistence?.backend === 'file' ? config.persistence.options.dataDir : undefined;
const snapshotPath = dataDir ? dataDir + '/snapshot.json' : undefined;
const lockPath = dataDir ? acquireFileLock(dataDir) : undefined;
function ownerAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}
function acquireFileLock(directory) {
  mkdirSync(directory, { recursive: true });
  const lock = realpathSync(directory) + '/.tracelattice-writer.lock';
  if (existsSync(lock)) {
    const owner = JSON.parse(readFileSync(lock + '/owner.json', 'utf8'));
    if (ownerAlive(owner.pid)) {
      console.error("already has an active writer (lock '" + lock + "', owner pid " + owner.pid + ')');
      process.exit(1);
    }
  } else mkdirSync(lock);
  writeFileSync(lock + '/owner.json', JSON.stringify({ pid: process.pid }));
  return lock;
}
function writeSnapshot() {
  const sessions = [...new Set(stored.map((entry) => entry.session_id))];
  const thoughts = sessions.map((sessionId) => ({ sessionId, thoughts: stored.filter((entry) => entry.session_id === sessionId) }));
  writeFileSync(snapshotPath, JSON.stringify({ version: 2, thoughts }));
}
if (snapshotPath && existsSync(snapshotPath)) stored.push(...JSON.parse(readFileSync(snapshotPath, 'utf8')).thoughts.flatMap((record) => record.thoughts));
const initializeResult = { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'tracelattice', version: '1.2.3' } };
const httpSessions = new Map();
let httpThoughts = 0;
function recordHttpThought(owner, input) {
  httpThoughts += 1;
  const session = httpSessions.get(input.session_id);
  if (session && session.owner !== owner) return { code: 'SESSION_ACCESS_DENIED', error: 'Access denied' };
  if (session?.expired) return { code: 'SESSION_EXPIRED' };
  const own = [...httpSessions.values()].filter((entry) => owner !== undefined && entry.owner === owner && !entry.expired);
  if (!session && own.length >= Number(process.env.TRACELATTICE_SESSION_MAX_PER_OWNER ?? 50)) own[0].expired = true;
  const length = (session && !input.reset_state ? session.length : 0) + 1;
  httpSessions.set(input.session_id, { owner, length });
  return { session_id: input.session_id, thought_history_length: length };
}
function serveHttp() {
  const stateful = process.env.TRACELATTICE_STREAMABLE_HTTP_STATEFUL !== 'false';
  let clients = 0;
  const server = createServer(async (request, response) => {
    let body = '';
    try {
      for await (const chunk of request) body += chunk;
    } catch {
      return; // The client is gone, or the stop closed its connection.
    }
    if (request.url === '/metrics') {
      response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
      response.end('sequentialthinking_thought_requests_total{} ' + httpThoughts + '\\n');
      return;
    }
    if (request.method === 'GET') return response.end();
    const message = JSON.parse(body);
    const headers = { 'content-type': 'application/json' };
    let result = initializeResult;
    if (message.method === 'initialize') {
      if (stateful) headers['mcp-session-id'] = 'client-' + ++clients;
    } else {
      const owner = stateful ? request.headers['mcp-session-id'] : undefined;
      result = { content: [{ type: 'text', text: JSON.stringify(recordHttpThought(owner, message.params.arguments)) }] };
    }
    response.writeHead(200, headers).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  process.on('SIGTERM', () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
  server.listen(Number(process.env.TRACELATTICE_STREAMABLE_HTTP_PORT), '127.0.0.1', () => console.error('running on Streamable HTTP transport'));
}
if (config.features?.dagEdges) {
  console.error('Fatal error running server ' + config.features.dagEdges);
  process.exitCode = 1;
} else if (process.argv.includes('--version')) {
  console.log('tracelattice v1.2.3');
} else if (process.env.TRACELATTICE_TRANSPORT_TYPE === 'streamable-http') {
  serveHttp();
} else {
  const lines = createInterface({ input: process.stdin });
  const releaseLock = () => {
    if (lockPath) rmSync(lockPath, { recursive: true, force: true });
  };
  const leave = () => {
    releaseLock();
    process.exit(0);
  };
  lines.on('close', releaseLock);
  process.on('SIGHUP', leave);
  process.stdout.on('error', leave);
  lines.on('line', (line) => {
    const request = JSON.parse(line);
    if (request.method === 'notifications/initialized') return;
    let result;
    if (request.method === 'ping') console.error('Log lines were dropped because they did not fit in the stderr buffer');
    if (request.method === 'initialize') result = initializeResult;
    else if (request.method === 'tools/list') result = { tools: [{ name: 'sequentialthinking_tools' }] };
    else {
      const input = request.params?.arguments;
      const validSession = typeof input?.session_id === 'string' && input.session_id !== '__global__';
      const targetExists = input?.thought_type !== 'verification' || stored.some((entry) => entry.session_id === input.session_id && entry.thought_number === input.verification_target);
      if (validSession && targetExists && dbPath) {
        stored.push(input);
        writeFileSync(dbPath, JSON.stringify(stored));
      }
      if (validSession && targetExists && snapshotPath) {
        stored.push(input);
        writeSnapshot();
      }
      const errorText = validSession ? 'verification_target ' + input.verification_target + ' is missing in session history' : 'invalid session';
      result = validSession && targetExists
        ? { content: [{ type: 'text', text: JSON.stringify({ session_id: input.session_id }) }] }
        : { isError: true, content: [{ type: 'text', text: errorText }] };
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
  });
}
`;
const libraryBody = `import { createServer as createNodeServer } from 'node:http';
export class HttpTransport {
  constructor(options = {}) {
    this.port = options.port ?? 9108;
    this.host = options.host ?? '127.0.0.1';
    this.path = options.path ?? '/messages';
    this.receiver = null;
    this.server = createNodeServer(async (request, response) => {
      if (request.method !== 'POST' || request.url !== this.path) {
        response.writeHead(404).end();
        return;
      }
      let body = '';
      for await (const chunk of request) body += chunk;
      const message = JSON.parse(body);
      const result = await this.receiver.receive(message, { sessionInfo: {} });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(result));
    });
  }
  get kind() { return 'http'; }
  get clientCount() { return 0; }
  get isShuttingDown() { return false; }
  get serverUrl() { return \`http://\${this.host}:\${this.port}\`; }
  async connect(receiver) {
    this.receiver = receiver;
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, resolve);
    });
  }
  async stop() {
    if (!this.server.listening) return;
    await new Promise((resolve, reject) => this.server.close((error) => error ? reject(error) : resolve()));
  }
}
export function createHttpTransport(options = {}) { return new HttpTransport(options); }
export class ToolAwareSequentialThinkingServer {
  constructor(options = {}) { this.refresh = undefined; this.backend = options.persistenceBackend; }
  refreshDiscovery() {
    this.refresh ??= Promise.resolve({ tools: 1, skills: 1 });
    return this.refresh;
  }
  getBranches(sessionId) {
    if (typeof sessionId !== 'string') throw new TypeError('sessionId is required');
    return {};
  }
  async processThought(input) {
    if (typeof input.session_id !== 'string' || input.session_id === '__global__') {
      return { isError: true, content: [{ type: 'text', text: 'invalid session' }] };
    }
    await this.backend?.saveThoughtForSession(input.session_id, input);
    return { content: [{ type: 'text', text: JSON.stringify({ session_id: input.session_id }) }] };
  }
  async stop() {}
  async dispose() {}
}
export async function createServer(options = {}) { return new ToolAwareSequentialThinkingServer(options); }
export async function initializeServer() { return createServer(); }
export const ERROR_CODES = Object.freeze({
  TRANSPORT_STOP_TIMEOUT: 'TRANSPORT_STOP_TIMEOUT',
  PERSISTENCE_WRITE_TIMEOUT: 'PERSISTENCE_WRITE_TIMEOUT',
  PERSISTENCE_DRAIN: 'PERSISTENCE_DRAIN',
  SESSION_LIFECYCLE_CLOSED: 'SESSION_LIFECYCLE_CLOSED',
  SERVER_STOP_TIMEOUT: 'SERVER_STOP_TIMEOUT',
});
export class SequentialThinkingError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}
export class TransportStopTimeoutError extends SequentialThinkingError {
  constructor(timeoutMs, abandonedRequests) {
    super('Transport stop timed out', ERROR_CODES.TRANSPORT_STOP_TIMEOUT);
    this.timeoutMs = timeoutMs;
    this.abandonedRequests = abandonedRequests;
  }
}
export class PersistenceWriteTimeoutError extends SequentialThinkingError {
  constructor(timeoutMs, call, lateOutcome) {
    super('Persistence write timed out', ERROR_CODES.PERSISTENCE_WRITE_TIMEOUT);
    this.timeoutMs = timeoutMs;
    this.call = call;
    this.lateOutcome = lateOutcome;
  }
}
export class PersistenceDrainError extends SequentialThinkingError {
  constructor(failures) {
    super('Persistence drain failed', ERROR_CODES.PERSISTENCE_DRAIN);
    this.failures = failures;
  }
}
export class SessionLifecycleClosedError extends SequentialThinkingError {
  constructor(sessionId, phase) {
    super('Lifecycle admission closed', ERROR_CODES.SESSION_LIFECYCLE_CLOSED);
    this.sessionId = sessionId;
    this.phase = phase;
  }
}
export class ServerStopTimeoutError extends SequentialThinkingError {
  constructor(phase, timeoutMs, pending) {
    super('Server stop timed out', ERROR_CODES.SERVER_STOP_TIMEOUT);
    this.phase = phase;
    this.timeoutMs = timeoutMs;
    this.pending = pending;
  }
}
export function isErrorCode(err, code) { return err instanceof SequentialThinkingError && err.code === code; }
`;
const libraryDeclarations = `export type TransportKind = 'http' | 'streamable-http';
export interface TransportOptions {
  readonly port?: number;
  readonly host?: string;
  readonly enableRateLimit?: boolean;
}
export interface HttpTransportOptions extends TransportOptions { readonly path?: string; }
export interface ITransport {
  readonly kind: TransportKind;
  readonly clientCount: number;
  readonly isShuttingDown: boolean;
  readonly serverUrl: string;
  connect(server: object): Promise<void>;
  stop(timeout?: number): Promise<void>;
}
export declare class HttpTransport implements ITransport {
  constructor(options?: HttpTransportOptions);
  readonly kind: 'http';
  readonly clientCount: number;
  readonly isShuttingDown: boolean;
  readonly serverUrl: string;
  connect(server: object): Promise<void>;
  stop(timeout?: number): Promise<void>;
}
export declare function createHttpTransport(options?: HttpTransportOptions): HttpTransport;
export type SessionId = string & { readonly session: unique symbol };
export type ThoughtId = string & { readonly thought: unique symbol };
export type BranchId = string & { readonly branch: unique symbol };
export interface ThoughtData { readonly id?: ThoughtId; readonly retracted?: boolean; }
export interface Edge { readonly from: ThoughtId; readonly to: ThoughtId; }
export interface Summary { readonly id: string; }
export interface PersistedBranchRecord { readonly branchId: BranchId; readonly thoughts: readonly ThoughtData[]; }
export interface PersistedSessionRecord {
  readonly sessionId: SessionId;
  readonly history: readonly ThoughtData[];
  readonly branches: readonly PersistedBranchRecord[];
  readonly edges: readonly Edge[];
  readonly summaries: readonly Summary[];
}
export interface PersistenceRestoreRead { readonly sessions: readonly PersistedSessionRecord[]; }
export interface PersistenceBackend {
  saveThoughtForSession(session: SessionId, thought: ThoughtData): Promise<void>;
  saveBacktrackForSession(session: SessionId, thought: ThoughtData, target: ThoughtId): Promise<void>;
  loadHistoryForSession(session: SessionId): Promise<ThoughtData[]>;
  saveBranchForSession(session: SessionId, branch: BranchId, thoughts: readonly ThoughtData[]): Promise<void>;
  deleteBranchForSession(session: SessionId, branch: BranchId): Promise<void>;
  loadBranchForSession(session: SessionId, branch: BranchId): Promise<ThoughtData[] | undefined>;
  listBranchesForSession(session: SessionId): Promise<BranchId[]>;
  listSessions(): Promise<SessionId[]>;
  loadAllSessionsForRestore(): Promise<PersistenceRestoreRead>;
  healthy(): Promise<boolean>;
  clearSession(session: SessionId): Promise<void>;
  clearAll(): Promise<void>;
  saveEdges(session: SessionId, edges: readonly Edge[]): Promise<void>;
  loadEdges(session: SessionId): Promise<Edge[]>;
  saveSummaries(session: SessionId, summaries: readonly Summary[]): Promise<void>;
  loadSummaries(session: SessionId): Promise<Summary[]>;
  close(): Promise<void>;
}
export interface ServerOptions { readonly persistenceBackend?: PersistenceBackend; readonly autoDiscover?: boolean; readonly loadFromPersistence?: boolean; }
export interface IToolAwareSequentialThinkingServer {
  refreshDiscovery(): Promise<{ tools: number; skills: number }>;
  getBranches(sessionId: string): Record<string, readonly object[]>;
  processThought(input: { readonly session_id: string; readonly thought: string; readonly thought_number: number; readonly total_thoughts: number }): Promise<{ readonly content: readonly { readonly type: 'text'; readonly text: string }[]; readonly isError?: boolean }>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
}
export declare class ToolAwareSequentialThinkingServer implements IToolAwareSequentialThinkingServer {
  static create(options?: ServerOptions): Promise<ToolAwareSequentialThinkingServer>;
  refreshDiscovery(): Promise<{ tools: number; skills: number }>;
  getBranches(sessionId: string): Record<string, readonly object[]>;
  processThought(input: { readonly session_id: string; readonly thought: string; readonly thought_number: number; readonly total_thoughts: number }): Promise<{ readonly content: readonly { readonly type: 'text'; readonly text: string }[]; readonly isError?: boolean }>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
}
export declare function createServer(options?: ServerOptions): Promise<ToolAwareSequentialThinkingServer>;
export declare function initializeServer(): Promise<ToolAwareSequentialThinkingServer>;
export declare const ERROR_CODES: {
  readonly TRANSPORT_STOP_TIMEOUT: 'TRANSPORT_STOP_TIMEOUT';
  readonly PERSISTENCE_WRITE_TIMEOUT: 'PERSISTENCE_WRITE_TIMEOUT';
  readonly PERSISTENCE_DRAIN: 'PERSISTENCE_DRAIN';
  readonly SESSION_LIFECYCLE_CLOSED: 'SESSION_LIFECYCLE_CLOSED';
  readonly SERVER_STOP_TIMEOUT: 'SERVER_STOP_TIMEOUT';
};
export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
export declare class SequentialThinkingError extends Error {
  readonly code: ErrorCode;
  constructor(message: string, code: ErrorCode);
}
export declare class TransportStopTimeoutError extends SequentialThinkingError {
  readonly timeoutMs: number;
  readonly abandonedRequests: number | null;
  constructor(timeoutMs: number, abandonedRequests: number | null);
}
export type PersistenceCallOutcome =
  | { readonly kind: 'fulfilled' }
  | { readonly kind: 'rejected'; readonly reason: unknown };
export type PersistenceTimedOutCall =
  | { readonly kind: 'clearSession'; readonly sessionId: SessionId }
  | { readonly kind: 'clearAll' }
  | { readonly kind: 'close' };
export declare class PersistenceWriteTimeoutError extends SequentialThinkingError {
  readonly timeoutMs: number;
  readonly call: PersistenceTimedOutCall;
  readonly lateOutcome: Promise<PersistenceCallOutcome>;
  constructor(timeoutMs: number, call: PersistenceTimedOutCall, lateOutcome: Promise<PersistenceCallOutcome>);
}
export type PersistenceWorkFailure = {
  readonly kind: 'thought';
  readonly token: string;
  readonly sessionId: SessionId;
  readonly attempts: number;
  readonly cause: unknown;
};
export declare class PersistenceDrainError extends SequentialThinkingError {
  readonly failures: readonly PersistenceWorkFailure[];
  constructor(failures: readonly PersistenceWorkFailure[]);
}
export type SessionLifecycleClosedPhase = 'resetting' | 'shutting_down' | 'stopped';
export declare class SessionLifecycleClosedError extends SequentialThinkingError {
  readonly sessionId: SessionId;
  readonly phase: SessionLifecycleClosedPhase;
  constructor(sessionId: SessionId, phase: SessionLifecycleClosedPhase);
}
export type ServerStopPhase = 'operations' | 'discovery' | 'flush';
export declare class ServerStopTimeoutError extends SequentialThinkingError {
  readonly phase: ServerStopPhase;
  readonly timeoutMs: number;
  readonly pending: number | null;
  constructor(phase: ServerStopPhase, timeoutMs: number, pending: number | null, detail?: string);
}
export declare function isErrorCode<C extends ErrorCode>(err: unknown, code: C): err is SequentialThinkingError & { readonly code: C };
`;

const cases: readonly FixtureCase[] = [
	{
		label: 'SQLite backend failing to restore its written thought',
		code: 'PACKED_SQLITE_RESTORE_FAILED',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody.replace(
					"const stored = dbPath && existsSync(dbPath) ? JSON.parse(readFileSync(dbPath, 'utf8')) : [];",
					'const stored = [];'
				)
			),
	},
	{
		label: 'File backend refusing to reclaim a killed owner lock',
		code: 'PACKED_FILE_LOCK_FAILED',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody.replace("return error.code !== 'ESRCH';", 'return true;')
			),
	},
	{
		label: 'File backend admitting a second writer beside a live owner',
		code: 'PACKED_FILE_LOCK_FAILED',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody.replace('if (ownerAlive(owner.pid)) {', 'if (false) {')
			),
	},
	{
		label: 'File live-owner rejection without the owner pid',
		code: 'PACKED_FILE_LOCK_FAILED',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody.replace(`"', owner pid " + owner.pid + ')'`, `"')"`)
			),
	},
	{
		label: 'packed CLI letting another HTTP client extend a thought session',
		code: 'PACKED_HTTP_FAILED: append by another client',
		mutate: async (root) =>
			writeFile(join(root, 'dist/cli.js'), cliBody.replace('session.owner !== owner', 'false')),
	},
	{
		label: 'packed CLI letting another HTTP client reset a thought session',
		code: 'PACKED_HTTP_FAILED: reset by another client',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody.replace('session.owner !== owner', 'session.owner !== owner && !input.reset_state')
			),
	},
	{
		label: 'packed CLI naming the owner of a refused thought session',
		code: 'PACKED_HTTP_FAILED: refused append names the transport session of the owner',
		mutate: async (root) =>
			writeFile(join(root, 'dist/cli.js'), cliBody.replace("'Access denied'", 'session.owner')),
	},
	{
		label: 'packed CLI ignoring the session limit of an HTTP client',
		code: 'PACKED_HTTP_FAILED: oldest session of a client over its limit',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody.replace('own[0].expired = true', 'own[0].expired = false')
			),
	},
	{
		label: 'packed CLI giving stateless requests an owner each',
		code: 'PACKED_HTTP_FAILED: second stateless thought',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody.replace(
					"request.headers['mcp-session-id'] : undefined",
					"request.headers['mcp-session-id'] : {}"
				)
			),
	},
	{
		label: 'packed CLI serving no metrics over HTTP',
		code: 'PACKED_HTTP_FAILED: GET /metrics answered 404',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody.replace(
					"response.writeHead(200, { 'content-type': 'text/plain",
					"response.writeHead(404, { 'content-type': 'text/plain"
				)
			),
	},
	{
		label: 'packed CLI serving metrics that miss a thought',
		code: 'PACKED_HTTP_FAILED: thought counter went from 0 to 0 after one thought',
		mutate: async (root) =>
			writeFile(join(root, 'dist/cli.js'), cliBody.replace('httpThoughts += 1;', '')),
	},
	{
		label: 'packed CLI that stops answering when nobody reads its stderr',
		code: 'PACKED_STDERR_FAILED: stderr check failed: PackedCliError: tools/call response timed out',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody.replace(
					"if (request.method === 'notifications/initialized') return;",
					"if (request.method === 'notifications/initialized' || request.id === 'unread-1500') return;"
				)
			),
	},
	{
		label: 'packed CLI that hides how many log lines it dropped',
		code: 'PACKED_STDERR_FAILED: stderr check failed: PackedCliError: log line with the number of dropped lines timed out',
		mutate: async (root) =>
			writeFile(join(root, 'dist/cli.js'), cliBody.replace('Log lines were dropped', 'Dropped')),
	},
	{
		label: 'packed CLI that cuts a long startup error',
		code: 'PACKED_STDERR_FAILED: stderr check failed: PackedCliError: refused start exited 1',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody.replace('+ config.features.dagEdges', '+ config.features.dagEdges.slice(0, 65536)')
			),
	},
	{
		label: 'packed CLI that dies of a hangup',
		code: 'PACKED_DRAIN_FAILED: hangup did not drain: PackedCliError: CLI exited SIGHUP',
		mutate: async (root) =>
			writeFile(join(root, 'dist/cli.js'), cliBody.replace("process.on('SIGHUP', leave);", '')),
	},
	{
		label: 'packed CLI that leaves its writer lock behind after a hangup',
		code: 'PACKED_DRAIN_FAILED: hangup did not drain: PackedCliError: the writer lock was left behind',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody.replace(
					"process.on('SIGHUP', leave);",
					"process.on('SIGHUP', () => process.exit(0));"
				)
			),
	},
	{
		label: 'packed CLI that dies of a closed stdout',
		code: 'PACKED_DRAIN_FAILED: closed stdout did not drain: PackedCliError: CLI exited 1',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody.replace(
					"process.stdout.on('error', leave);",
					"process.stdout.on('error', () => process.exit(1));"
				)
			),
	},
	{
		label: 'packed CLI that loses an accepted thought at a hangup',
		code: 'PACKED_DRAIN_FAILED: hangup did not drain: PackedCliError: the accepted thought was lost',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody.replace(
					'        writeSnapshot();',
					'        if (config.persistenceFlushInterval < 1000) writeSnapshot();'
				)
			),
	},
	{
		label: 'packed CLI waiting for stalled HTTP clients when it stops',
		code: 'PACKED_HTTP_FAILED: stop with stalled clients',
		mutate: async (root) =>
			writeFile(join(root, 'dist/cli.js'), cliBody.replace('server.closeAllConnections();', '')),
	},
	{
		label: 'missing CLI',
		code: 'PACKED_CLI_MISSING',
		mutate: async (root) => rm(join(root, 'dist/cli.js')),
	},
	{
		label: 'missing root import',
		code: 'PACKED_EXPORT_MISSING: . import',
		mutate: async (_root, manifest) => {
			manifest.exports = { '.': { types: './dist/lib.d.ts' }, './package.json': './package.json' };
		},
	},
	{
		label: 'physically missing root import target',
		code: 'PACKED_EXPORT_MISSING: . import',
		mutate: async (root) => rm(join(root, 'dist/lib.js')),
	},
	{
		label: 'missing root types',
		code: 'PACKED_EXPORT_MISSING: . types',
		mutate: async (_root, manifest) => {
			manifest.exports = { '.': { import: './dist/lib.js' }, './package.json': './package.json' };
		},
	},
	{
		label: 'physically missing root types target',
		code: 'PACKED_EXPORT_MISSING: . types',
		mutate: async (root) => rm(join(root, 'dist/lib.d.ts')),
	},
	{
		label: 'missing package export',
		code: 'PACKED_EXPORT_MISSING: ./package.json',
		mutate: async (_root, manifest) => {
			manifest.exports = {
				'.': { types: './dist/lib.d.ts', import: './dist/lib.js' },
			};
		},
	},
	{
		label: 'missing bin key',
		code: 'PACKED_BIN_MISSING: tracelattice',
		mutate: async (_root, manifest) => {
			manifest.bin = { other: './dist/cli.js' };
		},
	},
	{
		label: 'absolute bin',
		code: 'PACKED_BIN_INVALID',
		mutate: async (_root, manifest) => {
			manifest.bin = { tracelattice: '/dist/cli.js' };
		},
	},
	{
		label: 'traversal bin',
		code: 'PACKED_BIN_INVALID',
		mutate: async (_root, manifest) => {
			manifest.bin = { tracelattice: '../cli.js' };
		},
	},
	{
		label: 'non-string bin',
		code: 'PACKED_BIN_INVALID',
		mutate: async (_root, manifest) => {
			manifest.bin = { tracelattice: 42 };
		},
	},
	{
		label: 'wrong shebang',
		code: 'PACKED_CLI_SHEBANG',
		mutate: async (root) => writeFile(join(root, 'dist/cli.js'), cliBody.replace('bun', 'node')),
	},
	{
		label: 'missing shebang',
		code: 'PACKED_CLI_SHEBANG',
		mutate: async (root) =>
			writeFile(join(root, 'dist/cli.js'), cliBody.slice(cliBody.indexOf('\n') + 1)),
	},
	{
		label: 'wrong package name',
		code: 'PACKED_NAME_INVALID',
		mutate: async (_root, manifest) => {
			manifest.name = 'not-tracelattice';
		},
	},
	{
		label: 'missing publish files contract',
		code: 'PACKED_FILES_INVALID',
		mutate: async (_root, manifest) => {
			delete manifest.files;
		},
	},
	{
		label: 'traversing publish file entry',
		code: 'PACKED_FILES_INVALID',
		mutate: async (_root, manifest) => {
			manifest.files = ['dist', 'README.md', 'LICENSE', '../outside'];
		},
	},
	{
		label: 'broken runtime root export with library file present',
		code: 'PACKED_LIBRARY_RUNTIME_FAILED',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/lib.js'),
				libraryBody.replace('export function createHttpTransport', 'function createHttpTransport')
			),
	},
	{
		label: 'broken root declaration with declaration file present',
		code: 'PACKED_LIBRARY_TYPES_FAILED',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/lib.d.ts'),
				libraryDeclarations.replace(
					'export declare function createHttpTransport(options?: HttpTransportOptions): HttpTransport;\n',
					''
				)
			),
	},
	{
		label: 'removed registry alias in build output',
		code: 'BUILD_CURRENT_CONTRACT_INVALID',
		packSucceeded: false,
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/lib.d.ts'),
				`${libraryDeclarations}\nexport declare function addTool(value: unknown): void;\n`
			),
	},
	{
		label: 'retired global session symbol in build output',
		code: 'BUILD_CURRENT_CONTRACT_INVALID',
		packSucceeded: false,
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/lib.js'),
				`${libraryBody}\nexport const GLOBAL_SESSION_ID = '__global__';\n`
			),
	},
	{
		label: 'retired global session accepted by a constructor in build output',
		code: 'BUILD_CURRENT_CONTRACT_INVALID',
		packSucceeded: false,
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/lib.js'),
				`${libraryBody}\nfunction asSessionId(value) { return value; }\nexport const defaultSession = asSessionId('__global__');\n`
			),
	},
	{
		label: 'optional public thought session declaration in build output',
		code: 'BUILD_CURRENT_CONTRACT_INVALID',
		packSucceeded: false,
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/lib.d.ts'),
				libraryDeclarations.replace(
					'getBranches(sessionId: string)',
					'getBranches(sessionId?: string)'
				)
			),
	},
	{
		label: 'thought session fallback in build output',
		code: 'BUILD_CURRENT_CONTRACT_INVALID',
		packSucceeded: false,
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/lib.js'),
				`${libraryBody}\nexport function fallback(input) { return input.session_id ?? 'default-session'; }\n`
			),
	},
	{
		label: 'packed CLI accepting an omitted thought session',
		code: 'PACKED_PROTOCOL_INVALID',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody
					.replace(
						"typeof input?.session_id === 'string' && input.session_id !== '__global__'",
						"input === undefined || input.session_id !== '__global__'"
					)
					.replace('JSON.stringify({ session_id: input.session_id })', 'JSON.stringify({})')
			),
	},
	{
		label: 'packed CLI accepting the retired thought session',
		code: 'PACKED_PROTOCOL_INVALID',
		mutate: async (root) =>
			writeFile(
				join(root, 'dist/cli.js'),
				cliBody.replace(
					"typeof input?.session_id === 'string' && input.session_id !== '__global__'",
					"typeof input?.session_id === 'string'"
				)
			),
	},
];

type MalformedPack = {
	readonly label: string;
	readonly code: 'PACK_RESULT_INVALID' | 'PACK_TARBALL_INVALID';
	readonly env: NodeJS.ProcessEnv;
};
const malformedPacks: readonly MalformedPack[] = [
	{ label: 'no result', code: 'PACK_RESULT_INVALID', env: { FAKE_NPM_PACK_PATCHES: '[]' } },
	{
		label: 'two results',
		code: 'PACK_RESULT_INVALID',
		env: { FAKE_NPM_PACK_PATCHES: '[{},{"name":"second-package"}]' },
	},
	{
		label: 'a result without a filename',
		code: 'PACK_RESULT_INVALID',
		env: { FAKE_NPM_PACK_PATCHES: '[{"filename":null}]' },
	},
	{
		label: 'a result without a name',
		code: 'PACK_RESULT_INVALID',
		env: { FAKE_NPM_PACK_PATCHES: '[{"name":null}]' },
	},
	{
		label: 'text that is not JSON',
		code: 'PACK_RESULT_INVALID',
		env: { FAKE_NPM_PACK_TEXT: 'npm notice packed' },
	},
	{
		label: 'a tarball outside the pack root',
		code: 'PACK_TARBALL_INVALID',
		env: { FAKE_NPM_PACK_PATCHES: '[{"filename":"../escaped.tgz"}]' },
	},
];
const validFixture: FixtureCase = {
	label: 'current explicit session contract',
	code: '',
	mutate: async () => undefined,
};

async function createFixture(fixtureCase: FixtureCase): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), 'tracelattice-packed-fixture-'));
	temporaryRoots.push(root);
	await mkdir(join(root, 'dist'));
	await writeFile(join(root, 'README.md'), 'fixture\n');
	await writeFile(join(root, 'LICENSE'), 'fixture\n');
	await writeFile(join(root, 'dist/lib.js'), libraryBody);
	await writeFile(join(root, 'dist/lib.d.ts'), libraryDeclarations);
	await writeFile(join(root, 'dist/cli.js'), cliBody);
	await chmod(join(root, 'dist/cli.js'), 0o755);
	const manifest: FixtureManifest = {
		name: '@iworkforces/tracelattice',
		version: '1.2.3',
		type: 'module',
		main: 'dist/lib.js',
		types: 'dist/lib.d.ts',
		exports: {
			'.': { types: './dist/lib.d.ts', import: './dist/lib.js' },
			'./package.json': './package.json',
		},
		bin: { tracelattice: './dist/cli.js' },
		files: ['dist', 'README.md', 'LICENSE'],
	};
	await fixtureCase.mutate(root, manifest);
	await writeFile(join(root, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
	return root;
}

async function createShimEnvironment(packShape: PackShape): Promise<NodeJS.ProcessEnv> {
	const runtimeRoot = await mkdtemp(join(tmpdir(), 'tracelattice-bun-runtime-'));
	temporaryRoots.push(runtimeRoot);
	await symlink(process.execPath, join(runtimeRoot, 'bun'));
	await writeFile(join(runtimeRoot, 'npm'), npmShimBody);
	await chmod(join(runtimeRoot, 'npm'), 0o755);
	const realPath = process.env.PATH ?? '';
	return {
		...process.env,
		PATH: `${runtimeRoot}${delimiter}${realPath}`,
		FAKE_NPM_REAL_PATH: realPath,
		FAKE_NPM_PACK_SHAPE: packShape,
	};
}

function perPackShape<T extends object>(entries: readonly T[]) {
	return packShapes.flatMap((packShape) => entries.map((entry) => ({ ...entry, packShape })));
}

async function runVerifier(
	packageDirectory: string,
	{ loader, env }: VerifierOptions = {}
): Promise<ProcessResult> {
	const nodeArguments = loader
		? ['--experimental-loader', loader, verifier, '--package-dir', packageDirectory]
		: [verifier, '--package-dir', packageDirectory];
	const child = spawn(process.execPath, nodeArguments, {
		stdio: ['ignore', 'pipe', 'pipe'],
		env: env ?? (await createShimEnvironment('array')),
	});
	let stdout = '';
	let stderr = '';
	child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
		stderr += chunk;
	});
	const timeout = setTimeout(() => child.kill('SIGKILL'), 120_000);
	return new Promise((resolve, reject) => {
		child.once('error', reject);
		child.once('close', (code) => {
			clearTimeout(timeout);
			resolve({ code, stdout, stderr });
		});
	});
}

async function createCleanupFailureLoader(): Promise<string> {
	const loaderRoot = await mkdtemp(join(tmpdir(), 'tracelattice-cleanup-loader-'));
	temporaryRoots.push(loaderRoot);
	const loader = join(loaderRoot, 'cleanup-failure-loader.mjs');
	await writeFile(
		loader,
		`const cleanupModuleUrl = ${JSON.stringify(cleanupModuleUrl)};
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'node:fs/promises' && context.parentURL === cleanupModuleUrl) {
    return { url: 'cleanup-failure:fs-promises', shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (url !== 'cleanup-failure:fs-promises') return nextLoad(url, context);
  return {
    format: 'module',
    shortCircuit: true,
    source: \`import * as fs from 'node:fs/promises';
import { basename } from 'node:path';
export const { access, mkdtemp, readFile, readdir, writeFile } = fs;
let rejected = false;
export async function rm(path, options) {
  if (!rejected && typeof path === 'string' && basename(path).startsWith('tracelattice-consumer-')) {
    rejected = true;
    await fs.rm(path, options);
    throw new Error('injected consumer cleanup rejection');
  }
  return fs.rm(path, options);
}\`,
  };
}
`
	);
	return loader;
}

async function createValidatorFailureLoader(cleanupFailure = false): Promise<string> {
	const loaderRoot = await mkdtemp(join(tmpdir(), 'tracelattice-validator-loader-'));
	temporaryRoots.push(loaderRoot);
	const loader = join(loaderRoot, 'validator-failure-loader.mjs');
	await writeFile(
		loader,
		`const verifierModuleUrl = ${JSON.stringify(verifierModuleUrl)};
export async function resolve(specifier, context, nextResolve) {
  if (specifier === './validate-release-receipt.mjs' && context.parentURL === verifierModuleUrl) {
    return { url: 'validator-failure:module', shortCircuit: true };
  }
  if (${cleanupFailure} && specifier === 'node:fs/promises' && context.parentURL === verifierModuleUrl) {
    return { url: 'validator-failure:fs-promises', shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (url === 'validator-failure:module') {
    return {
      format: 'module',
      shortCircuit: true,
      source: \`import { readdir } from 'node:fs/promises';
export async function validateReleaseReceipt({ artifactDirectory }) {
  const entries = (await readdir(artifactDirectory)).sort();
  if (entries.join(',') !== 'SHA256SUMS,iworkforces-tracelattice-1.2.3.tgz,verification.json') {
    throw new Error('validator ran before preservation completed');
  }
  throw new Error('injected release receipt rejection');
}\`,
    };
  }
  if (url === 'validator-failure:fs-promises') {
    return {
      format: 'module',
      shortCircuit: true,
      source: \`import * as fs from 'node:fs/promises';
import { basename } from 'node:path';
export const { copyFile, lstat, mkdir, readdir, stat, writeFile } = fs;
export async function rm(path, options) {
  await fs.rm(path, options);
  if (typeof path === 'string' && basename(path).startsWith('tracelattice-release-output-')) {
    throw new Error('injected preserved output cleanup rejection');
  }
}\`,
    };
  }
  return nextLoad(url, context);
}
`
	);
	return loader;
}

afterAll(async () => {
	await Promise.all(
		temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
	);
});

describe('packed CLI artifact contract', () => {
	it.each(packShapes)(
		'verifies named thought sessions through the installed library and CLI from %s npm pack output',
		async (packShape) => {
			// Given
			const packageDirectory = await createFixture(validFixture);
			// When
			const result = await runVerifier(packageDirectory, {
				env: await createShimEnvironment(packShape),
			});
			// Then
			expect(result.code).toBe(0);
			const receipt: unknown = JSON.parse(result.stdout);
			expect(receipt).toHaveProperty('protocolCheck', {
				initialize: true,
				toolsList: true,
				validCall: true,
				invalidCall: true,
			});
			expect(receipt).toHaveProperty('sqliteCheck', {
				write: true,
				restoredVerification: true,
				missingTargetRejected: true,
			});
			expect(receipt).toHaveProperty('fileLockCheck', {
				durableWrite: true,
				lockHeld: true,
				liveOwnerRejected: true,
				killedOwnerReclaimed: true,
				restoredThought: true,
			});
			expect(receipt).toHaveProperty('httpCheck', {
				appendDenied: true,
				resetDenied: true,
				ownerHidden: true,
				ownerHistoryKept: true,
				perOwnerLimit: true,
				statelessChain: true,
				thoughtsCounted: true,
				stalledClientsClosed: true,
			});
			expect(receipt).toHaveProperty('stderrCheck', {
				unreadCalls: 3000,
				dropsReported: true,
				startupErrorComplete: true,
			});
			expect(receipt).toHaveProperty('drainCheck', { hangup: true, closedStdout: true });
		},
		120_000
	);

	it('validates a preserved artifact with null source SHA without changing stdout', async () => {
		// Given
		const packageDirectory = await createFixture({
			label: 'preserved artifact',
			code: '',
			mutate: async () => undefined,
		});
		const outputDirectory = await mkdtemp(join(tmpdir(), 'tracelattice-release-output-'));
		temporaryRoots.push(outputDirectory);
		const environment = await createShimEnvironment('array');
		delete environment.TRACELATTICE_SOURCE_SHA;
		environment.TRACELATTICE_PACK_OUTPUT_DIR = outputDirectory;
		// When
		const result = await runVerifier(packageDirectory, { env: environment });
		// Then
		expect(result.code).toBe(0);
		expect(result.stderr).toBe('');
		expect(result.stdout.endsWith('\n')).toBe(true);
		const receipt: unknown = JSON.parse(result.stdout);
		expect(result.stdout).toBe(`${JSON.stringify(receipt)}\n`);
		expect(receipt).toHaveProperty('sourceSha', null);
		expect(receipt).toHaveProperty('cleanup', {
			tempRootsRemoved: true,
			outputPreserved: true,
		});
		expect((await readdir(outputDirectory)).sort()).toEqual([
			'SHA256SUMS',
			'iworkforces-tracelattice-1.2.3.tgz',
			'verification.json',
		]);
	}, 120_000);

	it('rejects a symlinked output directory before preserving artifacts', async () => {
		// Given
		const packageDirectory = await createFixture({
			label: 'symlinked release output',
			code: '',
			mutate: async () => undefined,
		});
		const outputTarget = await mkdtemp(join(tmpdir(), 'tracelattice-release-output-target-'));
		const outputLink = `${outputTarget}-link`;
		temporaryRoots.push(outputTarget, outputLink);
		await symlink(outputTarget, outputLink);
		const environment = await createShimEnvironment('array');
		environment.TRACELATTICE_PACK_OUTPUT_DIR = outputLink;
		// When
		const result = await runVerifier(packageDirectory, { env: environment });
		// Then
		expect(result.code).not.toBe(0);
		expect(result.stdout).toBe('');
		expect(result.stderr).toContain('OUTPUT_DIRECTORY_INVALID');
		expect(result.stderr).toContain('PACK_SUCCEEDED=false');
		expect(result.stderr).toContain('INSTALL_SUCCEEDED=false');
		expect(await readdir(outputTarget)).toEqual([]);
	}, 120_000);

	it('removes preserved output after post-preservation validation fails', async () => {
		// Given
		const packageDirectory = await createFixture({
			label: 'invalid preserved artifact',
			code: '',
			mutate: async () => undefined,
		});
		const outputDirectory = await mkdtemp(join(tmpdir(), 'tracelattice-release-output-'));
		temporaryRoots.push(outputDirectory);
		const environment = await createShimEnvironment('array');
		environment.TRACELATTICE_PACK_OUTPUT_DIR = outputDirectory;
		const loader = await createValidatorFailureLoader();
		// When
		const result = await runVerifier(packageDirectory, { loader, env: environment });
		// Then
		expect(result.code).not.toBe(0);
		expect(result.stdout).toBe('');
		expect(result.stderr).toContain('RELEASE_RECEIPT_INVALID');
		expect(result.stderr).toContain('injected release receipt rejection');
		expect(result.stderr).toContain('PACK_SUCCEEDED=true');
		expect(result.stderr).toContain('INSTALL_SUCCEEDED=true');
		await expect(readdir(outputDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
	}, 120_000);

	it('keeps validation primary when preserved-output cleanup also fails', async () => {
		// Given
		const packageDirectory = await createFixture({
			label: 'invalid preserved artifact with cleanup failure',
			code: '',
			mutate: async () => undefined,
		});
		const outputDirectory = await mkdtemp(join(tmpdir(), 'tracelattice-release-output-'));
		temporaryRoots.push(outputDirectory);
		const environment = await createShimEnvironment('array');
		environment.TRACELATTICE_PACK_OUTPUT_DIR = outputDirectory;
		const loader = await createValidatorFailureLoader(true);
		// When
		const result = await runVerifier(packageDirectory, { loader, env: environment });
		// Then
		expect(result.code).not.toBe(0);
		expect(result.stdout).toBe('');
		expect(result.stderr).toContain('RELEASE_RECEIPT_INVALID');
		expect(result.stderr).toContain('injected release receipt rejection');
		expect(result.stderr).toContain('cleanup failures:');
		expect(result.stderr).toContain('injected preserved output cleanup rejection');
		expect(result.stderr).toContain('PACK_SUCCEEDED=true');
		expect(result.stderr).toContain('INSTALL_SUCCEEDED=true');
	}, 120_000);

	it.concurrent.each(perPackShape(malformedPacks))(
		'rejects $label with $code from $packShape npm pack output',
		async ({ code, env, packShape }) => {
			// Given
			const packageDirectory = await createFixture(validFixture);
			const environment = { ...(await createShimEnvironment(packShape)), ...env };
			// When
			const result = await runVerifier(packageDirectory, { env: environment });
			// Then
			expect(result.code).not.toBe(0);
			expect(result.stderr).toContain(`${code}: `);
			expect(result.stderr).toContain('PACK_SUCCEEDED=true');
			expect(result.stderr).toContain('INSTALL_SUCCEEDED=false');
		},
		120_000
	);
	it.concurrent.each(perPackShape(cases))(
		'rejects $label with $code after packing and installing from $packShape npm pack output',
		async ({ packShape, ...fixtureCase }) => {
			// Given
			const packageDirectory = await createFixture(fixtureCase);
			// When
			const result = await runVerifier(packageDirectory, {
				env: await createShimEnvironment(packShape),
			});
			// Then
			expect(result.code).not.toBe(0);
			expect(result.stderr).toContain(fixtureCase.code);
			const packed = fixtureCase.packSucceeded !== false;
			expect(result.stderr).toContain(`PACK_SUCCEEDED=${packed}`);
			expect(result.stderr).toContain(`INSTALL_SUCCEEDED=${packed}`);
		},
		120_000
	);

	it('rejects a packed CLI with the wrong MCP server name', async () => {
		// Given
		const packageDirectory = await createFixture({
			label: 'wrong MCP server name',
			code: 'PACKED_PROTOCOL_INVALID',
			mutate: async (root) =>
				writeFile(
					join(root, 'dist/cli.js'),
					cliBody.replace("serverInfo: { name: 'tracelattice'", "serverInfo: { name: 'wrong-name'")
				),
		});
		// When
		const result = await runVerifier(packageDirectory);
		// Then
		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain('PACKED_PROTOCOL_INVALID');
		expect(result.stderr).toContain('serverInfo.name must be tracelattice');
	}, 120_000);

	it('preserves the semantic failure when package inspection cleanup also fails', async () => {
		// Given
		const missingImport = cases.find((fixtureCase) => fixtureCase.label === 'missing root import');
		if (!missingImport) throw new Error('missing root import fixture case is required');
		const packageDirectory = await createFixture(missingImport);
		const loader = await createCleanupFailureLoader();
		const temporaryDirectory = await mkdtemp(join(tmpdir(), 'tracelattice-verifier-tmp-'));
		temporaryRoots.push(temporaryDirectory);
		const environment = await createShimEnvironment('array');
		environment.TMPDIR = temporaryDirectory;
		// When
		const result = await runVerifier(packageDirectory, { loader, env: environment });
		// Then
		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain('PACKED_EXPORT_MISSING: . import');
		expect(result.stderr).toContain('injected consumer cleanup rejection');
		expect(result.stderr).toContain('PACK_SUCCEEDED=true');
		expect(result.stderr).toContain('INSTALL_SUCCEEDED=true');
		const leaked = (await readdir(temporaryDirectory)).filter((entry) =>
			/^tracelattice-(?:pack|consumer)-/.test(entry)
		);
		expect(leaked).toEqual([]);
	}, 120_000);

	it('preserves a library runtime failure when artifact cleanup also fails', async () => {
		// Given
		const brokenRuntime = cases.find(
			(fixtureCase) => fixtureCase.label === 'broken runtime root export with library file present'
		);
		if (!brokenRuntime) throw new Error('broken runtime fixture case is required');
		const packageDirectory = await createFixture(brokenRuntime);
		const loader = await createCleanupFailureLoader();
		const temporaryDirectory = await mkdtemp(join(tmpdir(), 'tracelattice-verifier-tmp-'));
		temporaryRoots.push(temporaryDirectory);
		const environment = await createShimEnvironment('array');
		environment.TMPDIR = temporaryDirectory;
		// When
		const result = await runVerifier(packageDirectory, { loader, env: environment });
		// Then
		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain('PACKED_LIBRARY_RUNTIME_FAILED');
		expect(result.stderr).toContain('injected consumer cleanup rejection');
		expect(result.stderr).toContain('PACK_SUCCEEDED=true');
		expect(result.stderr).toContain('INSTALL_SUCCEEDED=true');
		const leaked = (await readdir(temporaryDirectory)).filter((entry) =>
			/^tracelattice-(?:pack|consumer)-/.test(entry)
		);
		expect(leaked).toEqual([]);
	}, 120_000);
});
