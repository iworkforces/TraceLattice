import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	realpath,
	rm,
	utimes,
	writeFile,
} from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { asSessionId } from '../../contracts/ids.js';
import {
	PersistenceCompatibilityError,
	PersistenceOwnershipError,
	PersistencePublicationError,
} from '../../errors.js';
import { FilePersistence } from '../../persistence/FilePersistence.js';
import {
	FILE_WRITER_LOCK_NAME,
	FILE_WRITER_MARKER_FORMAT,
	FILE_WRITER_MARKER_NAME,
	FileWriter,
	nodeFileWriterOperations,
	type FileWriterOperations,
} from '../../persistence/FileWriter.js';
import { assertNever } from '../../utils.js';
import { createTestThought } from '../helpers/factories.js';

const SESSION = asSessionId('reclaim-session');
const temporaryRoots: string[] = [];
const openBackends: FilePersistence[] = [];

type LockLayout = {
	readonly dataDir: string;
	readonly lockPath: string;
	readonly markerPath: string;
};

async function createLayout(prefix: string): Promise<LockLayout> {
	const dataDir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	temporaryRoots.push(dataDir);
	const lockPath = join(dataDir, FILE_WRITER_LOCK_NAME);
	return { dataDir, lockPath, markerPath: join(lockPath, FILE_WRITER_MARKER_NAME) };
}

async function deadPid(): Promise<number> {
	const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
	const [code] = await once(child, 'exit');
	expect(code).toBe(0);
	if (child.pid === undefined) throw new Error('Child process has no pid');
	return child.pid;
}

function markerContent(fields: Record<string, unknown>): string {
	return `${JSON.stringify({ format: FILE_WRITER_MARKER_FORMAT, ...fields })}\n`;
}

function staleMarker(pid: number, host = hostname()): string {
	return markerContent({ hostname: host, pid, token: randomUUID() });
}

async function plantLock(layout: LockLayout, marker: string | undefined): Promise<void> {
	await mkdir(layout.lockPath);
	if (marker !== undefined) await writeFile(layout.markerPath, marker, 'utf-8');
}

async function lockState(lockPath: string): Promise<readonly string[]> {
	const entries = (await readdir(lockPath)).sort();
	return Promise.all(
		entries.map(async (entry) => `${entry}=${await readFile(join(lockPath, entry), 'utf-8')}`)
	);
}

async function seedSnapshot(dataDir: string, thought: string): Promise<void> {
	const seed = await FilePersistence.create({ dataDir });
	await seed.saveThoughtForSession(
		SESSION,
		createTestThought({ id: `seed-${thought}`, thought, session_id: SESSION })
	);
	await seed.close();
}

async function create(
	dataDir: string,
	writerOperations?: FileWriterOperations
): Promise<FilePersistence> {
	const backend = await FilePersistence.create(
		writerOperations === undefined ? { dataDir } : { dataDir, writerOperations }
	);
	openBackends.push(backend);
	return backend;
}

function probing(probeProcess: (pid: number) => void): FileWriterOperations {
	return { ...nodeFileWriterOperations, probeProcess };
}

afterEach(async () => {
	await Promise.all(openBackends.splice(0).map(async (backend) => await backend.close()));
	await Promise.all(
		temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true }))
	);
});

describe('FileWriter stale lock reclaim', () => {
	it('reclaims a dead same-host owner and restores its snapshot', async () => {
		// Given
		const layout = await createLayout('tracelattice-reclaim-dead-');
		await seedSnapshot(layout.dataDir, 'before-crash');
		await plantLock(layout, staleMarker(await deadPid()));

		// When
		const backend = await create(layout.dataDir);

		// Then
		expect(
			(await backend.loadHistoryForSession(SESSION)).map((thought) => thought.thought)
		).toEqual(['before-crash']);
		expect(await readdir(layout.lockPath)).toEqual([FILE_WRITER_MARKER_NAME]);
		expect(JSON.parse(await readFile(layout.markerPath, 'utf-8'))).toMatchObject({
			format: FILE_WRITER_MARKER_FORMAT,
			hostname: hostname(),
			pid: process.pid,
		});
		await backend.close();
		expect(await readdir(layout.dataDir)).toEqual(['snapshot.json']);
	});

	it.each([
		['a live owner', async () => staleMarker(process.ppid)],
		['this process as owner', async () => staleMarker(process.pid)],
		['another host', async () => staleMarker(await deadPid(), 'another-host.invalid')],
		[
			'a missing hostname',
			async () => markerContent({ pid: await deadPid(), token: randomUUID() }),
		],
		[
			'an empty hostname',
			async () => markerContent({ hostname: '', pid: await deadPid(), token: randomUUID() }),
		],
		[
			'a non-string hostname',
			async () => markerContent({ hostname: 7, pid: await deadPid(), token: randomUUID() }),
		],
		['a legacy pid-only marker', async () => `${await deadPid()}\n`],
		['a zero pid', async () => staleMarker(0)],
		['a negative pid', async () => staleMarker(-1)],
		[
			'an invalid token',
			async () => markerContent({ hostname: hostname(), pid: await deadPid(), token: '../x' }),
		],
		['an unknown marker format', async () => `${JSON.stringify({ pid: await deadPid() })}\n`],
		['malformed JSON', async () => '{"format":'],
		['an empty lock directory', async () => undefined],
	])('fails closed on %s and leaves the lock untouched', async (_label, marker) => {
		// Given
		const layout = await createLayout('tracelattice-reclaim-closed-');
		await plantLock(layout, await marker());
		const before = await lockState(layout.lockPath);

		// When / Then
		await expect(FilePersistence.create({ dataDir: layout.dataDir })).rejects.toMatchObject({
			code: 'PERSISTENCE_OWNERSHIP',
		});
		expect(await lockState(layout.lockPath)).toEqual(before);
	});

	it('fails closed on a legacy lock directory without a current marker', async () => {
		// Given
		const layout = await createLayout('tracelattice-reclaim-legacy-');
		const pid = await deadPid();
		await plantLock(layout, undefined);
		await writeFile(join(layout.lockPath, `${pid}-${randomUUID()}.owner`), `${pid}\n`, 'utf-8');
		const before = await lockState(layout.lockPath);

		// When / Then
		await expect(FilePersistence.create({ dataDir: layout.dataDir })).rejects.toMatchObject({
			code: 'PERSISTENCE_OWNERSHIP',
			ownerPid: undefined,
		});
		expect(await lockState(layout.lockPath)).toEqual(before);
	});

	it('names the lock path and the recorded owner pid in the ownership error', async () => {
		// Given
		const layout = await createLayout('tracelattice-reclaim-message-');
		await plantLock(layout, staleMarker(process.ppid));

		// When
		const failure = await FilePersistence.create({ dataDir: layout.dataDir }).catch(
			(error: unknown) => error
		);

		// Then
		expect(failure).toBeInstanceOf(PersistenceOwnershipError);
		expect(failure).toMatchObject({
			code: 'PERSISTENCE_OWNERSHIP',
			lockPath: layout.lockPath,
			ownerPid: process.ppid,
			message: expect.stringContaining(`(lock '${layout.lockPath}', owner pid ${process.ppid})`),
		});
	});

	it('reports a lock without a readable owner pid', async () => {
		// Given
		const layout = await createLayout('tracelattice-reclaim-no-pid-');
		await plantLock(layout, undefined);

		// When / Then
		await expect(FilePersistence.create({ dataDir: layout.dataDir })).rejects.toThrow(
			`(lock '${layout.lockPath}', no readable owner pid)`
		);
	});

	it.each([
		['EPERM', Object.assign(new Error('kill ESRCH'), { code: 'EPERM', errno: -3 }), false],
		['an unknown code', Object.assign(new Error('No such process'), { code: 'EINVAL' }), false],
		['no code', new Error('ESRCH'), false],
		[
			'ESRCH with a negative errno',
			Object.assign(new Error('x'), { code: 'ESRCH', errno: -3 }),
			true,
		],
		[
			'ESRCH with a positive errno',
			Object.assign(new Error('y'), { code: 'ESRCH', errno: 3 }),
			true,
		],
		['a plain ESRCH object', { code: 'ESRCH' }, true],
	])('decides liveness from the probe error code only: %s', async (_label, thrown, reclaims) => {
		// Given
		const layout = await createLayout('tracelattice-reclaim-probe-');
		await plantLock(layout, staleMarker(424242));
		const before = await lockState(layout.lockPath);
		const operations = probing(() => {
			throw thrown;
		});

		// When
		const outcome = await create(layout.dataDir, operations).then(
			() => 'owner',
			(error: unknown) => error
		);

		// Then
		if (reclaims) {
			expect(outcome).toBe('owner');
			expect(JSON.parse(await readFile(layout.markerPath, 'utf-8'))).toMatchObject({
				pid: process.pid,
			});
			return;
		}
		expect(outcome).toMatchObject({ code: 'PERSISTENCE_OWNERSHIP', ownerPid: 424242 });
		expect(await lockState(layout.lockPath)).toEqual(before);
	});
});

describe('FileWriter stale lock races', () => {
	it('lets exactly one of two simultaneous reclaimers own the lock', async () => {
		// Given
		const layout = await createLayout('tracelattice-reclaim-race-');
		await plantLock(layout, staleMarker(await deadPid()));

		// When
		const outcomes = await Promise.allSettled([create(layout.dataDir), create(layout.dataDir)]);

		// Then
		const owners: FilePersistence[] = [];
		const rejections: unknown[] = [];
		for (const outcome of outcomes) {
			switch (outcome.status) {
				case 'fulfilled':
					owners.push(outcome.value);
					break;
				case 'rejected':
					rejections.push(outcome.reason);
					break;
				default:
					assertNever(outcome);
			}
		}
		expect(owners).toHaveLength(1);
		expect(rejections).toEqual([expect.objectContaining({ code: 'PERSISTENCE_OWNERSHIP' })]);
		expect(await readdir(layout.lockPath)).toEqual([FILE_WRITER_MARKER_NAME]);
	});

	it('rejects a late reclaimer that read the stale marker before the winner replaced it', async () => {
		// Given
		const layout = await createLayout('tracelattice-reclaim-late-');
		await plantLock(layout, staleMarker(await deadPid()));
		const staleRead = Promise.withResolvers<void>();
		const resumeLate = Promise.withResolvers<void>();
		let firstMarkerRead = true;
		const lateOperations: FileWriterOperations = {
			...nodeFileWriterOperations,
			readUtf8: async (path) => {
				const content = await nodeFileWriterOperations.readUtf8(path);
				if (firstMarkerRead && path === layout.markerPath) {
					firstMarkerRead = false;
					staleRead.resolve();
					await resumeLate.promise;
				}
				return content;
			},
		};

		// When
		const late = create(layout.dataDir, lateOperations).catch((error: unknown) => error);
		await staleRead.promise;
		const winner = await create(layout.dataDir);
		const winnerMarker = await readFile(layout.markerPath, 'utf-8');
		resumeLate.resolve();

		// Then
		expect(await late).toMatchObject({ code: 'PERSISTENCE_OWNERSHIP' });
		expect(await readdir(layout.lockPath)).toEqual([FILE_WRITER_MARKER_NAME]);
		expect(await readFile(layout.markerPath, 'utf-8')).toBe(winnerMarker);
		await winner.close();
		expect(await readdir(layout.dataDir)).not.toContain(FILE_WRITER_LOCK_NAME);
	});

	it('rejects a reclaimer whose claim is held by a reclaimer still in progress', async () => {
		// Given
		const layout = await createLayout('tracelattice-reclaim-claim-');
		await plantLock(layout, staleMarker(await deadPid()));
		const claimed = Promise.withResolvers<void>();
		const resumeFirst = Promise.withResolvers<void>();
		const firstOperations: FileWriterOperations = {
			...nodeFileWriterOperations,
			writeExclusiveUtf8: async (path, content) => {
				await nodeFileWriterOperations.writeExclusiveUtf8(path, content);
				if (path.endsWith('.claim')) {
					claimed.resolve();
					await resumeFirst.promise;
				}
			},
		};

		// When
		const first = create(layout.dataDir, firstOperations);
		await claimed.promise;
		const second = await create(layout.dataDir).catch((error: unknown) => error);
		resumeFirst.resolve();
		const owner = await first;

		// Then
		expect(second).toMatchObject({ code: 'PERSISTENCE_OWNERSHIP' });
		expect(await readdir(layout.lockPath)).toEqual([FILE_WRITER_MARKER_NAME]);
		await owner.close();
		expect(await readdir(layout.dataDir)).not.toContain(FILE_WRITER_LOCK_NAME);
	});

	it('leaves a claim it failed to create in place for the reclaimer that holds it', async () => {
		// Given
		const layout = await createLayout('tracelattice-reclaim-claim-fault-');
		const staleToken = randomUUID();
		const stale = markerContent({ hostname: hostname(), pid: await deadPid(), token: staleToken });
		await plantLock(layout, stale);
		const foreignClaim = staleMarker(process.ppid);
		const faultingOperations: FileWriterOperations = {
			...nodeFileWriterOperations,
			writeExclusiveUtf8: async (path, content) => {
				if (!path.endsWith('.claim')) {
					await nodeFileWriterOperations.writeExclusiveUtf8(path, content);
					return;
				}
				await writeFile(path, foreignClaim, 'utf-8');
				throw Object.assign(new Error('injected'), { code: 'EIO' });
			},
		};

		// When
		const failure = await create(layout.dataDir, faultingOperations).catch(
			(error: unknown) => error
		);

		// Then
		expect(failure).toMatchObject({ code: 'PERSISTENCE_OWNERSHIP' });
		expect(await lockState(layout.lockPath)).toEqual(
			[`${staleToken}.claim=${foreignClaim}`, `${FILE_WRITER_MARKER_NAME}=${stale}`].sort()
		);
	});

	it('leaves a successor marker in place when the reclaimed owner closes', async () => {
		// Given
		const layout = await createLayout('tracelattice-reclaim-successor-');
		await plantLock(layout, staleMarker(await deadPid()));
		const backend = await create(layout.dataDir);
		const successor = staleMarker(process.ppid);
		await writeFile(layout.markerPath, successor, 'utf-8');

		// When
		await backend.close();

		// Then
		expect(await readFile(layout.markerPath, 'utf-8')).toBe(successor);
	});
});

describe('FileWriter lock with the pid of this process', () => {
	const PROCESS_START = performance.timeOrigin;

	/** Dates the marker, because the file system stamps a planted one with the present. */
	async function dateMarker(layout: LockLayout, time: number): Promise<void> {
		await utimes(layout.markerPath, new Date(time), new Date(time));
	}

	async function plantOwnPidLock(layout: LockLayout, time?: number): Promise<void> {
		await plantLock(layout, staleMarker(process.pid));
		if (time !== undefined) await dateMarker(layout, time);
	}

	/** Loads the module again, as a second installed copy of the package in this process would. */
	async function importSecondCopy(): Promise<typeof FilePersistence> {
		vi.resetModules();
		const copy = await import('../../persistence/FilePersistence.js');
		expect(copy.FilePersistence).not.toBe(FilePersistence);
		return copy.FilePersistence;
	}

	async function expectRefused(layout: LockLayout, operations?: FileWriterOperations) {
		const before = await lockState(layout.lockPath);
		await expect(create(layout.dataDir, operations)).rejects.toMatchObject({
			code: 'PERSISTENCE_OWNERSHIP',
			ownerPid: process.pid,
		});
		expect(await lockState(layout.lockPath)).toEqual(before);
	}

	it('reclaims a lock that an earlier process with this pid left behind', async () => {
		// Given
		const layout = await createLayout('tracelattice-same-pid-old-');
		await seedSnapshot(layout.dataDir, 'before-kill');
		await plantOwnPidLock(layout, PROCESS_START - 1000);
		const orphan = `.snapshot.json.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(join(layout.dataDir, orphan), '{"partial":', 'utf-8');
		const stale = await readFile(layout.markerPath, 'utf-8');

		// When
		const backend = await create(layout.dataDir);

		// Then
		expect(
			(await backend.loadHistoryForSession(SESSION)).map((thought) => thought.thought)
		).toEqual(['before-kill']);
		expect((await readdir(layout.dataDir)).sort()).toEqual([
			FILE_WRITER_LOCK_NAME,
			'snapshot.json',
		]);
		expect(await readdir(layout.lockPath)).toEqual([FILE_WRITER_MARKER_NAME]);
		const current = await readFile(layout.markerPath, 'utf-8');
		expect(current).not.toBe(stale);
		expect(JSON.parse(current)).toEqual({
			format: FILE_WRITER_MARKER_FORMAT,
			hostname: hostname(),
			pid: process.pid,
			token: expect.stringMatching(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/),
		});
		await expectRefused(layout);
	});

	it('refuses a lock that was taken after this process started', async () => {
		// Given
		const layout = await createLayout('tracelattice-same-pid-fresh-');
		await plantOwnPidLock(layout);

		// When / Then
		await expectRefused(layout);
	});

	it('refuses a lock that a second copy of the module holds, whatever its marker time', async () => {
		// Given
		const layout = await createLayout('tracelattice-same-pid-copy-');
		const SecondCopy = await importSecondCopy();
		const holder = await SecondCopy.create({ dataDir: layout.dataDir });

		try {
			// When / Then
			await expectRefused(layout);
			await dateMarker(layout, PROCESS_START - 60_000);
			await expectRefused(layout);
		} finally {
			await holder.close();
		}
		await (await create(layout.dataDir)).close();
	});

	it('lets exactly one of two simultaneous starts reclaim the lock', async () => {
		// Given
		const layout = await createLayout('tracelattice-same-pid-race-');
		const SecondCopy = await importSecondCopy();
		await plantOwnPidLock(layout, PROCESS_START - 60_000);

		// When
		const outcomes = await Promise.allSettled([
			create(layout.dataDir),
			SecondCopy.create({ dataDir: layout.dataDir }),
		]);

		// Then
		const owners = outcomes.filter((outcome) => outcome.status === 'fulfilled');
		const rejections = outcomes.filter((outcome) => outcome.status === 'rejected');
		expect(owners).toHaveLength(1);
		expect(rejections.map((outcome) => outcome.reason)).toEqual([
			expect.objectContaining({ code: 'PERSISTENCE_OWNERSHIP' }),
		]);
		expect(await readdir(layout.lockPath)).toEqual([FILE_WRITER_MARKER_NAME]);
		await expectRefused(layout);
		await Promise.all(owners.map(async (outcome) => await outcome.value.close()));
	});

	it.each([
		['the marker is older than both readings of the start', -1000, -1000, true],
		['the marker is as old as the process', 0, 0, false],
		['the clock was set back before the marker was written', -3_600_000, 1000, false],
		['the clock was set forward after the marker was written', 1000, -3_600_000, false],
	])(
		'takes over only what no single change of the clock explains: %s',
		async (_label, sinceStart, sinceStartByUptime, reclaims) => {
			// Given
			const layout = await createLayout('tracelattice-same-pid-clock-');
			const writtenAt = Math.ceil(PROCESS_START) + 5000;
			await plantOwnPidLock(layout, writtenAt);
			const uptime = 10_000;
			const operations: FileWriterOperations = {
				...nodeFileWriterOperations,
				processClock: () => ({
					startedAt: writtenAt - sinceStart,
					now: writtenAt - sinceStartByUptime + uptime,
					uptime,
				}),
			};

			// When / Then
			if (reclaims) await create(layout.dataDir, operations);
			else await expectRefused(layout, operations);
		}
	);

	it.each<[string, Partial<FileWriterOperations>]>([
		['the thread cannot tell when the process started', { processClock: () => undefined }],
		[
			'the marker time cannot be read',
			{
				modifiedAt: async () => {
					throw Object.assign(new Error('injected'), { code: 'EIO' });
				},
			},
		],
	])('refuses the lock when %s', async (_label, faulty) => {
		// Given
		const layout = await createLayout('tracelattice-same-pid-unknown-');
		await plantOwnPidLock(layout, PROCESS_START - 60_000);

		// When / Then
		await expectRefused(layout, { ...nodeFileWriterOperations, ...faulty });
	});

	describe('from a worker thread', () => {
		const LIMIT_MS = 20_000;

		function startWorker(dataDir: string) {
			const worker = new Worker(new URL('./file-writer-worker.fixture.mjs', import.meta.url), {
				execArgv: ['--import', new URL('./typescript-source.hooks.mjs', import.meta.url).href],
				workerData: { dataDir, sessionId: SESSION },
			});
			onTestFinished(async () => {
				await worker.terminate();
			});
			const signal = AbortSignal.timeout(LIMIT_MS);
			const exited = once(worker, 'exit', { signal });
			const report = once(worker, 'message', { signal }).then(([message]: unknown[]) => message);
			return {
				report,
				async release(): Promise<void> {
					worker.postMessage('release');
					expect(await exited).toEqual([0]);
				},
			};
		}

		it('reclaims a lock older than the process', async () => {
			// Given
			const layout = await createLayout('tracelattice-worker-old-');
			await seedSnapshot(layout.dataDir, 'before-kill');
			await plantOwnPidLock(layout, PROCESS_START - 1000);

			// When
			const worker = startWorker(layout.dataDir);

			// Then
			expect(await worker.report).toEqual({ history: ['before-kill'] });
			await worker.release();
		});

		it('refuses a lock taken after the process but before the thread started', async () => {
			// Given
			const layout = await createLayout('tracelattice-worker-fresh-');
			await plantOwnPidLock(layout);
			const before = await lockState(layout.lockPath);

			// When
			const worker = startWorker(layout.dataDir);

			// Then
			expect(await worker.report).toMatchObject({ code: 'PERSISTENCE_OWNERSHIP' });
			expect(await lockState(layout.lockPath)).toEqual(before);
		});

		it('keeps its lock against the main thread, whatever its marker time', async () => {
			// Given
			const layout = await createLayout('tracelattice-worker-holds-');
			const worker = startWorker(layout.dataDir);
			expect(await worker.report).toEqual({ history: [] });

			// When / Then
			await expectRefused(layout);
			await dateMarker(layout, PROCESS_START - 60_000);
			await expectRefused(layout);
			await worker.release();
			expect(await readdir(layout.dataDir)).toEqual([]);
		});
	});
});

describe('FileWriter orphaned temporary sweep', () => {
	function orphanName(pid: number): string {
		return `.snapshot.json.${pid}.${randomUUID()}.tmp`;
	}

	it.each([
		['after reclaiming a stale lock', true],
		['on a fresh acquisition', false],
	])('removes its own orphaned temporaries %s', async (_label, stale) => {
		// Given
		const layout = await createLayout('tracelattice-sweep-');
		await seedSnapshot(layout.dataDir, 'kept');
		const pid = await deadPid();
		await writeFile(join(layout.dataDir, orphanName(pid)), '{"partial":', 'utf-8');
		if (stale) await plantLock(layout, staleMarker(pid));

		// When
		const backend = await create(layout.dataDir);

		// Then
		expect(
			(await backend.loadHistoryForSession(SESSION)).map((thought) => thought.thought)
		).toEqual(['kept']);
		expect((await readdir(layout.dataDir)).sort()).toEqual([
			FILE_WRITER_LOCK_NAME,
			'snapshot.json',
		]);
	});

	it.each([
		'.snapshot.json.tmp',
		'.snapshot.json.0.4f0c2d4e-7f43-4b9a-9d55-2f2f0f0f0f0f.tmp',
		'.snapshot.json.12.not-a-uuid.tmp',
		'.other.json.12.4f0c2d4e-7f43-4b9a-9d55-2f2f0f0f0f0f.tmp',
		'notes.txt',
	])('still rejects the foreign entry %s through the v2 layout check', async (entry) => {
		// Given
		const layout = await createLayout('tracelattice-sweep-foreign-');
		await seedSnapshot(layout.dataDir, 'kept');
		await writeFile(join(layout.dataDir, entry), 'foreign', 'utf-8');
		await plantLock(layout, staleMarker(await deadPid()));

		// When / Then
		await expect(FilePersistence.create({ dataDir: layout.dataDir })).rejects.toBeInstanceOf(
			PersistenceCompatibilityError
		);
		expect(await readFile(join(layout.dataDir, entry), 'utf-8')).toBe('foreign');
	});

	it('releases ownership before a failed sweep surfaces', async () => {
		// Given
		const layout = await createLayout('tracelattice-sweep-failure-');
		const orphan = join(layout.dataDir, orphanName(await deadPid()));
		await writeFile(orphan, 'partial', 'utf-8');
		const writer = new FileWriter(
			layout.dataDir,
			{
				...nodeFileWriterOperations,
				unlink: async (path) => {
					if (path === orphan) throw Object.assign(new Error('injected'), { code: 'EACCES' });
					await nodeFileWriterOperations.unlink(path);
				},
			},
			'snapshot.json'
		);

		// When
		const failure = await writer.ready().catch((error: unknown) => error);

		// Then
		expect(failure).toBeInstanceOf(PersistencePublicationError);
		expect(failure).toMatchObject({ stage: 'cleanup', path: orphan });
		expect(await readdir(layout.dataDir)).toEqual([orphan.slice(layout.dataDir.length + 1)]);
		await writer.close();
	});
});
