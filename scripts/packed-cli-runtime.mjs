import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
	PackedCliError,
	appendCleanupDiagnostics,
	removeTemporaryRoots,
} from './packed-cli-cleanup.mjs';

const OPERATION_TIMEOUT_MS = 10_000;
const FORCE_CLOSE_MS = 5_000;
const PACKED_SESSION_ID = 'packed-cli-verification';
const STAGE = { packSucceeded: true, installSucceeded: true };
const FILE_LOCK_FAILED = 'PACKED_FILE_LOCK_FAILED';
const FILE_LOCK_NAME = '.tracelattice-writer.lock';
const FILE_SESSION = 'packed-file-lock';
const FILE_THOUGHT = 'Verify installed File persistence survives SIGKILL';
const FILE_POLL_INTERVAL_MS = 50;
const HTTP_FAILED = 'PACKED_HTTP_FAILED';
const HTTP_READY = 'running on Streamable HTTP transport';
const HTTP_OWNED_SESSION = 'packed-http-owned';
const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
const THOUGHT_COUNTER = /^sequentialthinking_thought_requests_total\{\} (\d+)$/m;
const INITIALIZE_PARAMS = {
	protocolVersion: '2025-03-26',
	capabilities: {},
	clientInfo: { name: 'packed-artifact-verifier', version: '1.0.0' },
};
const STDERR_FAILED = 'PACKED_STDERR_FAILED';
const UNREAD_CALLS = 3000;
const UNREAD_CALLS_PER_SESSION = 100;
const UNREAD_THOUGHT = 'Verify the installed CLI while nobody reads its log. '.repeat(80);
const DROP_NOTICE = 'Log lines were dropped because they did not fit in the stderr buffer';
const LONG_ERROR_LENGTH = 400_000;
const DRAIN_FAILED = 'PACKED_DRAIN_FAILED';
// Longer than any check runs, so only the shutdown can write the thought.
const HELD_FLUSH_INTERVAL_MS = 60_000;

function runtimeError(code, message) {
	return new PackedCliError(code, message, STAGE);
}

function isRecord(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deadline(promise, timeoutMs, operation) {
	let timer;
	const timeout = new Promise((_resolve, reject) => {
		timer = setTimeout(
			() => reject(runtimeError('PACKED_RUNTIME_TIMEOUT', `${operation} timed out`)),
			timeoutMs
		);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function captureProcess(binaryPath, args, cwd, extraEnv = {}) {
	const child = spawn(binaryPath, args, {
		cwd,
		env: {
			...process.env,
			TRACELATTICE_PRETTY_LOG: 'false',
			TRACELATTICE_TRANSPORT_TYPE: 'stdio',
			...extraEnv,
		},
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	let stdout = '';
	let stderr = '';
	child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
	child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
	const closed = new Promise((resolve, reject) => {
		child.once('error', reject);
		child.once('close', (code, signal) => resolve({ code, signal }));
	});
	return { child, closed, stdout: () => stdout, stderr: () => stderr };
}

async function terminate(running) {
	if (running.child.exitCode !== null || running.child.signalCode !== null) return running.closed;
	running.child.kill('SIGTERM');
	try {
		return await deadline(running.closed, OPERATION_TIMEOUT_MS, 'SIGTERM close');
	} catch (error) {
		if (!(error instanceof PackedCliError)) throw error;
		running.child.kill('SIGKILL');
		return deadline(running.closed, FORCE_CLOSE_MS, 'SIGKILL close');
	}
}

async function verifyVersion(artifact) {
	const running = captureProcess(artifact.binaryPath, ['--version'], artifact.consumerRoot);
	try {
		const status = await deadline(running.closed, OPERATION_TIMEOUT_MS, 'version command');
		if (status.code !== 0 || status.signal !== null) {
			throw runtimeError(
				'PACKED_VERSION_COMMAND_FAILED',
				`version command exited ${status.code ?? status.signal}: ${running.stderr().trim()}`
			);
		}
		const expected = `tracelattice v${artifact.version}\n`;
		if (running.stdout() !== expected) {
			throw runtimeError('PACKED_VERSION_OUTPUT_INVALID', `expected ${JSON.stringify(expected)}`);
		}
		return { command: artifact.binaryPath, output: expected.trim(), exitCode: 0 };
	} finally {
		await terminate(running);
	}
}

class ProtocolClient {
	constructor(running) {
		this.running = running;
		this.pending = new Map();
		this.failure = null;
		this.lines = createInterface({ input: running.child.stdout });
		this.lines.on('line', (line) => this.receive(line));
		this.running.child.stdin.on('error', (error) => {
			this.rejectAll(`stdio CLI stdin failed: ${error}`);
		});
		this.running.closed.then(
			() => {
				if (this.pending.size > 0) {
					this.rejectAll(
						`stdio CLI closed with outstanding requests: ${this.running.stderr().trim()}`
					);
				}
			},
			(error) => this.rejectAll(`stdio CLI process failed: ${error}`)
		);
	}

	receive(line) {
		if (line.trim() === '') return;
		let response;
		try {
			response = JSON.parse(line);
		} catch (error) {
			this.rejectAll(`non-JSON stdout: ${line} (${error})`);
			return;
		}
		if (!isRecord(response) || !Object.hasOwn(response, 'id')) return;
		const key = JSON.stringify(response.id);
		const waiter = this.pending.get(key);
		if (!waiter) {
			this.rejectAll(`unexpected response id: ${key}`);
			return;
		}
		this.pending.delete(key);
		waiter.resolve(response);
	}

	rejectAll(message) {
		this.failure = runtimeError('PACKED_PROTOCOL_INVALID', message);
		for (const waiter of this.pending.values()) {
			waiter.reject(this.failure);
		}
		this.pending.clear();
	}

	request(request) {
		const key = JSON.stringify(request.id);
		if (this.pending.has(key)) {
			throw runtimeError('PACKED_PROTOCOL_INVALID', `duplicate request id: ${key}`);
		}
		const waiter = Promise.withResolvers();
		this.pending.set(key, waiter);
		this.running.child.stdin.write(`${JSON.stringify(request)}\n`);
		return deadline(waiter.promise, OPERATION_TIMEOUT_MS, `${request.method} response`).finally(
			() => {
				this.pending.delete(key);
			}
		);
	}

	notify(notification) {
		this.running.child.stdin.write(`${JSON.stringify(notification)}\n`);
	}

	close() {
		this.lines.close();
	}
}

function requireResult(response, id) {
	if (!isRecord(response) || response.id !== id || !isRecord(response.result)) {
		throw runtimeError('PACKED_PROTOCOL_INVALID', `invalid response for ${String(id)}`);
	}
	return response.result;
}

function callThought(client, id, arguments_) {
	return client.request({
		jsonrpc: '2.0',
		id,
		method: 'tools/call',
		params: { name: 'sequentialthinking_tools', arguments: arguments_ },
	});
}

async function initializeProtocol(client) {
	const initialized = requireResult(
		await client.request({
			jsonrpc: '2.0',
			id: 'verify-initialize',
			method: 'initialize',
			params: INITIALIZE_PARAMS,
		}),
		'verify-initialize'
	);
	if (typeof initialized.protocolVersion !== 'string') {
		throw runtimeError('PACKED_PROTOCOL_INVALID', 'initialize result omitted protocolVersion');
	}
	if (!isRecord(initialized.serverInfo) || initialized.serverInfo.name !== 'tracelattice') {
		throw runtimeError('PACKED_PROTOCOL_INVALID', 'serverInfo.name must be tracelattice');
	}
	client.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });
	const listed = requireResult(
		await client.request({
			jsonrpc: '2.0',
			id: 'verify-tools',
			method: 'tools/list',
			params: {},
		}),
		'verify-tools'
	);
	if (
		!Array.isArray(listed.tools) ||
		!listed.tools.some((tool) => isRecord(tool) && tool.name === 'sequentialthinking_tools')
	) {
		throw runtimeError('PACKED_PROTOCOL_INVALID', 'sequentialthinking_tools was not listed');
	}
}

async function verifyThoughtSessions(client) {
	const thoughtArguments = {
		thought: 'Verify the installed packed CLI',
		thought_number: 1,
		total_thoughts: 1,
		next_thought_needed: false,
	};
	const valid = requireResult(
		await callThought(client, 'verify-valid-call', {
			...thoughtArguments,
			session_id: PACKED_SESSION_ID,
		}),
		'verify-valid-call'
	);
	if (valid.isError === true || !Array.isArray(valid.content)) {
		throw runtimeError('PACKED_PROTOCOL_INVALID', 'named session call failed');
	}
	const validText = valid.content.find(
		(content) => isRecord(content) && content.type === 'text' && typeof content.text === 'string'
	)?.text;
	let validPayload;
	try {
		validPayload = JSON.parse(validText);
	} catch (error) {
		throw runtimeError(
			'PACKED_PROTOCOL_INVALID',
			`valid tool call returned invalid JSON: ${String(error)}`
		);
	}
	if (!isRecord(validPayload) || validPayload.session_id !== PACKED_SESSION_ID) {
		throw runtimeError('PACKED_PROTOCOL_INVALID', 'named session was not echoed');
	}
	const omitted = requireResult(
		await callThought(client, 'verify-omitted-session', thoughtArguments),
		'verify-omitted-session'
	);
	if (omitted.isError !== true) {
		throw runtimeError('PACKED_PROTOCOL_INVALID', 'omitted thought session was accepted');
	}
	const retired = requireResult(
		await callThought(client, 'verify-retired-session', {
			...thoughtArguments,
			session_id: '__global__',
		}),
		'verify-retired-session'
	);
	if (retired.isError !== true) {
		throw runtimeError('PACKED_PROTOCOL_INVALID', 'retired thought session was accepted');
	}
}

async function exerciseProtocol(artifact) {
	const running = captureProcess(artifact.binaryPath, [], artifact.consumerRoot);
	const client = new ProtocolClient(running);
	try {
		await initializeProtocol(client);
		await verifyThoughtSessions(client);
		running.child.stdin.end();
		const status = await deadline(running.closed, OPERATION_TIMEOUT_MS, 'graceful stdio close');
		if (client.failure) throw client.failure;
		if (status.code !== 0 || status.signal !== null || client.pending.size !== 0) {
			throw runtimeError('PACKED_SHUTDOWN_INVALID', 'stdio CLI did not close cleanly');
		}
		return {
			protocol: {
				initialize: true,
				toolsList: true,
				validCall: true,
				invalidCall: true,
			},
			shutdown: { exitCode: status.code, signal: status.signal, outstandingRequests: 0 },
		};
	} finally {
		client.close();
		await terminate(running);
	}
}

function requireSessionPayload(result, session, code = 'PACKED_SQLITE_RESTORE_FAILED') {
	if (result.isError === true || !Array.isArray(result.content)) {
		throw runtimeError(code, 'persisted thought call failed');
	}
	const text = result.content.find((entry) => isRecord(entry) && entry.type === 'text')?.text;
	const payload = JSON.parse(text);
	if (!isRecord(payload) || payload.session_id !== session) {
		throw runtimeError(code, 'persisted session was not echoed');
	}
}

function requireMissingTargetRejected(result, code = 'PACKED_SQLITE_RESTORE_FAILED') {
	const text = Array.isArray(result.content)
		? result.content.find((entry) => isRecord(entry) && entry.type === 'text')?.text
		: undefined;
	if (
		result.isError !== true ||
		typeof text !== 'string' ||
		!text.includes('verification_target 1 is missing')
	) {
		throw runtimeError(code, 'missing verification target was accepted');
	}
}

async function exerciseSqliteProcess(artifact, configPath, restore) {
	const running = captureProcess(artifact.binaryPath, [], artifact.consumerRoot, {
		TRACELATTICE_CONFIG: configPath,
	});
	const client = new ProtocolClient(running);
	const session = 'packed-sqlite-round-trip';
	const input = {
		thought: 'Verify installed SQLite persistence',
		thought_number: restore ? 2 : 1,
		total_thoughts: 2,
		next_thought_needed: false,
		session_id: session,
		confidence: 0.8,
		...(restore
			? { thought_type: 'verification', verification_target: 1, verification_result: 1 }
			: {}),
	};
	try {
		await initializeProtocol(client);
		requireSessionPayload(
			requireResult(await callThought(client, 'sqlite-call', input), 'sqlite-call'),
			session
		);
		if (restore) {
			requireMissingTargetRejected(
				requireResult(
					await callThought(client, 'sqlite-missing', {
						...input,
						session_id: 'packed-sqlite-missing-target',
					}),
					'sqlite-missing'
				)
			);
		}
		running.child.stdin.end();
		const status = await deadline(running.closed, OPERATION_TIMEOUT_MS, 'SQLite stdio close');
		if (client.failure) throw client.failure;
		if (status.code !== 0 || status.signal !== null || client.pending.size !== 0) {
			throw runtimeError('PACKED_SQLITE_RESTORE_FAILED', 'SQLite process did not close cleanly');
		}
	} finally {
		client.close();
		await terminate(running);
	}
}

async function verifySqliteRoundTrip(artifact) {
	const root = await mkdtemp(join(tmpdir(), 'tracelattice-packed-sqlite-'));
	let primary = null;
	try {
		const dbPath = join(root, 'history.sqlite');
		const configPath = join(root, 'config.json');
		await writeFile(
			configPath,
			JSON.stringify({
				persistence: { enabled: true, backend: 'sqlite', options: { dbPath } },
			})
		);
		await exerciseSqliteProcess(artifact, configPath, false);
		await access(dbPath);
		await exerciseSqliteProcess(artifact, configPath, true);
	} catch (error) {
		primary = runtimeError(
			'PACKED_SQLITE_RESTORE_FAILED',
			`SQLite round trip failed: ${String(error)}`
		);
	}
	const cleanupErrors = await removeTemporaryRoots([root]);
	if (primary) throw appendCleanupDiagnostics(primary, cleanupErrors);
	if (cleanupErrors.length > 0) {
		throw appendCleanupDiagnostics(
			runtimeError('PACKED_SQLITE_CLEANUP_FAILED', 'SQLite temporary root removal failed'),
			cleanupErrors
		);
	}
	return { write: true, restoredVerification: true, missingTargetRejected: true };
}

function fileLockError(message) {
	return runtimeError(FILE_LOCK_FAILED, message);
}

function fileThought(restore) {
	return {
		thought: restore ? 'Verify the restored File thought' : FILE_THOUGHT,
		thought_number: restore ? 2 : 1,
		total_thoughts: 2,
		next_thought_needed: false,
		session_id: FILE_SESSION,
		confidence: 0.8,
		...(restore
			? { thought_type: 'verification', verification_target: 1, verification_result: 1 }
			: {}),
	};
}

async function snapshotHoldsThought(snapshotPath) {
	let snapshot;
	try {
		snapshot = JSON.parse(await readFile(snapshotPath, 'utf8'));
	} catch (error) {
		if (error instanceof SyntaxError || error?.code === 'ENOENT') return false;
		throw error;
	}
	const records = isRecord(snapshot) && Array.isArray(snapshot.thoughts) ? snapshot.thoughts : [];
	return records.some(
		(record) =>
			isRecord(record) &&
			record.sessionId === FILE_SESSION &&
			Array.isArray(record.thoughts) &&
			record.thoughts.some((thought) => isRecord(thought) && thought.thought === FILE_THOUGHT)
	);
}

async function waitForDurableThought(snapshotPath) {
	const expiresAt = Date.now() + OPERATION_TIMEOUT_MS;
	while (!(await snapshotHoldsThought(snapshotPath))) {
		if (Date.now() >= expiresAt) {
			throw fileLockError('snapshot.json never held the written thought');
		}
		await new Promise((resolve) => setTimeout(resolve, FILE_POLL_INTERVAL_MS));
	}
}

async function requireLockDirectory(lockPath, moment) {
	let metadata;
	try {
		metadata = await lstat(lockPath);
	} catch (error) {
		throw fileLockError(`writer lock is missing ${moment}: ${error}`);
	}
	if (!metadata.isDirectory()) throw fileLockError(`writer lock is not a directory ${moment}`);
}

function startFileCli(artifact, configPath) {
	const running = captureProcess(artifact.binaryPath, [], artifact.consumerRoot, {
		TRACELATTICE_CONFIG: configPath,
	});
	return { running, client: new ProtocolClient(running) };
}

async function verifyLiveOwnerRejected(artifact, paths, ownerPid) {
	const competitor = captureProcess(artifact.binaryPath, [], artifact.consumerRoot, {
		TRACELATTICE_CONFIG: paths.configPath,
	});
	try {
		const status = await deadline(competitor.closed, OPERATION_TIMEOUT_MS, 'live-owner competitor');
		const stderr = competitor.stderr();
		const namesOwner =
			stderr.includes(paths.lockPath) && new RegExp(`\\bpid ${ownerPid}\\b`).test(stderr);
		if (status.code !== 1 || !namesOwner) {
			throw fileLockError(
				`competitor of live owner pid ${ownerPid} exited ${status.code ?? status.signal}: ${stderr.trim()}`
			);
		}
	} finally {
		await terminate(competitor);
	}
}

async function killOwner(owner) {
	owner.running.child.kill('SIGKILL');
	const status = await deadline(owner.running.closed, OPERATION_TIMEOUT_MS, 'SIGKILL owner exit');
	if (status.signal !== 'SIGKILL') {
		throw fileLockError(`owner exited ${status.code ?? status.signal} instead of by SIGKILL`);
	}
}

async function crashDurableOwner(artifact, paths) {
	const owner = startFileCli(artifact, paths.configPath);
	try {
		await initializeProtocol(owner.client);
		requireSessionPayload(
			requireResult(
				await callThought(owner.client, 'file-write', fileThought(false)),
				'file-write'
			),
			FILE_SESSION,
			FILE_LOCK_FAILED
		);
		await waitForDurableThought(paths.snapshotPath);
		await requireLockDirectory(paths.lockPath, 'while the owner runs');
		await verifyLiveOwnerRejected(artifact, paths, owner.running.child.pid);
		await killOwner(owner);
		await requireLockDirectory(paths.lockPath, 'after SIGKILL');
	} finally {
		owner.client.close();
		await terminate(owner.running);
	}
}

async function restartOnKilledOwnerLock(artifact, paths) {
	const restarted = startFileCli(artifact, paths.configPath);
	const restoring = fileThought(true);
	try {
		await initializeProtocol(restarted.client);
		requireSessionPayload(
			requireResult(await callThought(restarted.client, 'file-restore', restoring), 'file-restore'),
			FILE_SESSION,
			FILE_LOCK_FAILED
		);
		requireMissingTargetRejected(
			requireResult(
				await callThought(restarted.client, 'file-missing', {
					...restoring,
					session_id: 'packed-file-missing-target',
				}),
				'file-missing'
			),
			FILE_LOCK_FAILED
		);
		restarted.running.child.stdin.end();
		const status = await deadline(restarted.running.closed, OPERATION_TIMEOUT_MS, 'File close');
		if (restarted.client.failure) throw restarted.client.failure;
		if (status.code !== 0 || status.signal !== null) {
			throw fileLockError(`restarted File process exited ${status.code ?? status.signal}`);
		}
	} finally {
		restarted.client.close();
		await terminate(restarted.running);
	}
}

async function prepareFileRoot(root, persistenceFlushInterval = 100) {
	const dataDir = join(root, 'data');
	await mkdir(dataDir);
	const canonicalDataDir = await realpath(dataDir);
	const configPath = join(root, 'config.json');
	await writeFile(
		configPath,
		JSON.stringify({
			persistence: { enabled: true, backend: 'file', options: { dataDir } },
			persistenceFlushInterval,
		})
	);
	return {
		configPath,
		snapshotPath: join(canonicalDataDir, 'snapshot.json'),
		lockPath: join(canonicalDataDir, FILE_LOCK_NAME),
	};
}

async function verifyFileLockRecovery(artifact) {
	const root = await mkdtemp(join(tmpdir(), 'tracelattice-packed-file-'));
	let primary = null;
	try {
		const paths = await prepareFileRoot(root);
		await crashDurableOwner(artifact, paths);
		await restartOnKilledOwnerLock(artifact, paths);
	} catch (error) {
		primary = fileLockError(`File lock recovery failed: ${String(error)}`);
	}
	const cleanupErrors = await removeTemporaryRoots([root]);
	if (primary) throw appendCleanupDiagnostics(primary, cleanupErrors);
	if (cleanupErrors.length > 0) {
		throw appendCleanupDiagnostics(
			runtimeError('PACKED_FILE_CLEANUP_FAILED', 'File temporary root removal failed'),
			cleanupErrors
		);
	}
	return {
		durableWrite: true,
		lockHeld: true,
		liveOwnerRejected: true,
		killedOwnerReclaimed: true,
		restoredThought: true,
	};
}

function httpError(message) {
	return runtimeError(HTTP_FAILED, message);
}

async function reserveLoopbackPort() {
	const reservation = createServer().listen(0, '127.0.0.1');
	await once(reservation, 'listening');
	const { port } = reservation.address();
	reservation.close();
	await once(reservation, 'close');
	return port;
}

/** Waits until a running CLI has logged `marker`. A CLI that closes first is a failure. */
async function waitForStderr(running, marker, { code, label }) {
	const found = Promise.withResolvers();
	const check = () => {
		if (running.stderr().includes(marker)) found.resolve();
	};
	running.child.stderr.on('data', check);
	running.closed.then(
		() =>
			found.reject(runtimeError(code, `CLI closed before ${label}: ${running.stderr().trim()}`)),
		found.reject
	);
	check();
	try {
		await deadline(found.promise, OPERATION_TIMEOUT_MS, label);
	} finally {
		running.child.stderr.off('data', check);
	}
}

/** Starts the installed CLI over Streamable HTTP on a free loopback port. */
async function startHttpCli(artifact, extraEnv) {
	const port = await reserveLoopbackPort();
	const running = captureProcess(artifact.binaryPath, [], artifact.consumerRoot, {
		TRACELATTICE_LOG_LEVEL: 'info',
		TRACELATTICE_TRANSPORT_TYPE: 'streamable-http',
		TRACELATTICE_STREAMABLE_HTTP_HOST: '127.0.0.1',
		TRACELATTICE_STREAMABLE_HTTP_PORT: String(port),
		...extraEnv,
	});
	try {
		await waitForStderr(running, HTTP_READY, { code: HTTP_FAILED, label: 'HTTP CLI startup' });
	} catch (error) {
		await terminate(running);
		throw error;
	}
	return { running, origin: `http://127.0.0.1:${port}` };
}

/** Runs `exercise` against its own CLI process, which must then stop cleanly on SIGTERM. */
async function withHttpCli(artifact, extraEnv, exercise) {
	const server = await startHttpCli(artifact, extraEnv);
	try {
		await exercise(server);
		const status = await terminate(server.running);
		if (status.code !== 0) {
			throw httpError(`HTTP CLI exited ${status.code ?? status.signal} on SIGTERM`);
		}
	} finally {
		await terminate(server.running);
	}
}

/** Sends one JSON-RPC request; `transportSession` is the client's Mcp-Session-Id, if it has one. */
async function postMcp({ server, transportSession }, request) {
	const response = await fetch(`${server.origin}/mcp`, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			...(transportSession ? { 'mcp-session-id': transportSession } : {}),
		},
		body: JSON.stringify({ jsonrpc: '2.0', ...request }),
		signal: AbortSignal.timeout(OPERATION_TIMEOUT_MS),
	});
	return {
		status: response.status,
		transportSession: response.headers.get('mcp-session-id'),
		text: await response.text(),
	};
}

/** Opens a transport session, which makes the client an owner of thought sessions. */
async function openHttpClient(server) {
	const opened = await postMcp(
		{ server },
		{
			id: 'http-initialize',
			method: 'initialize',
			params: INITIALIZE_PARAMS,
		}
	);
	if (opened.status !== 200 || !opened.transportSession) {
		throw httpError(`initialize opened no transport session: ${opened.status} ${opened.text}`);
	}
	return { server, transportSession: opened.transportSession };
}

/** Sends one thought and returns the tool's JSON payload with the raw response text. */
async function sendHttpThought(client, input) {
	const id = `${input.session_id}#${input.thought_number}`;
	const { text } = await postMcp(client, {
		id,
		method: 'tools/call',
		params: {
			name: 'sequentialthinking_tools',
			arguments: {
				thought: 'Verify the installed CLI over HTTP',
				total_thoughts: 3,
				next_thought_needed: true,
				...input,
			},
		},
	});
	const result = requireResult(JSON.parse(text), id);
	return { text, payload: JSON.parse(result.content[0].text) };
}

function requireHttpPayload(answer, expected, moment) {
	for (const [key, value] of Object.entries(expected)) {
		if (answer.payload[key] !== value) {
			throw httpError(`${moment} answered without ${key} ${value}: ${answer.text}`);
		}
	}
}

async function verifyForeignClientDenied(owner, other) {
	const session = { session_id: HTTP_OWNED_SESSION };
	const first = await sendHttpThought(owner, { ...session, thought_number: 1 });
	requireHttpPayload(first, { thought_history_length: 1 }, 'first thought of the owner');
	const attempts = [
		['append', { thought_number: 2 }],
		['reset', { thought_number: 1, reset_state: true }],
	];
	for (const [attempt, input] of attempts) {
		const denied = await sendHttpThought(other, { ...session, ...input });
		requireHttpPayload(denied, { code: 'SESSION_ACCESS_DENIED' }, `${attempt} by another client`);
		if (denied.text.includes(owner.transportSession)) {
			throw httpError(`refused ${attempt} names the transport session of the owner`);
		}
	}
	const second = await sendHttpThought(owner, { ...session, thought_number: 2 });
	requireHttpPayload(second, { thought_history_length: 2 }, 'owner after the refused calls');
}

/** Reads the thought counter the way a Prometheus server would. */
async function readThoughtCounter(server) {
	const response = await fetch(`${server.origin}/metrics`, {
		signal: AbortSignal.timeout(OPERATION_TIMEOUT_MS),
	});
	const text = await response.text();
	if (response.status !== 200) throw httpError(`GET /metrics answered ${response.status}`);
	const contentType = response.headers.get('content-type');
	if (contentType !== PROMETHEUS_CONTENT_TYPE) {
		throw httpError(`GET /metrics answered with content type ${contentType}`);
	}
	return Number(THOUGHT_COUNTER.exec(text)?.[1] ?? 0);
}

async function verifyThoughtCounter(server) {
	const before = await readThoughtCounter(server);
	const counted = { session_id: 'packed-http-metrics', thought_number: 1 };
	const answer = await sendHttpThought(await openHttpClient(server), counted);
	requireHttpPayload(answer, { thought_history_length: 1 }, 'counted thought');
	const after = await readThoughtCounter(server);
	if (after !== before + 1) {
		throw httpError(`thought counter went from ${before} to ${after} after one thought`);
	}
}

/** Needs a server that allows one thought session per owner. */
async function verifyPerOwnerLimit(owner, other) {
	for (const burst of ['packed-http-burst-1', 'packed-http-burst-2', 'packed-http-burst-3']) {
		const opened = await sendHttpThought(other, { session_id: burst, thought_number: 1 });
		requireHttpPayload(opened, { thought_history_length: 1 }, `new session ${burst}`);
	}
	const evicted = await sendHttpThought(other, {
		session_id: 'packed-http-burst-1',
		thought_number: 2,
	});
	requireHttpPayload(
		evicted,
		{ code: 'SESSION_EXPIRED' },
		'oldest session of a client over its limit'
	);
	const kept = await sendHttpThought(owner, { session_id: HTTP_OWNED_SESSION, thought_number: 3 });
	requireHttpPayload(
		kept,
		{ thought_history_length: 3 },
		'owner after the burst of another client'
	);
}

async function verifyStatelessChain(server) {
	const session = { session_id: 'packed-http-stateless' };
	const first = await sendHttpThought({ server }, { ...session, thought_number: 1 });
	requireHttpPayload(first, { thought_history_length: 1 }, 'first stateless thought');
	const second = await sendHttpThought({ server }, { ...session, thought_number: 2 });
	requireHttpPayload(second, { thought_history_length: 2 }, 'second stateless thought');
}

/** Requests that a client broke off, one in its headers and one in its body. */
const UNFINISHED_REQUESTS = [
	'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-',
	'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100\r\n\r\n{"jsonrpc"',
];

/**
 * Connects a client that breaks off its first request and never closes its side. The answer to a
 * later request on another connection shows that the server had time to read what was sent.
 */
async function openStalledClient(server, unfinished) {
	const { hostname, port } = new URL(server.origin);
	const socket = createConnection({ host: hostname, port: Number(port), allowHalfOpen: true });
	await once(socket, 'connect', { signal: AbortSignal.timeout(OPERATION_TIMEOUT_MS) });
	// The server may reset the connection when it stops.
	socket.on('error', () => undefined);
	const written = Promise.withResolvers();
	socket.write(unfinished, written.resolve);
	await written.promise;
	const health = await fetch(`${server.origin}/health`, {
		signal: AbortSignal.timeout(OPERATION_TIMEOUT_MS),
	});
	await health.text();
	return socket;
}

/** Needs a server whose stop may take longer than `terminate` waits. */
async function verifyStalledClientStop(server) {
	const clients = [];
	try {
		for (const unfinished of UNFINISHED_REQUESTS) {
			clients.push(await openStalledClient(server, unfinished));
		}
		const status = await terminate(server.running);
		if (status.code !== 0) {
			throw httpError(`stop with stalled clients ended with ${status.code ?? status.signal}`);
		}
	} finally {
		for (const client of clients) client.destroy();
	}
}

async function verifyHttp(artifact) {
	const stateful = {
		TRACELATTICE_STREAMABLE_HTTP_STATEFUL: 'true',
		TRACELATTICE_SESSION_MAX_PER_OWNER: '1',
	};
	await withHttpCli(artifact, stateful, async (server) => {
		await verifyThoughtCounter(server);
		const owner = await openHttpClient(server);
		const other = await openHttpClient(server);
		await verifyForeignClientDenied(owner, other);
		await verifyPerOwnerLimit(owner, other);
	});
	const stateless = { TRACELATTICE_STREAMABLE_HTTP_STATEFUL: 'false' };
	await withHttpCli(artifact, stateless, verifyStatelessChain);
	const shutdown = { TRACELATTICE_SHUTDOWN_DEADLINE_MS: String(4 * OPERATION_TIMEOUT_MS) };
	await withHttpCli(artifact, shutdown, verifyStalledClientStop);
	return {
		appendDenied: true,
		resetDenied: true,
		ownerHidden: true,
		ownerHistoryKept: true,
		perOwnerLimit: true,
		statelessChain: true,
		thoughtsCounted: true,
		stalledClientsClosed: true,
	};
}

/** Thousands of long debug lines and a ping while this process does not read the stderr pipe. */
async function exerciseUnreadStderr(artifact) {
	const running = captureProcess(artifact.binaryPath, [], artifact.consumerRoot, {
		TRACELATTICE_LOG_LEVEL: 'debug',
	});
	running.child.stderr.pause();
	const client = new ProtocolClient(running);
	try {
		await initializeProtocol(client);
		for (let call = 0; call < UNREAD_CALLS; call += 1) {
			const id = `unread-${call}`;
			const session = `packed-unread-${Math.floor(call / UNREAD_CALLS_PER_SESSION)}`;
			const response = await callThought(client, id, {
				thought: UNREAD_THOUGHT,
				thought_number: (call % UNREAD_CALLS_PER_SESSION) + 1,
				total_thoughts: UNREAD_CALLS_PER_SESSION,
				next_thought_needed: true,
				session_id: session,
			});
			requireSessionPayload(requireResult(response, id), session, STDERR_FAILED);
		}
		const ping = { jsonrpc: '2.0', id: 'unread-ping', method: 'ping' };
		requireResult(await client.request(ping), ping.id);
		const noticed = waitForStderr(running, DROP_NOTICE, {
			code: STDERR_FAILED,
			label: 'log line with the number of dropped lines',
		});
		running.child.stderr.resume();
		await noticed;
		running.child.stdin.end();
		const status = await deadline(running.closed, OPERATION_TIMEOUT_MS, 'close after unread log');
		if (client.failure) throw client.failure;
		if (status.code !== 0 || status.signal !== null) {
			throw runtimeError(STDERR_FAILED, `CLI exited ${status.code ?? status.signal}`);
		}
	} finally {
		client.close();
		await terminate(running);
	}
}

/** The refused config file is quoted in the fatal error, which is longer than a pipe holds. */
async function exerciseLongStartupError(artifact, root) {
	const refused = `<begin>${'x'.repeat(LONG_ERROR_LENGTH)}<end>`;
	const configPath = join(root, 'refused.json');
	await writeFile(configPath, JSON.stringify({ features: { dagEdges: refused } }));
	const running = captureProcess(artifact.binaryPath, [], artifact.consumerRoot, {
		TRACELATTICE_CONFIG: configPath,
	});
	try {
		const status = await deadline(running.closed, OPERATION_TIMEOUT_MS, 'refused start');
		const stderr = running.stderr();
		if (status.code !== 1 || !stderr.includes(refused)) {
			throw runtimeError(
				STDERR_FAILED,
				`refused start exited ${status.code ?? status.signal} with ${stderr.length} characters of a longer error`
			);
		}
	} finally {
		await terminate(running);
	}
}

async function verifyStderr(artifact) {
	const root = await mkdtemp(join(tmpdir(), 'tracelattice-packed-stderr-'));
	let primary = null;
	try {
		await exerciseUnreadStderr(artifact);
		await exerciseLongStartupError(artifact, root);
	} catch (error) {
		primary = runtimeError(STDERR_FAILED, `stderr check failed: ${String(error)}`);
	}
	const cleanupErrors = await removeTemporaryRoots([root]);
	if (primary) throw appendCleanupDiagnostics(primary, cleanupErrors);
	if (cleanupErrors.length > 0) {
		throw appendCleanupDiagnostics(
			runtimeError('PACKED_STDERR_CLEANUP_FAILED', 'stderr temporary root removal failed'),
			cleanupErrors
		);
	}
	return { unreadCalls: UNREAD_CALLS, dropsReported: true, startupErrorComplete: true };
}

/** Holds a thought in memory, lets `leave` end the connection, and requires it on disk afterwards. */
async function exerciseDrain(artifact, trigger, leave) {
	const root = await mkdtemp(join(tmpdir(), 'tracelattice-packed-drain-'));
	let primary = null;
	try {
		const paths = await prepareFileRoot(root, HELD_FLUSH_INTERVAL_MS);
		const { running, client } = startFileCli(artifact, paths.configPath);
		try {
			await initializeProtocol(client);
			requireSessionPayload(
				requireResult(await callThought(client, 'drain-write', fileThought(false)), 'drain-write'),
				FILE_SESSION,
				DRAIN_FAILED
			);
			leave(running, client);
			const status = await deadline(running.closed, OPERATION_TIMEOUT_MS, `exit after ${trigger}`);
			if (status.code !== 0) {
				throw runtimeError(DRAIN_FAILED, `CLI exited ${status.code ?? status.signal}`);
			}
			if (!(await snapshotHoldsThought(paths.snapshotPath))) {
				throw runtimeError(DRAIN_FAILED, 'the accepted thought was lost');
			}
			await requireNoLock(paths.lockPath);
		} finally {
			client.close();
			await terminate(running);
		}
	} catch (error) {
		primary = runtimeError(DRAIN_FAILED, `${trigger} did not drain: ${String(error)}`);
	}
	const cleanupErrors = await removeTemporaryRoots([root]);
	if (primary) throw appendCleanupDiagnostics(primary, cleanupErrors);
	if (cleanupErrors.length > 0) {
		throw appendCleanupDiagnostics(
			runtimeError('PACKED_DRAIN_CLEANUP_FAILED', 'drain temporary root removal failed'),
			cleanupErrors
		);
	}
}

async function requireNoLock(lockPath) {
	try {
		await lstat(lockPath);
	} catch (error) {
		if (error?.code === 'ENOENT') return;
		throw error;
	}
	throw runtimeError(DRAIN_FAILED, 'the writer lock was left behind');
}

async function verifyDrainTriggers(artifact) {
	await exerciseDrain(artifact, 'hangup', ({ child }) => {
		child.stderr.destroy();
		child.kill('SIGHUP');
	});
	await exerciseDrain(artifact, 'closed stdout', ({ child }, client) => {
		child.stdout.destroy();
		client.notify({ jsonrpc: '2.0', id: 'unanswerable', method: 'ping' });
	});
	return { hangup: true, closedStdout: true };
}

export async function verifyPackedRuntime(artifact) {
	const version = await verifyVersion(artifact);
	const exercised = await exerciseProtocol(artifact);
	const sqliteCheck = await verifySqliteRoundTrip(artifact);
	const fileLockCheck = await verifyFileLockRecovery(artifact);
	const httpCheck = await verifyHttp(artifact);
	const stderrCheck = await verifyStderr(artifact);
	const drainCheck = await verifyDrainTriggers(artifact);
	return { version, ...exercised, sqliteCheck, fileLockCheck, httpCheck, stderrCheck, drainCheck };
}
