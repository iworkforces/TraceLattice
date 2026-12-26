import {
	mkdir,
	open,
	readFile,
	readdir,
	realpath,
	rename,
	rmdir,
	stat,
	unlink,
	writeFile,
} from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isMainThread } from 'node:worker_threads';
import {
	getErrorMessage,
	isFileNotFound,
	PersistenceClosedError,
	PersistenceOwnershipError,
	PersistencePublicationError,
} from '../errors.js';
import { NullLogger } from '../logger/NullLogger.js';
import type { Logger } from '../logger/StructuredLogger.js';

export const FILE_WRITER_LOCK_NAME = '.tracelattice-writer.lock';
export const FILE_WRITER_MARKER_NAME = 'owner.json';
export const FILE_WRITER_MARKER_FORMAT = 'tracelattice-writer-lock/1';

const UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const TOKEN_PATTERN = new RegExp(`^${UUID_SOURCE}$`);
const LEGACY_PID_PATTERN = /^([1-9]\d*)\n?$/;

/** Clock readings in milliseconds about the whole process, never about one of its threads. */
export interface ProcessClock {
	/** The wall clock as it read when the process started: one value for all of its threads. */
	readonly startedAt: number;
	readonly now: number;
	/** How long the process has been running, by a clock that nobody can set. */
	readonly uptime: number;
}

/** What tells one version of a file from another. Times are in nanoseconds since the epoch. */
export interface FileIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
}

export interface FileWriterOperations {
	readonly mkdir: (path: string) => Promise<void>;
	readonly mkdirExclusive: (path: string) => Promise<void>;
	readonly realpath: (path: string) => Promise<string>;
	readonly rename: (source: string, destination: string) => Promise<void>;
	readonly rmdir: (path: string) => Promise<void>;
	readonly unlink: (path: string) => Promise<void>;
	readonly writeExclusiveUtf8: (path: string, content: string) => Promise<void>;
	/** Resolves once the content of the file is on disk. */
	readonly syncFile: (path: string) => Promise<void>;
	/** Resolves once the entries of the directory, such as a rename in it, are on disk. */
	readonly syncDirectory: (path: string) => Promise<void>;
	readonly readUtf8: (path: string) => Promise<string>;
	readonly readdir: (path: string) => Promise<string[]>;
	readonly hostname: () => string;
	/** Throws when signal 0 cannot reach `pid`; only the thrown error's `code` is consulted. */
	readonly probeProcess: (pid: number) => void;
	readonly identify: (path: string) => Promise<FileIdentity>;
	/** Milliseconds since the epoch, by the clock of the file system. */
	readonly modifiedAt: (path: string) => Promise<number>;
	/** `undefined` in a thread that cannot tell when its process started. */
	readonly processClock: () => ProcessClock | undefined;
}

async function syncPath(path: string, flags: 'r' | 'r+'): Promise<void> {
	const handle = await open(path, flags);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export const nodeFileWriterOperations: FileWriterOperations = {
	mkdir: async (path) => {
		await mkdir(path, { recursive: true });
	},
	mkdirExclusive: async (path) => await mkdir(path),
	realpath: async (path) => await realpath(path),
	rename: async (source, destination) => await rename(source, destination),
	rmdir: async (path) => await rmdir(path),
	unlink: async (path) => await unlink(path),
	writeExclusiveUtf8: async (path, content) => {
		await writeFile(path, content, { encoding: 'utf-8', flag: 'wx' });
	},
	// Windows syncs a file only through a writable handle.
	syncFile: async (path) => await syncPath(path, 'r+'),
	syncDirectory: async (path) => await syncPath(path, 'r'),
	readUtf8: async (path) => await readFile(path, 'utf-8'),
	readdir: async (path) => await readdir(path),
	hostname: () => hostname(),
	probeProcess: (pid) => {
		process.kill(pid, 0);
	},
	identify: async (path) => {
		const { dev, ino, size, mtimeNs, ctimeNs } = await stat(path, { bigint: true });
		return { dev, ino, size, mtimeNs, ctimeNs };
	},
	modifiedAt: async (path) => (await stat(path)).mtimeMs,
	processClock: () => {
		// A Bun worker thread only knows when the thread itself started. Node reports the process.
		if (!isMainThread && process.versions['bun'] !== undefined) return undefined;
		return {
			startedAt: performance.timeOrigin,
			now: Date.now(),
			uptime: process.uptime() * 1000,
		};
	},
};

/** Ignores the change time, the only one of these values that a rename sets. */
function isSameRenamedFile(left: FileIdentity, right: FileIdentity): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs
	);
}

export function isSameFileVersion(left: FileIdentity, right: FileIdentity): boolean {
	return isSameRenamedFile(left, right) && left.ctimeNs === right.ctimeNs;
}

function errorCode(error: unknown): unknown {
	return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

function isFileAlreadyPresent(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'EEXIST';
}

function isDirectoryNotEmpty(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'ENOTEMPTY';
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asOwnerPid(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function orphanedTemporaryPattern(publishedName: string): RegExp {
	return new RegExp(`^\\.${escapeRegExp(publishedName)}\\.[1-9]\\d*\\.${UUID_SOURCE}\\.tmp$`);
}

type WriterLockMarker = {
	readonly hostname: string;
	readonly pid: number;
	readonly token: string;
};

/** The first token segment for one run of a process, the same in each thread and module copy. */
function processRunSegment(clock: ProcessClock): string {
	return createHash('sha256').update(String(clock.startedAt)).digest('hex').slice(0, 8);
}

function createToken(clock: ProcessClock | undefined): string {
	const token = randomUUID();
	return clock === undefined ? token : `${processRunSegment(clock)}${token.slice(8)}`;
}

function serializeMarker(marker: WriterLockMarker): string {
	return `${JSON.stringify({
		format: FILE_WRITER_MARKER_FORMAT,
		hostname: marker.hostname,
		pid: marker.pid,
		token: marker.token,
	})}\n`;
}

function parseMarkerJson(content: string): unknown {
	try {
		return JSON.parse(content);
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

function parseMarker(value: unknown): WriterLockMarker | undefined {
	if (!isRecord(value) || value['format'] !== FILE_WRITER_MARKER_FORMAT) return undefined;
	const { hostname: markerHost, pid, token } = value;
	const ownerPid = asOwnerPid(pid);
	if (typeof markerHost !== 'string' || markerHost === '' || ownerPid === undefined) {
		return undefined;
	}
	if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return undefined;
	return { hostname: markerHost, pid: ownerPid, token };
}

type RecordedOwner = {
	readonly content: string | undefined;
	readonly pid: number | undefined;
	readonly marker: WriterLockMarker | undefined;
	readonly readError: unknown;
};

function recordOwner(content: string): RecordedOwner {
	const legacyPid = LEGACY_PID_PATTERN.exec(content)?.[1];
	if (legacyPid !== undefined) {
		return { content, pid: asOwnerPid(Number(legacyPid)), marker: undefined, readError: undefined };
	}
	const value = parseMarkerJson(content);
	const marker = parseMarker(value);
	const pid = marker?.pid ?? (isRecord(value) ? asOwnerPid(value['pid']) : undefined);
	return { content, pid, marker, readError: undefined };
}

type TakeoverVerdict =
	| { readonly stale: true; readonly marker: WriterLockMarker }
	| { readonly stale: false; readonly reason: string };

/**
 * Tells a lock that an earlier process with this pid left behind from one that this process holds.
 *
 * The token settles it for every writer that shares this process's start time: each thread in Node,
 * each copy of the module in one thread. Another version of the module or a Bun worker thread writes
 * a token that does not tell, so the marker must also be older than the process. The start counts
 * as the earlier of its reading back then and now minus the uptime. One change of the clock, in
 * either direction, can therefore only refuse a stale lock, never take over a live one.
 */
async function judgeOwnPid(
	marker: WriterLockMarker,
	markerPath: string,
	operations: FileWriterOperations
): Promise<TakeoverVerdict> {
	const clock = operations.processClock();
	if (clock === undefined) {
		return { stale: false, reason: 'this thread cannot tell when its process started' };
	}
	if (marker.token.startsWith(processRunSegment(clock))) {
		return { stale: false, reason: 'this process owns the lock' };
	}
	let writtenAt: number;
	try {
		writtenAt = await operations.modifiedAt(markerPath);
	} catch (error) {
		return { stale: false, reason: `the marker time is unknown (${String(errorCode(error))})` };
	}
	return writtenAt < Math.min(clock.startedAt, clock.now - clock.uptime)
		? { stale: true, marker }
		: { stale: false, reason: 'the lock was taken after this process started' };
}

async function judgeRecordedOwner(
	recorded: RecordedOwner,
	markerPath: string,
	operations: FileWriterOperations
): Promise<TakeoverVerdict> {
	if (recorded.content === undefined) {
		return { stale: false, reason: 'the lock has no readable owner marker' };
	}
	const marker = recorded.marker;
	if (marker === undefined) {
		return { stale: false, reason: 'the owner marker is not a current host-and-pid marker' };
	}
	if (marker.hostname !== operations.hostname()) {
		return { stale: false, reason: `the owner ran on host '${marker.hostname}'` };
	}
	if (marker.pid === process.pid) {
		return await judgeOwnPid(marker, markerPath, operations);
	}
	try {
		operations.probeProcess(marker.pid);
	} catch (error) {
		const code = errorCode(error);
		if (code === 'ESRCH') return { stale: true, marker };
		return { stale: false, reason: `owner liveness is unknown (${String(code)})` };
	}
	return { stale: false, reason: 'the owner process is still running' };
}

type DirectoryOwnership = {
	readonly canonicalDataDir: string;
	readonly lockPath: string;
	readonly markerPath: string;
	readonly markerContent: string;
};

type LockTarget = Omit<DirectoryOwnership, 'markerContent'>;

type WriterState = 'open' | 'closing' | 'closed';

export class FileWriter {
	private readonly _configuredDataDir: string;
	private readonly _operations: FileWriterOperations;
	private readonly _orphanedTemporary: RegExp | undefined;
	private readonly _logger: Logger;
	private _reportedDirectorySync = false;
	private _ownershipPromise: Promise<DirectoryOwnership> | undefined;
	private _ownership: DirectoryOwnership | undefined;
	private _tail: Promise<void> = Promise.resolve();
	private _closePromise: Promise<void> | undefined;
	private _state: WriterState = 'open';

	/**
	 * @param publishedName Basename this writer publishes. After acquiring ownership the writer
	 * deletes orphaned `.<publishedName>.<pid>.<uuid>.tmp` files left by an interrupted publish.
	 * @param logger Receives the one warning about a directory that cannot be synced.
	 */
	constructor(
		dataDir: string,
		operations: FileWriterOperations = nodeFileWriterOperations,
		publishedName?: string,
		logger: Logger = new NullLogger()
	) {
		this._configuredDataDir = dataDir;
		this._operations = operations;
		this._orphanedTemporary =
			publishedName === undefined ? undefined : orphanedTemporaryPattern(publishedName);
		this._logger = logger;
	}

	public async ready(): Promise<void> {
		if (this._state !== 'open') {
			throw new PersistenceClosedError(this._configuredDataDir);
		}
		await this._getOwnership();
	}

	public run<T>(operation: (canonicalDataDir: string) => Promise<T>): Promise<T> {
		if (this._state !== 'open') {
			return Promise.reject(new PersistenceClosedError(this._configuredDataDir));
		}

		const queued = this._tail.then(async () => {
			const ownership = await this._getOwnership();
			return await operation(ownership.canonicalDataDir);
		});
		this._tail = queued.then(
			() => undefined,
			() => undefined
		);
		return queued;
	}

	/**
	 * Replaces `targetPath` with `content` and resolves once both the content and the rename are
	 * on disk. A failure up to the rename rejects and leaves the previous file in place.
	 *
	 * @returns The identity of the new file, or `undefined` when it cannot be read or something else
	 * has changed the file since.
	 */
	public async publish(targetPath: string, content: string): Promise<FileIdentity | undefined> {
		const temporaryPath = join(
			dirname(targetPath),
			`.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`
		);
		let stage: 'temporary-write' | 'atomic-replacement' = 'temporary-write';
		let written: FileIdentity | undefined;

		try {
			await this._operations.writeExclusiveUtf8(temporaryPath, content);
			await this._operations.syncFile(temporaryPath);
			written = await this._tryIdentify(temporaryPath);
			stage = 'atomic-replacement';
			await this._operations.rename(temporaryPath, targetPath);
		} catch (error) {
			const publicationError = new PersistencePublicationError(targetPath, stage, error);
			try {
				await this._operations.unlink(temporaryPath);
			} catch (cleanupError) {
				if (!isFileNotFound(cleanupError)) {
					throw new PersistencePublicationError(
						targetPath,
						'cleanup',
						new AggregateError([publicationError, cleanupError])
					);
				}
			}
			throw publicationError;
		}
		const published = await this._tryIdentify(targetPath);
		await this._syncPublishedDirectory(dirname(targetPath));
		return written !== undefined && published !== undefined && isSameRenamedFile(written, published)
			? published
			: undefined;
	}

	/** A save does not need the identity, so it must not fail with it. */
	private async _tryIdentify(path: string): Promise<FileIdentity | undefined> {
		try {
			return await this._operations.identify(path);
		} catch {
			return undefined;
		}
	}

	/**
	 * The new file is already in place here, so a failure must not reject the write: its retry would
	 * find its own thought id in the file and block the session. A directory that cannot be synced
	 * usually fails every time, so only the first failure of this writer is logged.
	 */
	private async _syncPublishedDirectory(directory: string): Promise<void> {
		try {
			await this._operations.syncDirectory(directory);
		} catch (error) {
			if (this._reportedDirectorySync) return;
			this._reportedDirectorySync = true;
			this._logger.warn(
				'Saved the File snapshot but could not sync its directory; a power loss may undo recent saves',
				{ directory, error: getErrorMessage(error) }
			);
		}
	}

	public close(): Promise<void> {
		if (this._closePromise) {
			return this._closePromise;
		}

		this._state = 'closing';
		this._closePromise = (async () => {
			try {
				await this._tail;
				await this._releaseOwnership();
			} finally {
				this._state = 'closed';
			}
		})();
		return this._closePromise;
	}

	private _getOwnership(): Promise<DirectoryOwnership> {
		this._ownershipPromise ??= this._acquireOwnership();
		return this._ownershipPromise;
	}

	private async _acquireOwnership(): Promise<DirectoryOwnership> {
		await this._operations.mkdir(this._configuredDataDir);
		const canonicalDataDir = await this._operations.realpath(this._configuredDataDir);
		const lockPath = join(canonicalDataDir, FILE_WRITER_LOCK_NAME);
		const markerPath = join(lockPath, FILE_WRITER_MARKER_NAME);
		const ownership = await this._lockDirectory({ canonicalDataDir, lockPath, markerPath });
		await this._sweepOrSurrender(ownership);
		this._ownership = ownership;
		return ownership;
	}

	private _markerContent(): string {
		return serializeMarker({
			hostname: this._operations.hostname(),
			pid: process.pid,
			token: createToken(this._operations.processClock()),
		});
	}

	private async _lockDirectory(target: LockTarget): Promise<DirectoryOwnership> {
		try {
			await this._operations.mkdirExclusive(target.lockPath);
		} catch (error) {
			if (isFileAlreadyPresent(error)) {
				return await this._reclaimStaleLock(target, error);
			}
			throw error;
		}

		const markerContent = this._markerContent();
		try {
			await this._operations.writeExclusiveUtf8(target.markerPath, markerContent);
		} catch (error) {
			await this._cleanupFailedAcquisition(target.lockPath, target.markerPath, error);
		}
		return { ...target, markerContent };
	}

	private async _readRecordedOwner(markerPath: string): Promise<RecordedOwner> {
		let content: string;
		try {
			content = await this._operations.readUtf8(markerPath);
		} catch (error) {
			return { content: undefined, pid: undefined, marker: undefined, readError: error };
		}
		return recordOwner(content);
	}

	/**
	 * Single takeover attempt for a lock whose marker names a dead owner on this host, or an earlier
	 * process with this pid. The lock directory is never removed or renamed. The exclusive claim
	 * file `<staleToken>.claim` admits one reclaimer of that owner at a time; the winner re-reads
	 * the marker inside the claim and renames the claim, which already holds its own marker, over
	 * the stale marker. A late racer that wins the claim after that rename finds a different marker
	 * and rejects.
	 */
	private async _reclaimStaleLock(target: LockTarget, cause: unknown): Promise<DirectoryOwnership> {
		const { canonicalDataDir, lockPath, markerPath } = target;
		const recorded = await this._readRecordedOwner(markerPath);
		const verdict = await judgeRecordedOwner(recorded, markerPath, this._operations);
		if (!verdict.stale) {
			throw new PersistenceOwnershipError(
				canonicalDataDir,
				lockPath,
				recorded.readError ?? cause,
				recorded.pid,
				verdict.reason
			);
		}

		const markerContent = this._markerContent();
		const claimPath = join(lockPath, `${verdict.marker.token}.claim`);
		try {
			await this._operations.writeExclusiveUtf8(claimPath, markerContent);
		} catch (error) {
			// A failed exclusive create never proves the claim file is ours, so it is left in place:
			// unlinking by path could delete another reclaimer's claim and admit two owners.
			throw new PersistenceOwnershipError(
				canonicalDataDir,
				lockPath,
				error,
				recorded.pid,
				isFileAlreadyPresent(error)
					? 'another writer is reclaiming the stale lock'
					: 'the takeover claim could not be created'
			);
		}

		const current = await this._readRecordedOwner(markerPath);
		if (current.content !== recorded.content) {
			throw new PersistenceOwnershipError(
				canonicalDataDir,
				lockPath,
				await this._discardClaim(claimPath, current.readError ?? cause),
				current.pid,
				'another writer reclaimed the stale lock first'
			);
		}

		try {
			await this._operations.rename(claimPath, markerPath);
		} catch (error) {
			throw new PersistencePublicationError(
				markerPath,
				'atomic-replacement',
				await this._discardClaim(claimPath, error)
			);
		}
		return { ...target, markerContent };
	}

	private async _discardClaim(claimPath: string, primary: unknown): Promise<unknown> {
		try {
			await this._operations.unlink(claimPath);
			return primary;
		} catch (error) {
			return isFileNotFound(error) ? primary : new AggregateError([primary, error]);
		}
	}

	private async _sweepOrSurrender(ownership: DirectoryOwnership): Promise<void> {
		try {
			await this._sweepOrphanedTemporaries(ownership.canonicalDataDir);
		} catch (sweepError) {
			try {
				await this._releaseLock(ownership);
			} catch (releaseError) {
				throw new PersistencePublicationError(
					ownership.lockPath,
					'cleanup',
					new AggregateError([sweepError, releaseError])
				);
			}
			throw sweepError;
		}
	}

	private async _sweepOrphanedTemporaries(canonicalDataDir: string): Promise<void> {
		const pattern = this._orphanedTemporary;
		if (pattern === undefined) return;
		let entries: string[];
		try {
			entries = await this._operations.readdir(canonicalDataDir);
		} catch (error) {
			throw new PersistencePublicationError(canonicalDataDir, 'cleanup', error);
		}
		for (const entry of entries.filter((name) => pattern.test(name))) {
			const orphanPath = join(canonicalDataDir, entry);
			try {
				await this._operations.unlink(orphanPath);
			} catch (error) {
				if (!isFileNotFound(error)) {
					throw new PersistencePublicationError(orphanPath, 'cleanup', error);
				}
			}
		}
	}

	private async _cleanupFailedAcquisition(
		lockPath: string,
		markerPath: string,
		acquisitionError: unknown
	): Promise<never> {
		const failures: unknown[] = [acquisitionError];
		try {
			await this._operations.unlink(markerPath);
		} catch (unlinkError) {
			if (!isFileNotFound(unlinkError)) {
				failures.push(unlinkError);
			}
		}
		try {
			await this._operations.rmdir(lockPath);
		} catch (removeDirectoryError) {
			if (!isFileNotFound(removeDirectoryError) && !isDirectoryNotEmpty(removeDirectoryError)) {
				failures.push(removeDirectoryError);
			}
		}
		throw new PersistencePublicationError(lockPath, 'cleanup', new AggregateError(failures));
	}

	private async _releaseOwnership(): Promise<void> {
		const ownership = this._ownership;
		this._ownership = undefined;
		if (!ownership) {
			return;
		}
		await this._releaseLock(ownership);
	}

	/** Removes the lock only while its marker still holds this writer's own token. */
	private async _releaseLock(ownership: DirectoryOwnership): Promise<void> {
		let current: string;
		try {
			current = await this._operations.readUtf8(ownership.markerPath);
		} catch (error) {
			if (isFileNotFound(error) || errorCode(error) === 'ENOTDIR') {
				return;
			}
			throw new PersistencePublicationError(ownership.markerPath, 'cleanup', error);
		}
		if (current !== ownership.markerContent) {
			return;
		}

		try {
			await this._operations.unlink(ownership.markerPath);
		} catch (error) {
			if (isFileNotFound(error)) {
				return;
			}
			throw new PersistencePublicationError(ownership.markerPath, 'cleanup', error);
		}

		try {
			await this._operations.rmdir(ownership.lockPath);
		} catch (error) {
			if (!isFileNotFound(error) && !isDirectoryNotEmpty(error)) {
				throw new PersistencePublicationError(ownership.lockPath, 'cleanup', error);
			}
		}
	}
}
