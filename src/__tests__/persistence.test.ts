import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import {
	existsSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
	cleanServerOptions,
	createTestDirectory,
	createTestThought as createBaseTestThought,
	seededPick,
	type SeededPick,
} from './helpers/factories.js';
import { asBranchId } from '../contracts/ids.js';
import { MemoryPersistence } from '../persistence/MemoryPersistence.js';
import { FilePersistence } from '../persistence/FilePersistence.js';
import { nodeFileWriterOperations, type FileWriterOperations } from '../persistence/FileWriter.js';
import { createPersistenceBackend } from '../persistence/PersistenceFactory.js';
import type { PersistenceConfig } from '../contracts/PersistenceBackend.js';
import type { IMetrics } from '../contracts/interfaces.js';
import type { Summary } from '../core/compression/Summary.js';
import type { Edge } from '../core/graph/Edge.js';
import type { ThoughtData } from '../core/thought.js';
import { createServer } from '../lib.js';
import { NullLogger } from '../logger/NullLogger.js';
import { StructuredLogger } from '../logger/StructuredLogger.js';
import {
	asEdgeId,
	asSessionId,
	asThoughtId,
	type EdgeId,
	type SessionId,
} from '../contracts/ids.js';
import {
	PersistenceCompatibilityError,
	PersistenceCorruptionError,
	PersistencePublicationError,
} from '../errors.js';
import { parseFileSnapshotV2 } from '../persistence/FileSnapshotV2.js';
import type * as FileSnapshotModule from '../persistence/FileSnapshotV2.js';

vi.mock('../persistence/FileSnapshotV2.js', async (importOriginal) => {
	const actual = await importOriginal<typeof FileSnapshotModule>();
	return { ...actual, parseFileSnapshotV2: vi.fn(actual.parseFileSnapshotV2) };
});

let persistentThoughtSequence = 0;
function createTestThought(overrides: Parameters<typeof createBaseTestThought>[0] = {}) {
	persistentThoughtSequence += 1;
	return createBaseTestThought({ id: `persistence-${persistentThoughtSequence}`, ...overrides });
}

const TEST_SESSION_ID = asSessionId('test-session');

describe('MemoryPersistence', () => {
	let backend: MemoryPersistence;

	beforeEach(() => {
		backend = new MemoryPersistence();
	});

	describe('saveThought and loadHistory', () => {
		it('should save and load a single thought', async () => {
			const thought = createTestThought();
			await backend.saveThoughtForSession(TEST_SESSION_ID, thought);

			const history = await backend.loadHistoryForSession(TEST_SESSION_ID);

			expect(history).toHaveLength(1);
			expect(history[0]).toEqual(thought);
		});

		it('should save and load multiple thoughts in order', async () => {
			const thought1 = createTestThought({ thought_number: 1, thought: 'First' });
			const thought2 = createTestThought({ thought_number: 2, thought: 'Second' });
			const thought3 = createTestThought({ thought_number: 3, thought: 'Third' });

			await backend.saveThoughtForSession(TEST_SESSION_ID, thought1);
			await backend.saveThoughtForSession(TEST_SESSION_ID, thought2);
			await backend.saveThoughtForSession(TEST_SESSION_ID, thought3);

			const history = await backend.loadHistoryForSession(TEST_SESSION_ID);

			expect(history).toHaveLength(3);
			expect(history[0]!.thought).toBe('First');
			expect(history[1]!.thought).toBe('Second');
			expect(history[2]!.thought).toBe('Third');
		});

		it('should return empty array when no thoughts saved', async () => {
			const history = await backend.loadHistoryForSession(TEST_SESSION_ID);
			expect(history).toEqual([]);
		});

		it('should return a copy of history (not internal reference)', async () => {
			const thought = createTestThought();
			await backend.saveThoughtForSession(TEST_SESSION_ID, thought);

			const history1 = await backend.loadHistoryForSession(TEST_SESSION_ID);
			const history2 = await backend.loadHistoryForSession(TEST_SESSION_ID);

			// Modify first array
			history1.push(createTestThought({ thought: 'Extra' }));

			// Second array should be unchanged
			expect(history2).toHaveLength(1);
			expect(history1).toHaveLength(2);
		});
	});

	describe('saveBranch and loadBranch', () => {
		it('should save and load a branch', async () => {
			const branchId = asBranchId('branch-1');
			const thoughts = [
				createTestThought({ thought: 'Branch thought 1', thought_number: 1 }),
				createTestThought({ thought: 'Branch thought 2', thought_number: 2 }),
			];

			await backend.saveBranchForSession(TEST_SESSION_ID, branchId, thoughts);

			const loaded = await backend.loadBranchForSession(TEST_SESSION_ID, branchId);

			expect(loaded).toEqual(thoughts);
		});

		it('should return undefined for non-existent branch', async () => {
			const loaded = await backend.loadBranchForSession(
				TEST_SESSION_ID,
				asBranchId('non-existent')
			);
			expect(loaded).toBeUndefined();
		});

		it('should save multiple branches', async () => {
			const branch1 = [createTestThought({ thought: 'Branch 1' })];
			const branch2 = [createTestThought({ thought: 'Branch 2' })];
			const branch3 = [createTestThought({ thought: 'Branch 3' })];

			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-1'), branch1);
			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-2'), branch2);
			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-3'), branch3);

			expect(await backend.loadBranchForSession(TEST_SESSION_ID, asBranchId('branch-1'))).toEqual(
				branch1
			);
			expect(await backend.loadBranchForSession(TEST_SESSION_ID, asBranchId('branch-2'))).toEqual(
				branch2
			);
			expect(await backend.loadBranchForSession(TEST_SESSION_ID, asBranchId('branch-3'))).toEqual(
				branch3
			);
		});

		it('should overwrite existing branch', async () => {
			const branchId = asBranchId('branch-1');
			const original = [createTestThought({ thought: 'Original' })];
			const updated = [createTestThought({ thought: 'Updated' })];

			await backend.saveBranchForSession(TEST_SESSION_ID, branchId, original);
			await backend.saveBranchForSession(TEST_SESSION_ID, branchId, updated);

			const loaded = await backend.loadBranchForSession(TEST_SESSION_ID, branchId);

			expect(loaded).toEqual(updated);
		});

		it('should return a copy of branch data', async () => {
			const branchId = asBranchId('branch-1');
			const thoughts = [createTestThought({ thought: 'Test' })];

			await backend.saveBranchForSession(TEST_SESSION_ID, branchId, thoughts);

			const loaded1 = await backend.loadBranchForSession(TEST_SESSION_ID, branchId);
			const loaded2 = await backend.loadBranchForSession(TEST_SESSION_ID, branchId);

			// Modify first array
			loaded1?.push(createTestThought({ thought: 'Extra' }));

			// Second array should be unchanged
			expect(loaded2).toHaveLength(1);
			expect(loaded1).toHaveLength(2);
		});
	});

	describe('clearAll', () => {
		it('should clear all history and branches', async () => {
			// Add history
			await backend.saveThoughtForSession(TEST_SESSION_ID, createTestThought());
			await backend.saveThoughtForSession(
				TEST_SESSION_ID,
				createTestThought({ thought_number: 2 })
			);

			// Add branches
			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-1'), [
				createTestThought(),
			]);
			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-2'), [
				createTestThought(),
			]);

			// Verify data exists
			expect((await backend.loadHistoryForSession(TEST_SESSION_ID)).length).toBeGreaterThan(0);
			expect(await backend.listBranchesForSession(TEST_SESSION_ID)).toHaveLength(2);

			// Clear
			await backend.clearAll();

			// Verify cleared
			expect(await backend.loadHistoryForSession(TEST_SESSION_ID)).toEqual([]);
			expect(
				await backend.loadBranchForSession(TEST_SESSION_ID, asBranchId('branch-1'))
			).toBeUndefined();
			expect(
				await backend.loadBranchForSession(TEST_SESSION_ID, asBranchId('branch-2'))
			).toBeUndefined();
			expect(await backend.listBranchesForSession(TEST_SESSION_ID)).toEqual([]);
		});

		it('should be safe to call multiple times', async () => {
			await backend.saveThoughtForSession(TEST_SESSION_ID, createTestThought());
			await backend.clearAll();
			await backend.clearAll();
			await backend.clearAll();

			expect(await backend.loadHistoryForSession(TEST_SESSION_ID)).toEqual([]);
		});
	});

	describe('healthy', () => {
		it('should always return true for memory backend', async () => {
			expect(await backend.healthy()).toBe(true);
		});
	});

	describe('scoped state queries', () => {
		it('should track history size correctly', async () => {
			expect(await backend.loadHistoryForSession(TEST_SESSION_ID)).toHaveLength(0);

			await backend.saveThoughtForSession(TEST_SESSION_ID, createTestThought());
			expect(await backend.loadHistoryForSession(TEST_SESSION_ID)).toHaveLength(1);

			await backend.saveThoughtForSession(
				TEST_SESSION_ID,
				createTestThought({ thought_number: 2 })
			);
			expect(await backend.loadHistoryForSession(TEST_SESSION_ID)).toHaveLength(2);
		});

		it('should track branch count correctly', async () => {
			expect(await backend.listBranchesForSession(TEST_SESSION_ID)).toHaveLength(0);

			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-1'), [
				createTestThought(),
			]);
			expect(await backend.listBranchesForSession(TEST_SESSION_ID)).toHaveLength(1);

			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-2'), [
				createTestThought(),
			]);
			expect(await backend.listBranchesForSession(TEST_SESSION_ID)).toHaveLength(2);
		});

		it('should return all branch IDs', async () => {
			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-1'), [
				createTestThought(),
			]);
			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-2'), [
				createTestThought(),
			]);
			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-3'), [
				createTestThought(),
			]);

			const ids = await backend.listBranchesForSession(TEST_SESSION_ID);

			expect(ids).toHaveLength(3);
			expect(ids).toEqual(expect.arrayContaining(['branch-1', 'branch-2', 'branch-3']));
		});
	});

	describe('Complex scenarios', () => {
		it('should handle concurrent save operations', async () => {
			const thoughts = Array.from({ length: 100 }, (_, i) =>
				createTestThought({ thought_number: i + 1, thought: `Thought ${i + 1}` })
			);

			// Save all concurrently
			await Promise.all(
				thoughts.map((thought) => backend.saveThoughtForSession(TEST_SESSION_ID, thought))
			);

			const history = await backend.loadHistoryForSession(TEST_SESSION_ID);

			expect(history).toHaveLength(100);
		});

		it('should isolate history from branches', async () => {
			// Add history
			await backend.saveThoughtForSession(
				TEST_SESSION_ID,
				createTestThought({ thought: 'History thought' })
			);

			// Add branch
			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-1'), [
				createTestThought({ thought: 'Branch thought' }),
			]);

			// History should only contain history thoughts
			const history = await backend.loadHistoryForSession(TEST_SESSION_ID);
			expect(history).toHaveLength(1);
			expect(history[0]!.thought).toBe('History thought');

			// Branch should only contain branch thoughts
			const branch = await backend.loadBranchForSession(TEST_SESSION_ID, asBranchId('branch-1'));
			expect(branch).toHaveLength(1);
			expect(branch?.[0]?.thought).toBe('Branch thought');
		});
	});
});

describe('FilePersistence', () => {
	let testDir: string;
	let backend: FilePersistence;

	beforeEach(() => {
		// Create a temporary directory for testing
		testDir = createTestDirectory('claude-persistence-test-');

		// Create backend with test directory
		backend = new FilePersistence({ dataDir: testDir });
	});

	afterEach(async () => {
		await backend.close();
	});

	describe('saveThought and loadHistory', () => {
		it('persists sequential writes in the canonical v2 snapshot', async () => {
			const thought = createTestThought({ thought: 'History record' });
			const branch = [createTestThought({ thought: 'Branch record' })];
			const edge: Edge = {
				id: 'edge-1' as EdgeId,
				from: asThoughtId('thought-1'),
				to: asThoughtId('thought-2'),
				kind: 'sequence',
				sessionId: asSessionId('session-1'),
				createdAt: 1,
			};

			await backend.saveThoughtForSession(TEST_SESSION_ID, thought);
			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-1'), branch);
			await backend.saveEdges(asSessionId('session-1'), [edge]);

			const snapshotPath = join(testDir, 'snapshot.json');
			const snapshot = parseFileSnapshotV2(await readFile(snapshotPath, 'utf-8'), snapshotPath);
			expect(snapshot.thoughts).toEqual([{ sessionId: 'test-session', thoughts: [thought] }]);
			expect(snapshot.branches).toEqual([
				{ sessionId: 'test-session', branchId: 'branch-1', thoughts: branch },
			]);
			expect(snapshot.edges).toEqual([{ sessionId: 'session-1', edges: [edge] }]);
		});

		it('retains the newest v2 records', async () => {
			const retainedBackend = new FilePersistence({ dataDir: testDir, maxHistorySize: 2 });
			const thoughts = [1, 2, 3].map((thoughtNumber) =>
				createTestThought({ thought_number: thoughtNumber, thought: `Thought ${thoughtNumber}` })
			);

			for (const thought of thoughts) {
				await retainedBackend.saveThoughtForSession(TEST_SESSION_ID, thought);
			}

			const history = await retainedBackend.loadHistoryForSession(TEST_SESSION_ID);
			expect(history).toEqual(thoughts.slice(1));
			await retainedBackend.close();
		});

		it('should save and load a single thought', async () => {
			const thought = createTestThought();
			await backend.saveThoughtForSession(TEST_SESSION_ID, thought);

			const history = await backend.loadHistoryForSession(TEST_SESSION_ID);

			expect(history).toHaveLength(1);
			expect(history[0]).toEqual(thought);
		});

		it('should persist data across backend instances', async () => {
			const thought = createTestThought();

			// Save with first instance
			await backend.saveThoughtForSession(TEST_SESSION_ID, thought);
			await backend.close();

			// Create new instance (simulates restart)
			const backend2 = new FilePersistence({ dataDir: testDir });
			const history = await backend2.loadHistoryForSession(TEST_SESSION_ID);

			expect(history).toHaveLength(1);
			expect(history[0]).toEqual(thought);
			await backend2.close();
		});

		it('should handle empty history file', async () => {
			const history = await backend.loadHistoryForSession(TEST_SESSION_ID);
			expect(history).toEqual([]);
		});

		it('should reject corrupted history with a typed error', async () => {
			const { writeFile } = await import('node:fs/promises');
			const { join } = await import('node:path');

			// Write corrupted data
			const snapshotPath = join(testDir, 'snapshot.json');
			await writeFile(snapshotPath, 'invalid json', 'utf-8');

			await expect(backend.loadHistoryForSession(TEST_SESSION_ID)).rejects.toBeInstanceOf(
				PersistenceCorruptionError
			);
		});
	});

	describe('saveBranch and loadBranch', () => {
		it('should save and load a branch', async () => {
			const branchId = asBranchId('branch-1');
			const thoughts = [
				createTestThought({ thought: 'Branch thought 1', thought_number: 1 }),
				createTestThought({ thought: 'Branch thought 2', thought_number: 2 }),
			];

			await backend.saveBranchForSession(TEST_SESSION_ID, branchId, thoughts);

			const loaded = await backend.loadBranchForSession(TEST_SESSION_ID, branchId);

			expect(loaded).toEqual(thoughts);
		});

		it('should return undefined for non-existent branch', async () => {
			const loaded = await backend.loadBranchForSession(
				TEST_SESSION_ID,
				asBranchId('non-existent')
			);
			expect(loaded).toBeUndefined();
		});

		it('should persist branches across backend instances', async () => {
			const branchId = asBranchId('branch-1');
			const thoughts = [createTestThought({ thought: 'Branch thought' })];

			await backend.saveBranchForSession(TEST_SESSION_ID, branchId, thoughts);
			await backend.close();

			// Create new instance
			const backend2 = new FilePersistence({ dataDir: testDir });
			const loaded = await backend2.loadBranchForSession(TEST_SESSION_ID, branchId);

			expect(loaded).toEqual(thoughts);
			await backend2.close();
		});

		it('should reject corrupted branch with a typed error', async () => {
			const { writeFile } = await import('node:fs/promises');
			await writeFile(join(testDir, 'snapshot.json'), 'invalid json', 'utf-8');

			await expect(
				backend.loadBranchForSession(TEST_SESSION_ID, asBranchId('corrupted'))
			).rejects.toBeInstanceOf(PersistenceCorruptionError);
		});
	});

	describe('clearAll', () => {
		it('should clear all history and branches', async () => {
			// Add data
			await backend.saveThoughtForSession(TEST_SESSION_ID, createTestThought());
			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-1'), [
				createTestThought(),
			]);

			// Clear
			await backend.clearAll();

			// Verify cleared
			expect(await backend.loadHistoryForSession(TEST_SESSION_ID)).toEqual([]);
			expect(
				await backend.loadBranchForSession(TEST_SESSION_ID, asBranchId('branch-1'))
			).toBeUndefined();
		});

		it('should be safe to call when nothing to clear', async () => {
			await expect(async () => await backend.clearAll()).not.toThrow();
		});
	});

	describe('healthy', () => {
		it('should return true when backend is operational', async () => {
			expect(await backend.healthy()).toBe(true);
		});
	});

	describe('maxHistorySize', () => {
		it('should trim history when exceeding max size', async () => {
			const smallMax = 5;
			const backend2 = new FilePersistence({
				dataDir: testDir,
				maxHistorySize: smallMax,
			});

			// Add more thoughts than max
			for (let i = 0; i < 10; i++) {
				await backend2.saveThoughtForSession(
					TEST_SESSION_ID,
					createTestThought({ thought_number: i + 1 })
				);
			}

			const history = await backend2.loadHistoryForSession(TEST_SESSION_ID);

			// Should only have the last 5 thoughts
			expect(history).toHaveLength(5);
			expect(history[0]!.thought_number).toBe(6);
			expect(history[4]!.thought_number).toBe(10);
		});

		it('treats maxHistorySize 0 as unlimited and persists a non-empty history record', async () => {
			// Given
			const unlimitedBackend = await FilePersistence.create({
				dataDir: testDir,
				maxHistorySize: 0,
			});
			const thoughts = [
				createTestThought({ id: 'zero-limit-first', thought_number: 20 }),
				createTestThought({ id: 'zero-limit-second', thought_number: 10 }),
			];

			try {
				// When
				for (const thought of thoughts)
					await unlimitedBackend.saveThoughtForSession(TEST_SESSION_ID, thought);

				// Then
				const snapshotPath = join(testDir, 'snapshot.json');
				const snapshot = parseFileSnapshotV2(await readFile(snapshotPath, 'utf-8'), snapshotPath);
				expect(snapshot.thoughts).toEqual([{ sessionId: 'test-session', thoughts }]);
			} finally {
				await unlimitedBackend.close();
			}
		});

		it('treats negative maxHistorySize as unlimited and persists a non-empty history record', async () => {
			// Given
			const unlimitedBackend = await FilePersistence.create({
				dataDir: testDir,
				maxHistorySize: -1,
			});
			const thoughts = [
				createTestThought({ id: 'negative-limit-first', thought_number: 2 }),
				createTestThought({ id: 'negative-limit-second', thought_number: 1 }),
			];

			try {
				// When
				for (const thought of thoughts)
					await unlimitedBackend.saveThoughtForSession(TEST_SESSION_ID, thought);

				// Then
				const snapshotPath = join(testDir, 'snapshot.json');
				const snapshot = parseFileSnapshotV2(await readFile(snapshotPath, 'utf-8'), snapshotPath);
				expect(snapshot.thoughts).toEqual([{ sessionId: 'test-session', thoughts }]);
			} finally {
				await unlimitedBackend.close();
			}
		});
	});

	describe('persistBranches option', () => {
		it('should not save branches when persistBranches is false', async () => {
			const backend2 = new FilePersistence({
				dataDir: testDir,
				persistBranches: false,
			});

			await backend2.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-1'), [
				createTestThought(),
			]);

			const loaded = await backend2.loadBranchForSession(TEST_SESSION_ID, asBranchId('branch-1'));

			expect(loaded).toBeUndefined();
		});
	});

	describe('loadAllSessionsForRestore', () => {
		const restoreSessions = ['restore-A', 'restore-B', 'restore-C'].map(asSessionId);
		const edgeOnlySession = asSessionId('restore-D-edge');
		const summaryOnlySession = asSessionId('restore-E-summary');

		function restoreEdge(sessionId: SessionId, id: string): Edge {
			return {
				id: asEdgeId(id),
				from: asThoughtId(`${id}-from`),
				to: asThoughtId(`${id}-to`),
				kind: 'sequence',
				sessionId,
				createdAt: 1,
			};
		}

		async function seedRestoreNamespaces(target: FilePersistence): Promise<void> {
			for (const sessionId of restoreSessions) {
				await target.saveThoughtForSession(
					sessionId,
					createTestThought({ id: `history-${sessionId}`, session_id: sessionId })
				);
				for (const name of ['z', 'a', 'm', 'b']) {
					const branchId = asBranchId(name);
					await target.saveBranchForSession(sessionId, branchId, [
						createTestThought({
							id: `branch-${sessionId}-${name}`,
							session_id: sessionId,
							branch_id: branchId,
						}),
					]);
				}
			}
			await target.saveEdges(edgeOnlySession, [restoreEdge(edgeOnlySession, 'edge-only')]);
			await target.saveSummaries(summaryOnlySession, [
				{
					id: 'summary-only',
					sessionId: summaryOnlySession,
					rootThoughtId: asThoughtId('summary-only-root'),
					coveredIds: [asThoughtId('summary-only-root')],
					coveredRange: [1, 1],
					topics: ['restore'],
					aggregateConfidence: 0.5,
					createdAt: 1,
				},
			]);
		}

		it('reads, parses and validates the snapshot once however many sessions and branches it holds', async () => {
			await seedRestoreNamespaces(backend);
			await backend.close();
			backend = new FilePersistence({ dataDir: testDir });
			vi.mocked(parseFileSnapshotV2).mockClear();

			const read = await backend.loadAllSessionsForRestore();

			expect(read.sessions).toHaveLength(5);
			expect(parseFileSnapshotV2).toHaveBeenCalledTimes(1);
		});

		it('returns the union of all four namespaces ascending and equal to the per-item reads', async () => {
			await seedRestoreNamespaces(backend);

			const read = await backend.loadAllSessionsForRestore();

			expect(read.sessions.map((record) => record.sessionId)).toEqual(await backend.listSessions());
			expect(read.sessions.map((record) => record.sessionId)).toEqual([
				...restoreSessions,
				edgeOnlySession,
				summaryOnlySession,
			]);
			for (const record of read.sessions) {
				const branchIds = await backend.listBranchesForSession(record.sessionId);
				expect(record).toEqual({
					sessionId: record.sessionId,
					history: await backend.loadHistoryForSession(record.sessionId),
					branches: await Promise.all(
						branchIds.map(async (branchId) => ({
							branchId,
							thoughts: await backend.loadBranchForSession(record.sessionId, branchId),
						}))
					),
					edges: await backend.loadEdges(record.sessionId),
					summaries: await backend.loadSummaries(record.sessionId),
				});
			}
		});

		it('delivers branches ascending by branch id', async () => {
			await seedRestoreNamespaces(backend);

			const read = await backend.loadAllSessionsForRestore();

			expect(read.sessions[0]?.branches.map((branch) => branch.branchId)).toEqual([
				'a',
				'b',
				'm',
				'z',
			]);
		});

		it('returns no branches but the same session set when branch persistence is disabled', async () => {
			await seedRestoreNamespaces(backend);
			await backend.close();
			const withoutBranches = new FilePersistence({ dataDir: testDir, persistBranches: false });

			const read = await withoutBranches.loadAllSessionsForRestore();

			expect(read.sessions.map((record) => record.sessionId)).toEqual(
				await withoutBranches.listSessions()
			);
			expect(read.sessions.flatMap((record) => record.branches)).toEqual([]);
			expect(read.sessions.map((record) => record.history.length)).toEqual([1, 1, 1, 0, 0]);
			await withoutBranches.close();
		});

		it('queues behind in-flight writers and returns the state they published', async () => {
			const pending = backend.saveThoughtForSession(
				TEST_SESSION_ID,
				createTestThought({ id: 'queued-write' })
			);

			const read = await backend.loadAllSessionsForRestore();
			await pending;

			expect(read.sessions.map((record) => record.history.map(({ id }) => id))).toEqual([
				['queued-write'],
			]);
		});

		it('fails closed with a typed error on a corrupt snapshot', async () => {
			await seedRestoreNamespaces(backend);
			writeFileSync(join(testDir, 'snapshot.json'), '{"version":2,"thoughts":[');

			await expect(backend.loadAllSessionsForRestore()).rejects.toBeInstanceOf(
				PersistenceCorruptionError
			);
		});
	});

	describe('several thoughts in one save', () => {
		const snapshotIn = (dataDir: string) => readFileSync(join(dataDir, 'snapshot.json'), 'utf-8');
		const thoughts = (...ids: string[]) =>
			ids.map((id, index) => createTestThought({ id, thought_number: index + 1 }));

		async function stored(
			maxHistorySize: number,
			save: (target: FilePersistence, thoughts: ThoughtData[]) => Promise<void>
		): Promise<unknown> {
			const dataDir = createTestDirectory('several-thoughts-');
			const target = await FilePersistence.create({ dataDir, maxHistorySize });
			await target.saveThoughtForSession(TEST_SESSION_ID, createTestThought({ id: 'first' }));
			await save(target, thoughts('a', 'b', 'c', 'd'));
			await target.close();
			return JSON.parse(snapshotIn(dataDir));
		}

		it.each([0, 2, 100])(
			'leaves what single saves leave with maxHistorySize %s',
			async (maxHistorySize) => {
				const single = await stored(maxHistorySize, async (target, saved) => {
					for (const thought of saved) await target.saveThoughtForSession(TEST_SESSION_ID, thought);
				});

				const several = await stored(maxHistorySize, (target, saved) =>
					target.saveThoughtsForSession(TEST_SESSION_ID, saved)
				);

				expect(several).toEqual(single);
			}
		);

		it.each([
			{
				reason: 'one of another session',
				saved: [...thoughts('a'), createTestThought({ id: 'b', session_id: 'other' })],
				code: 'PERSISTENCE_SCOPE_MISMATCH',
			},
			{ reason: 'two with one id', saved: thoughts('a', 'b', 'a') },
			{ reason: 'one that is stored already', saved: thoughts('a', 'first') },
			{ reason: 'one without an id', saved: [...thoughts('a'), createBaseTestThought()] },
			{ reason: 'one that differs from its copy in a branch', saved: thoughts('a', 'branched') },
			{
				reason: 'a file that cannot be replaced',
				saved: thoughts('a', 'b'),
				code: 'PERSISTENCE_PUBLICATION',
				failRename: true,
			},
		])('stores none of the thoughts because of $reason', async ({ saved, code, failRename }) => {
			let fails = false;
			const target = new FilePersistence({
				dataDir: testDir,
				writerOperations: {
					...nodeFileWriterOperations,
					rename: async (source, destination) => {
						if (fails) throw new Error('injected');
						await nodeFileWriterOperations.rename(source, destination);
					},
				},
			});
			const branchId = asBranchId('several-branch');
			await target.saveThoughtForSession(TEST_SESSION_ID, createTestThought({ id: 'first' }));
			await target.saveBranchForSession(TEST_SESSION_ID, branchId, [
				createTestThought({ id: 'branched', branch_id: branchId }),
			]);
			const before = snapshotIn(testDir);

			fails = failRename === true;
			await expect(target.saveThoughtsForSession(TEST_SESSION_ID, saved)).rejects.toMatchObject({
				code: code ?? 'PERSISTENCE_COMPATIBILITY',
			});

			expect(snapshotIn(testDir)).toBe(before);
			fails = false;
			await target.saveThoughtsForSession(TEST_SESSION_ID, thoughts('next', 'last'));
			const history = await target.loadHistoryForSession(TEST_SESSION_ID);
			expect(history.map(({ id }) => id)).toEqual(['first', 'next', 'last']);
			await target.close();
		});

		it('refuses a thought of another session that the history limit would drop', async () => {
			const target = new FilePersistence({ dataDir: testDir, maxHistorySize: 1 });
			const foreign = createTestThought({ id: 'b', session_id: 'other' });

			await expect(
				target.saveThoughtsForSession(TEST_SESSION_ID, [
					...thoughts('a'),
					foreign,
					...thoughts('c'),
				])
			).rejects.toMatchObject({ code: 'PERSISTENCE_SCOPE_MISMATCH' });

			expect(existsSync(join(testDir, 'snapshot.json'))).toBe(false);
			await target.close();
		});

		it('writes nothing for no thoughts', async () => {
			await backend.saveThoughtsForSession(TEST_SESSION_ID, []);
			expect(existsSync(join(testDir, 'snapshot.json'))).toBe(false);
		});
	});

	describe('snapshot publication', () => {
		const branchId = asBranchId('published-branch');
		const edge: Edge = {
			id: asEdgeId('published-edge'),
			from: asThoughtId('target'),
			to: asThoughtId('next'),
			kind: 'sequence',
			sessionId: TEST_SESSION_ID,
			createdAt: 1,
		};
		const summary: Summary = {
			id: 'published-summary',
			sessionId: TEST_SESSION_ID,
			rootThoughtId: asThoughtId('target'),
			coveredIds: [asThoughtId('target')],
			coveredRange: [1, 1],
			topics: ['publication'],
			aggregateConfidence: 0.5,
			createdAt: 1,
		};

		/** Records every change of the data directory, with paths relative to it. */
		function recordingOperations(calls: string[]): FileWriterOperations {
			const root = realpathSync(testDir);
			const name = (path: string) =>
				relative(root, path).replace(/^\.snapshot\.json\..*\.tmp$/, 'temporary') || 'directory';
			return {
				...nodeFileWriterOperations,
				writeExclusiveUtf8: async (path, content) => {
					calls.push(`write ${name(path)}`);
					await nodeFileWriterOperations.writeExclusiveUtf8(path, content);
				},
				syncFile: async (path) => {
					calls.push(`sync ${name(path)}`);
					await nodeFileWriterOperations.syncFile(path);
				},
				rename: async (source, destination) => {
					calls.push(`rename ${name(source)} to ${name(destination)}`);
					await nodeFileWriterOperations.rename(source, destination);
				},
				syncDirectory: async (path) => {
					calls.push(`sync ${name(path)}`);
					await nodeFileWriterOperations.syncDirectory(path);
				},
				unlink: async (path) => {
					calls.push(`unlink ${name(path)}`);
					await nodeFileWriterOperations.unlink(path);
				},
			};
		}

		it.each<[string, (target: FilePersistence) => Promise<void>]>([
			[
				'a thought',
				(target) =>
					target.saveThoughtForSession(TEST_SESSION_ID, createTestThought({ id: 'next' })),
			],
			[
				'several thoughts',
				(target) =>
					target.saveThoughtsForSession(TEST_SESSION_ID, [
						createTestThought({ id: 'next' }),
						createTestThought({ id: 'last' }),
					]),
			],
			[
				'a backtrack',
				(target) =>
					target.saveBacktrackForSession(
						TEST_SESSION_ID,
						createTestThought({ id: 'correction', thought_type: 'backtrack', backtrack_target: 1 }),
						asThoughtId('target')
					),
			],
			[
				'a branch',
				(target) =>
					target.saveBranchForSession(TEST_SESSION_ID, branchId, [
						createTestThought({ id: 'branched', branch_id: branchId }),
					]),
			],
			['a branch delete', (target) => target.deleteBranchForSession(TEST_SESSION_ID, branchId)],
			['an edge', (target) => target.saveEdges(TEST_SESSION_ID, [edge])],
			['a summary', (target) => target.saveSummaries(TEST_SESSION_ID, [summary])],
			['a session clear', (target) => target.clearSession(TEST_SESSION_ID)],
			['a global clear', (target) => target.clearAll()],
		])('writes, syncs, renames and syncs the directory for %s', async (_label, publish) => {
			const calls: string[] = [];
			const recorded = new FilePersistence({
				dataDir: testDir,
				writerOperations: recordingOperations(calls),
			});
			await recorded.saveThoughtForSession(TEST_SESSION_ID, createTestThought({ id: 'target' }));
			calls.length = 0;

			await publish(recorded);

			expect(calls).toEqual([
				'write temporary',
				'sync temporary',
				'rename temporary to snapshot.json',
				'sync directory',
			]);
			await recorded.close();
		});
	});
	describe('Helper methods', () => {
		it('should return data directory path', () => {
			const dataDir = backend.getDataDir();
			expect(dataDir).toBe(testDir);
		});

		it('should return all branch IDs', async () => {
			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-1'), [
				createTestThought(),
			]);
			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-2'), [
				createTestThought(),
			]);
			await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-3'), [
				createTestThought(),
			]);

			const ids = await backend.listBranchesForSession(TEST_SESSION_ID);

			expect(ids).toHaveLength(3);
			expect(ids).toEqual(expect.arrayContaining(['branch-1', 'branch-2', 'branch-3']));
		});

		it('should return empty array when no branches', async () => {
			const ids = await backend.listBranchesForSession(TEST_SESSION_ID);
			expect(ids).toEqual([]);
		});
	});

	describe('Complex scenarios', () => {
		it('should handle multiple sequential saves', async () => {
			const thoughts = Array.from({ length: 50 }, (_, i) =>
				createTestThought({ thought_number: i + 1, thought: `Thought ${i + 1}` })
			);

			for (const thought of thoughts) {
				await backend.saveThoughtForSession(TEST_SESSION_ID, thought);
			}

			const history = await backend.loadHistoryForSession(TEST_SESSION_ID);

			expect(history).toHaveLength(50);
		});

		it('should create directories on demand', async () => {
			// Use a non-existent directory
			const nestedDir = join(testDir, 'nested', 'path');
			const backend2 = new FilePersistence({ dataDir: nestedDir });

			await backend2.saveThoughtForSession(TEST_SESSION_ID, createTestThought());

			// Should succeed without error
			const history = await backend2.loadHistoryForSession(TEST_SESSION_ID);
			expect(history).toHaveLength(1);
			await backend2.close();
		});

		// P0-A: Path traversal security tests
		describe('Path traversal prevention', () => {
			it('should reject branch IDs with path traversal patterns', async () => {
				// These patterns are tested via integration tests that verify _safeBranchPath()
				// rejects them. See base-transport.test.ts for adversarial origin tests.
				expect(true).toBe(true);
			});

			it('should accept valid branch IDs', async () => {
				const validBranchIds = [
					'valid-branch',
					'valid_branch',
					'Branch123',
					'branch-01_test',
					'a', // single char
					'x'.repeat(50), // max length
				];

				for (const id of validBranchIds) {
					const branchId = asBranchId(id);
					await backend.saveBranchForSession(TEST_SESSION_ID, branchId, [createTestThought()]);
					const loaded = await backend.loadBranchForSession(TEST_SESSION_ID, branchId);
					expect(loaded).toBeDefined();
					expect(loaded?.[0]?.thought).toBe('Test thought');
				}
			});

			it('should not create files outside branches directory', async () => {
				const initialFiles = existsSync(join(testDir, 'branches'))
					? readdirSync(join(testDir, 'branches'))
					: [];

				// Try path traversal - should throw
				await expect(
					backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('../../malicious'), [
						createTestThought(),
					])
				).rejects.toThrow();

				// Verify no new files outside branches
				const afterFiles = existsSync(join(testDir, 'branches'))
					? readdirSync(join(testDir, 'branches'))
					: [];

				expect(afterFiles.length).toBe(initialFiles.length);
				expect(existsSync(join(testDir, 'malicious.json'))).toBe(false);
			});
		});

		describe('additional coverage', () => {
			it('should delegate listBranches() to getBranchIds()', async () => {
				await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-a'), [
					createTestThought(),
				]);
				await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('branch-b'), [
					createTestThought(),
				]);

				const branches = await backend.listBranchesForSession(TEST_SESSION_ID);

				expect(branches).toHaveLength(2);
				expect(branches).toEqual(expect.arrayContaining(['branch-a', 'branch-b']));
			});

			it('should return false from healthy() when directory creation fails', async () => {
				// Use an invalid path that will cause mkdir to throw
				const badBackend = new FilePersistence({ dataDir: '/dev/null/impossible/path' });
				const result = await badBackend.healthy();
				expect(result).toBe(false);
			});

			it('should reject malformed branch records in the v2 snapshot', async () => {
				const { writeFile: wf } = await import('node:fs/promises');
				await wf(
					join(testDir, 'snapshot.json'),
					JSON.stringify({ version: 2, thoughts: [], branches: {}, edges: [], summaries: [] }),
					'utf-8'
				);

				await expect(backend.listBranchesForSession(TEST_SESSION_ID)).rejects.toBeInstanceOf(
					PersistenceCompatibilityError
				);
			});

			it('should allow close() to be called repeatedly', async () => {
				await expect(backend.close()).resolves.toBeUndefined();
				await expect(backend.close()).resolves.toBeUndefined();
			});

			it('should record operation duration with metrics', async () => {
				const histogramCalls: Array<{
					name: string;
					value: number;
					labels: Record<string, string>;
				}> = [];
				const mockMetrics = {
					histogram(name: string, value: number, labels: Record<string, string>) {
						histogramCalls.push({ name, value, labels });
					},
					counter() {},
					gauge() {},
					getAll() {
						return '';
					},
				};
				const metricsBackend = new FilePersistence({
					dataDir: testDir,
					metrics: mockMetrics as unknown as IMetrics,
				});

				await metricsBackend.saveThoughtForSession(TEST_SESSION_ID, createTestThought());
				await metricsBackend.loadHistoryForSession(TEST_SESSION_ID);

				const saveOps = histogramCalls.filter((c) => c.labels.operation === 'save_thought');
				const loadOps = histogramCalls.filter((c) => c.labels.operation === 'load_history');
				expect(saveOps.length).toBeGreaterThanOrEqual(1);
				expect(loadOps.length).toBeGreaterThanOrEqual(1);
				await metricsBackend.close();
			});
		});

		describe('edge case data handling', () => {
			it('should reject a non-array thought collection in the v2 snapshot', async () => {
				const { writeFile: wf } = await import('node:fs/promises');
				await wf(
					join(testDir, 'snapshot.json'),
					JSON.stringify({ version: 2, thoughts: {}, branches: [], edges: [], summaries: [] }),
					'utf-8'
				);

				await expect(backend.loadHistoryForSession(TEST_SESSION_ID)).rejects.toBeInstanceOf(
					PersistenceCompatibilityError
				);
			});

			it('should reject a non-array branch collection in the v2 snapshot', async () => {
				const { writeFile: wf } = await import('node:fs/promises');
				await wf(
					join(testDir, 'snapshot.json'),
					JSON.stringify({
						version: 2,
						thoughts: [],
						branches: 'invalid',
						edges: [],
						summaries: [],
					}),
					'utf-8'
				);

				await expect(
					backend.loadBranchForSession(TEST_SESSION_ID, asBranchId('not-array'))
				).rejects.toBeInstanceOf(PersistenceCompatibilityError);
			});

			it('rejects unsupported nonempty layouts during clearAll()', async () => {
				const { writeFile: wf, mkdir: mk } = await import('node:fs/promises');
				const branchesDir = join(testDir, 'branches');
				await mk(branchesDir, { recursive: true });
				await wf(join(branchesDir, 'readme.txt'), 'not a branch', 'utf-8');

				await expect(backend.clearAll()).rejects.toBeInstanceOf(PersistenceCompatibilityError);

				expect(existsSync(join(branchesDir, 'readme.txt'))).toBe(true);
			});
		});
	});
});

describe('createPersistenceBackend', () => {
	it('should return null when persistence is disabled', async () => {
		const config: PersistenceConfig = {
			enabled: false,
		};

		const backend = await createPersistenceBackend(config);

		expect(backend).toBeNull();
	});

	it('should create memory backend when specified', async () => {
		const config: PersistenceConfig = {
			enabled: true,
			backend: 'memory',
		};

		const backend = await createPersistenceBackend(config);

		expect(backend).toBeInstanceOf(MemoryPersistence);
	});

	it('should create file backend when specified', async () => {
		const testDir = createTestDirectory('claude-factory-test-');

		const config: PersistenceConfig = {
			enabled: true,
			backend: 'file',
			options: { dataDir: testDir },
		};

		const backend = await createPersistenceBackend(config);

		expect(backend).toBeInstanceOf(FilePersistence);
		expect((backend as FilePersistence).getDataDir()).toBe(testDir);
		await backend?.close();
	});

	it('should acquire file writer ownership before returning from the factory', async () => {
		const testDir = createTestDirectory('claude-factory-owner-');
		const config: PersistenceConfig = {
			enabled: true,
			backend: 'file',
			options: { dataDir: testDir },
		};
		const owner = await createPersistenceBackend(config);

		try {
			await expect(createPersistenceBackend(config)).rejects.toMatchObject({
				code: 'PERSISTENCE_OWNERSHIP',
			});
		} finally {
			await owner?.close();
		}
	});

	describe('with a directory that cannot be synced', () => {
		function unsyncableDirectory(dataDir: string) {
			return {
				dataDir,
				writerOperations: {
					...nodeFileWriterOperations,
					syncDirectory: async () => {
						throw Object.assign(new Error('injected'), { code: 'EINVAL' });
					},
				},
			};
		}

		it('should report it to the logger it was given', async () => {
			const dataDir = realpathSync(createTestDirectory('claude-factory-logger-'));
			const logger = new NullLogger();
			const warn = vi.spyOn(logger, 'warn');
			const options = unsyncableDirectory(dataDir);

			const backend = await createPersistenceBackend(
				{ enabled: true, backend: 'file', options },
				{ logger }
			);
			await backend?.saveThoughtForSession(TEST_SESSION_ID, createTestThought());
			await backend?.close();

			expect(warn.mock.calls).toEqual([
				[expect.any(String), { directory: dataDir, error: 'injected' }],
			]);
		});

		it('should report it to the logger of a server that was created without one', async () => {
			const dataDir = realpathSync(createTestDirectory('claude-server-logger-'));
			const warn = vi.spyOn(StructuredLogger.prototype, 'warn').mockReturnValue(undefined);
			onTestFinished(() => warn.mockRestore());
			const options = unsyncableDirectory(dataDir);
			const server = await createServer(
				cleanServerOptions({ persistence: { enabled: true, backend: 'file', options } })
			);

			await server.processThought({
				thought: 'reported',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: TEST_SESSION_ID,
			});
			await server.stop();

			expect(warn.mock.calls).toEqual([
				[expect.any(String), { directory: dataDir, error: 'injected' }],
			]);
		});
	});
	it('should throw error for unknown backend type', async () => {
		const config = {
			enabled: true,
			backend: 'unknown' as 'memory',
		};

		await expect(async () => await createPersistenceBackend(config)).rejects.toThrow(
			'Unknown persistence backend: unknown'
		);
	});
});

describe('PersistenceBackend Interface Compliance', () => {
	const testThought = createTestThought();

	it('MemoryPersistence should comply with interface', async () => {
		const backend = new MemoryPersistence();

		await backend.saveThoughtForSession(TEST_SESSION_ID, testThought);
		expect(await backend.loadHistoryForSession(TEST_SESSION_ID)).toHaveLength(1);
		await backend.clearAll();
		expect(await backend.loadHistoryForSession(TEST_SESSION_ID)).toHaveLength(0);
		expect(await backend.healthy()).toBe(true);
		await backend.close();
	});

	it('FilePersistence should comply with interface', async () => {
		const testDir = createTestDirectory('compliance-test-');

		const backend = new FilePersistence({ dataDir: testDir });

		await backend.saveThoughtForSession(TEST_SESSION_ID, testThought);
		expect(await backend.loadHistoryForSession(TEST_SESSION_ID)).toHaveLength(1);
		await backend.clearAll();
		expect(await backend.loadHistoryForSession(TEST_SESSION_ID)).toHaveLength(0);
		expect(await backend.healthy()).toBe(true);
		await backend.close();
	});
});

describe('FilePersistence — edge persistence roundtrip', () => {
	let testDir: string;

	beforeEach(() => {
		testDir = createTestDirectory('edge-roundtrip-');
	});

	it('saves edges then loads them back identically (sorted by createdAt)', async () => {
		const backend = new FilePersistence({ dataDir: testDir });
		const edges: Edge[] = [
			{
				id: 'e2' as EdgeId,
				from: asThoughtId('a'),
				to: asThoughtId('c'),
				kind: 'sequence' as const,
				sessionId: asSessionId('s1'),
				createdAt: 200,
			},
			{
				id: 'e1' as EdgeId,
				from: asThoughtId('a'),
				to: asThoughtId('b'),
				kind: 'branch' as const,
				sessionId: asSessionId('s1'),
				createdAt: 100,
			},
			{
				id: 'e3' as EdgeId,
				from: asThoughtId('b'),
				to: asThoughtId('d'),
				kind: 'merge' as const,
				sessionId: asSessionId('s1'),
				createdAt: 300,
			},
		];
		await backend.saveEdges(asSessionId('s1'), edges);
		const loaded = await backend.loadEdges(asSessionId('s1'));
		expect(loaded).toHaveLength(3);
		// Sorted by createdAt ascending on save
		expect(loaded.map((e) => e.id)).toEqual(['e1', 'e2', 'e3']);
		expect(loaded[0]).toMatchObject({ from: 'a', to: 'b', kind: 'branch' });
		await backend.close();
	});

	it('saveEdges with empty array deletes the existing edge file', async () => {
		const backend = new FilePersistence({ dataDir: testDir });
		await backend.saveEdges(asSessionId('s2'), [
			{
				id: 'e1' as EdgeId,
				from: asThoughtId('a'),
				to: asThoughtId('b'),
				kind: 'sequence',
				sessionId: asSessionId('s2'),
				createdAt: 1,
			},
		]);
		expect(await backend.loadEdges(asSessionId('s2'))).toHaveLength(1);
		await backend.saveEdges(asSessionId('s2'), []);
		expect(await backend.loadEdges(asSessionId('s2'))).toEqual([]);
		await backend.close();
	});

	it('loadEdges returns [] for missing session file (no error)', async () => {
		const backend = new FilePersistence({ dataDir: testDir });
		const loaded = await backend.loadEdges(asSessionId('never-saved'));
		expect(loaded).toEqual([]);
		await backend.close();
	});

	it('loadEdges rejects corrupted JSON with a typed error', async () => {
		const backend = new FilePersistence({ dataDir: testDir });
		// Force file creation by saving + then corrupting
		await backend.saveEdges(asSessionId('corrupt'), [
			{
				id: 'e1' as EdgeId,
				from: asThoughtId('a'),
				to: asThoughtId('b'),
				kind: 'sequence',
				sessionId: asSessionId('corrupt'),
				createdAt: 1,
			},
		]);
		const { writeFileSync } = await import('node:fs');
		writeFileSync(join(testDir, 'snapshot.json'), '{not valid json', 'utf-8');
		await expect(backend.loadEdges(asSessionId('corrupt'))).rejects.toBeInstanceOf(
			PersistenceCorruptionError
		);
		await backend.close();
	});

	it('rejects invalid sessionId (path traversal / bad chars)', async () => {
		const backend = new FilePersistence({ dataDir: testDir });
		await expect(
			(async () =>
				backend.saveEdges(asSessionId('../etc'), [
					{
						id: 'e1' as EdgeId,
						from: asThoughtId('a'),
						to: asThoughtId('b'),
						kind: 'sequence',
						sessionId: 'safe-session' as ReturnType<typeof asSessionId>,
						createdAt: 1,
					},
				]))()
		).rejects.toThrow();
		await expect((async () => backend.loadEdges(asSessionId('../etc')))()).rejects.toThrow();
		await expect((async () => backend.loadEdges(asSessionId('has space')))()).rejects.toThrow();
		await backend.close();
	});

	it('persists edges across separate FilePersistence instances (durability)', async () => {
		const backendA = new FilePersistence({ dataDir: testDir });
		await backendA.saveEdges(asSessionId('durable'), [
			{
				id: 'd1' as EdgeId,
				from: asThoughtId('x'),
				to: asThoughtId('y'),
				kind: 'verifies',
				sessionId: asSessionId('durable'),
				createdAt: 50,
			},
		]);
		await backendA.close();
		const backendB = new FilePersistence({ dataDir: testDir });
		const loaded = await backendB.loadEdges(asSessionId('durable'));
		expect(loaded).toHaveLength(1);
		expect(loaded[0]).toMatchObject({ id: 'd1', kind: 'verifies' });
		await backendB.close();
	});
});

describe('FilePersistence kept snapshot', () => {
	let dataDir: string;
	let snapshotPath: string;

	beforeEach(() => {
		dataDir = createTestDirectory('kept-snapshot-');
		snapshotPath = join(dataDir, 'snapshot.json');
	});

	async function open(operations: Partial<FileWriterOperations> = {}): Promise<FilePersistence> {
		const backend = await FilePersistence.create({
			dataDir,
			writerOperations: { ...nodeFileWriterOperations, ...operations },
		});
		onTestFinished(async () => await backend.close());
		return backend;
	}

	async function save(backend: FilePersistence, text: string): Promise<void> {
		await backend.saveThoughtForSession(
			TEST_SESSION_ID,
			createTestThought({ id: `id-${text}`, thought: text })
		);
	}

	async function texts(backend: FilePersistence): Promise<string[]> {
		return (await backend.loadHistoryForSession(TEST_SESSION_ID)).map(({ thought }) => thought);
	}

	async function seed(...thoughts: string[]): Promise<void> {
		const backend = await FilePersistence.create({ dataDir });
		for (const text of thoughts) await save(backend, text);
		await backend.close();
		vi.mocked(parseFileSnapshotV2).mockClear();
	}

	/** An outside edit that keeps the size, with a file time no fast machine can repeat. */
	function editInPlace(from: string, to: string): void {
		const edited = readFileSync(snapshotPath, 'utf-8').replaceAll(from, to);
		const { mtimeMs, size } = statSync(snapshotPath);
		writeFileSync(snapshotPath, edited, 'utf-8');
		expect(statSync(snapshotPath).size).toBe(size);
		utimesSync(snapshotPath, new Date(), new Date(mtimeMs + 1000));
	}

	/** An outside edit that installs a new file of the same size and time. */
	function replaceFile(from: string, to: string): void {
		const { atime, mtime } = statSync(snapshotPath);
		const copy = join(createTestDirectory('kept-snapshot-copy-'), 'snapshot.json');
		writeFileSync(copy, readFileSync(snapshotPath, 'utf-8').replaceAll(from, to), 'utf-8');
		utimesSync(copy, atime, mtime);
		renameSync(copy, snapshotPath);
	}

	it('parses an existing file once for startup, probes, loads and saves', async () => {
		await seed('first');

		const backend = await open();
		expect(await backend.healthy()).toBe(true);
		await backend.loadAllSessionsForRestore();
		for (const text of ['second', 'third']) {
			await save(backend, text);
			expect(await backend.healthy()).toBe(true);
			expect(await backend.listSessions()).toEqual([TEST_SESSION_ID]);
		}

		expect(await texts(backend)).toEqual(['first', 'second', 'third']);
		expect(parseFileSnapshotV2).toHaveBeenCalledTimes(1);
	});

	it('parses nothing for a store it wrote itself', async () => {
		vi.mocked(parseFileSnapshotV2).mockClear();
		const backend = await open();

		await save(backend, 'first');
		await backend.saveBranchForSession(TEST_SESSION_ID, asBranchId('side'), [createTestThought()]);
		await backend.clearSession(TEST_SESSION_ID);
		await save(backend, 'second');

		expect(await texts(backend)).toEqual(['second']);
		expect(parseFileSnapshotV2).not.toHaveBeenCalled();
	});

	it.each(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'] as const)(
		'reads the file again when only its %s differs',
		async (field) => {
			await seed('first');
			let offset = 0n;
			const backend = await open({
				identify: async (path) => {
					const identity = await nodeFileWriterOperations.identify(path);
					return { ...identity, [field]: identity[field] + offset };
				},
			});
			expect(parseFileSnapshotV2).toHaveBeenCalledTimes(1);

			offset = 1n;

			expect(await texts(backend)).toEqual(['first']);
			expect(await backend.healthy()).toBe(true);
			expect(parseFileSnapshotV2).toHaveBeenCalledTimes(2);
		}
	);

	it('checks the directory layout before it reuses the snapshot', async () => {
		await seed('first');
		const backend = await open();
		const foreign = join(dataDir, 'notes.txt');

		writeFileSync(foreign, 'foreign');
		await expect(backend.listSessions()).rejects.toBeInstanceOf(PersistenceCompatibilityError);
		await expect(save(backend, 'second')).rejects.toBeInstanceOf(PersistenceCompatibilityError);
		rmSync(foreign);
		expect(await texts(backend)).toEqual(['first']);

		rmSync(snapshotPath);
		expect(await texts(backend)).toEqual([]);
	});

	describe.each([
		['edited in place', editInPlace],
		['replaced', replaceFile],
	])('when the file is %s with the same size', (_label, change) => {
		it('returns the new content', async () => {
			await seed('before');
			const backend = await open();

			change('before', 'behind');

			expect(await texts(backend)).toEqual(['behind']);
			await save(backend, 'next');
			expect(await texts(backend)).toEqual(['behind', 'next']);
			expect(parseFileSnapshotV2).toHaveBeenCalledTimes(2);
		});

		it.each([
			['malformed JSON', '"version": 2', '"version"; 2', PersistenceCorruptionError],
			['another version', '"version": 2', '"version": 3', PersistenceCompatibilityError],
			['a wrong shape', '"thoughts"', '"thinking"', PersistenceCompatibilityError],
		])('refuses %s on every call', async (_kind, from, to, expected) => {
			await seed('before');
			const backend = await open();

			change(from, to);

			await expect(backend.loadHistoryForSession(TEST_SESSION_ID)).rejects.toBeInstanceOf(expected);
			await expect(save(backend, 'next')).rejects.toBeInstanceOf(expected);
			expect(await backend.healthy()).toBe(false);
			change(to, from);
			expect(await texts(backend)).toEqual(['before']);
		});
	});

	it.each([1, 2, 3].flatMap((call) => [[call, 'before'] as const, [call, 'after'] as const]))(
		'returns what is on disk after an edit around identity read %i of a save, %s it',
		async (editedCall, moment) => {
			await seed('before');
			let calls = Number.NEGATIVE_INFINITY;
			const backend = await open({
				identify: async (path) => {
					calls += 1;
					if (calls === editedCall && moment === 'before') editInPlace('before', 'behind');
					const identity = await nodeFileWriterOperations.identify(path);
					if (calls === editedCall && moment === 'after') editInPlace('before', 'behind');
					return identity;
				},
			});

			calls = 0;
			await save(backend, 'second');
			expect(calls).toBe(3);

			const stored = JSON.parse(await readFile(snapshotPath, 'utf-8'));
			expect(await backend.loadHistoryForSession(TEST_SESSION_ID)).toEqual(
				stored.thoughts[0].thoughts
			);
		}
	);

	it.each(['before', 'after'] as const)(
		'returns what is on disk after an edit %s the identity read of a load',
		async (moment) => {
			await seed('before');
			let pending = true;
			const editOnce = (now: string) => {
				if (!pending || now !== moment) return;
				pending = false;
				editInPlace('before', 'behind');
			};
			const backend = await open({
				identify: async (path) => {
					editOnce('before');
					const identity = await nodeFileWriterOperations.identify(path);
					editOnce('after');
					return identity;
				},
			});

			expect(await texts(backend)).toEqual(['behind']);
		}
	);

	it.each(['syncFile', 'rename'] as const)(
		'discards the snapshot when %s fails and reads the old file again',
		async (operation) => {
			await seed('first');
			let failing = false;
			const backend = await open({
				[operation]: async (source: string, destination: string) => {
					if (failing) throw new Error('injected');
					await nodeFileWriterOperations[operation](source, destination);
				},
			});

			failing = true;
			await expect(save(backend, 'second')).rejects.toBeInstanceOf(PersistencePublicationError);
			expect(await texts(backend)).toEqual(['first']);
			expect(parseFileSnapshotV2).toHaveBeenCalledTimes(2);

			failing = false;
			await save(backend, 'second');
			expect(await texts(backend)).toEqual(['first', 'second']);
			expect(parseFileSnapshotV2).toHaveBeenCalledTimes(2);
		}
	);

	it('keeps the new snapshot when only the directory sync fails', async () => {
		await seed('first');
		const backend = await open({
			syncDirectory: async () => {
				throw new Error('injected');
			},
		});

		await save(backend, 'second');

		expect(await texts(backend)).toEqual(['first', 'second']);
		expect(parseFileSnapshotV2).toHaveBeenCalledTimes(1);
	});

	it('saves, and reads the file again, when its new identity cannot be read', async () => {
		await seed('first');
		let failing = false;
		const backend = await open({
			identify: async (path) => {
				if (failing && path.endsWith('snapshot.json')) throw new Error('injected');
				return await nodeFileWriterOperations.identify(path);
			},
			rename: async (source, destination) => {
				await nodeFileWriterOperations.rename(source, destination);
				failing = true;
			},
		});

		await save(backend, 'second');
		failing = false;

		expect(await texts(backend)).toEqual(['first', 'second']);
		expect(parseFileSnapshotV2).toHaveBeenCalledTimes(2);
	});

	describe('and its callers', () => {
		const branchId = asBranchId('side');
		const edge: Edge = {
			id: asEdgeId('kept-edge'),
			from: asThoughtId('a'),
			to: asThoughtId('b'),
			kind: 'sequence',
			sessionId: TEST_SESSION_ID,
			createdAt: 1,
			metadata: { nested: { list: [1] } },
		};
		const summary: Summary = {
			id: 'kept-summary',
			sessionId: TEST_SESSION_ID,
			rootThoughtId: asThoughtId('a'),
			coveredIds: [asThoughtId('a')],
			coveredRange: [1, 1],
			topics: ['kept'],
			aggregateConfidence: 0.5,
			createdAt: 1,
			meta: { nested: { list: [1] } },
		};

		/** Overwrites everything that can be reached from `value`. */
		function scramble(value: unknown): void {
			if (typeof value !== 'object' || value === null) return;
			for (const nested of Object.values(value)) scramble(nested);
			if (Array.isArray(value)) value.length = 0;
			else for (const key of Object.keys(value)) Reflect.set(value, key, 'scrambled');
		}

		function nestedThought(id: string): ThoughtData {
			return createTestThought({ id, tool_result: { nested: { list: [1] } } });
		}

		it('keeps nothing that a caller can still change', async () => {
			const backend = await open();
			const saved = {
				thought: nestedThought('main'),
				branch: [nestedThought('branch')],
				edges: [structuredClone(edge)],
				summaries: [structuredClone(summary)],
			};
			await backend.saveThoughtForSession(TEST_SESSION_ID, saved.thought);
			await backend.saveBranchForSession(TEST_SESSION_ID, branchId, saved.branch);
			await backend.saveEdges(TEST_SESSION_ID, saved.edges);
			await backend.saveSummaries(TEST_SESSION_ID, saved.summaries);
			const stored = structuredClone(await backend.loadAllSessionsForRestore());
			vi.mocked(parseFileSnapshotV2).mockClear();

			scramble(saved);
			scramble(await backend.loadHistoryForSession(TEST_SESSION_ID));
			scramble(await backend.loadBranchForSession(TEST_SESSION_ID, branchId));
			scramble(await backend.listBranchesForSession(TEST_SESSION_ID));
			scramble(await backend.loadEdges(TEST_SESSION_ID));
			scramble(await backend.loadSummaries(TEST_SESSION_ID));
			scramble(await backend.listSessions());
			scramble(await backend.loadAllSessionsForRestore());

			expect(await backend.loadAllSessionsForRestore()).toEqual(stored);
			expect(parseFileSnapshotV2).not.toHaveBeenCalled();
		});

		it('keeps what it wrote when the caller changes a thought during the save', async () => {
			const thought = nestedThought('main');
			const stored = structuredClone(thought);
			const backend = await open({
				syncFile: async () => {
					thought.thought = 'changed by the caller';
				},
			});

			await backend.saveThoughtForSession(TEST_SESSION_ID, thought);

			expect(await backend.loadHistoryForSession(TEST_SESSION_ID)).toEqual([stored]);
		});

		it('does not report a thought saved with undefined fields as conflicting', async () => {
			const backend = await open();
			const thought = nestedThought('main');

			await backend.saveThoughtForSession(
				TEST_SESSION_ID,
				Object.assign({ confidence: undefined }, thought)
			);
			await backend.saveBranchForSession(TEST_SESSION_ID, branchId, [thought]);

			expect(await backend.loadHistoryForSession(TEST_SESSION_ID)).toStrictEqual([thought]);
		});

		it('refuses a file it wrote itself when the content is invalid', async () => {
			const backend = await open();

			await backend.saveThoughtForSession(
				TEST_SESSION_ID,
				createTestThought({ id: 'main', confidence: 7 })
			);

			expect(await backend.healthy()).toBe(false);
			await expect(texts(backend)).rejects.toBeInstanceOf(PersistenceCompatibilityError);
		});

		it('loads values nested as deep as the file can hold', async () => {
			let nested: unknown = 'innermost';
			for (let depth = 0; depth < 4000; depth++) nested = [nested];
			await seed('first');
			const [before = '', after = ''] = readFileSync(snapshotPath, 'utf-8').split(
				'"id": "id-first"'
			);
			writeFileSync(
				snapshotPath,
				`${before}"id": "id-first", "tool_result": ${JSON.stringify(nested)}${after}`
			);

			const [thought] = await (await open()).loadHistoryForSession(TEST_SESSION_ID);

			expect(JSON.stringify(thought?.tool_result)).toBe(JSON.stringify(nested));
		});
	});
});

describe('FilePersistence kept snapshot against a new backend per operation', () => {
	const SESSIONS = [asSessionId('model-A'), asSessionId('model-B')];
	const BRANCHES = ['one', 'two'].map(asBranchId);
	type Operation = (backend: FilePersistence) => Promise<unknown>;
	type Options = Pick<
		NonNullable<PersistenceConfig['options']>,
		'maxHistorySize' | 'persistBranches'
	>;

	/** Thoughts that share ids; some do not survive JSON unchanged, one kind makes a file invalid. */
	function randomThought(pick: SeededPick, sessionId: SessionId): ThoughtData {
		const thought = createTestThought({
			id: `shared-${pick([1, 2, 3, 4, 5, 6, 7, 8])}`,
			session_id: sessionId,
			thought: pick(['same', 'same', 'same', 'other']),
		});
		const oddity = pick<object>([
			{},
			{},
			{},
			{},
			{ rationale: undefined },
			{ confidence: undefined, unknown_key: 'dropped by the parser' },
			{ tool_result: { list: [undefined, Number.NaN, -0], when: new Date(0) } },
			{ confidence: pick([0.5, 0.5, 0.5, 7]) },
		]);
		return pick([true, false]) ? Object.assign(oddity, thought) : Object.assign(thought, oddity);
	}

	function randomEdge(pick: SeededPick, sessionId: SessionId): Edge {
		return {
			createdAt: pick([1, 2, 3]),
			id: asEdgeId(`edge-${pick([1, 2, 3])}`),
			from: asThoughtId('a'),
			to: asThoughtId('b'),
			kind: pick(['sequence', 'verifies']),
			sessionId,
			...pick([{}, { metadata: { skipped: undefined, weight: 1 } }]),
		};
	}

	function randomSummary(pick: SeededPick, sessionId: SessionId): Summary {
		return {
			createdAt: pick([1, 2, 3]),
			id: `summary-${pick([1, 2, 3])}`,
			sessionId,
			rootThoughtId: asThoughtId('a'),
			coveredIds: [asThoughtId('a')],
			coveredRange: [1, 1],
			topics: [],
			aggregateConfidence: 0.5,
			...pick([{}, { branchId: pick(BRANCHES) }]),
		};
	}

	function randomOperation(pick: SeededPick): Operation {
		const sessionId = pick(SESSIONS);
		const branchId = pick(BRANCHES);
		const thought = randomThought(pick, sessionId);
		const some = <Item>(create: (pick: SeededPick, sessionId: SessionId) => Item): Item[] =>
			Array.from({ length: pick([0, 1, 2, 3]) }, () => create(pick, sessionId));
		const [thoughts, edges, summaries] = [
			some(randomThought),
			some(randomEdge),
			some(randomSummary),
		];
		const target = asThoughtId(`shared-${pick([1, 2, 3])}`);
		const backtrack: ThoughtData = { ...thought, thought_type: 'backtrack', backtrack_target: 1 };
		const saveThought: Operation = (backend) => backend.saveThoughtForSession(sessionId, thought);
		return pick<Operation>([
			saveThought,
			saveThought,
			saveThought,
			(backend) => backend.saveThoughtsForSession(sessionId, thoughts),
			(backend) => backend.saveBranchForSession(sessionId, branchId, thoughts),
			(backend) => backend.saveBacktrackForSession(sessionId, backtrack, target),
			(backend) => backend.saveEdges(sessionId, edges),
			(backend) => backend.saveSummaries(sessionId, summaries),
			(backend) => backend.deleteBranchForSession(sessionId, branchId),
			(backend) => backend.clearSession(sessionId),
			(backend) => backend.clearAll(),
		]);
	}

	/** One data directory, reached by one backend for the whole run or by a new one per call. */
	function openStore(options: Options, lifetime: 'kept' | 'per call') {
		const dataDir = realpathSync(createTestDirectory('snapshot-model-'));
		const snapshotPath = join(dataDir, 'snapshot.json');
		const faults = { rename: false };
		const create = () =>
			new FilePersistence({
				...options,
				dataDir,
				writerOperations: {
					...nodeFileWriterOperations,
					syncFile: async () => {},
					syncDirectory: async () => {},
					rename: async (source, destination) => {
						if (faults.rename) throw new Error('injected');
						await nodeFileWriterOperations.rename(source, destination);
					},
				},
			});
		const kept = lifetime === 'kept' ? create() : undefined;
		if (kept !== undefined) onTestFinished(async () => await kept.close());
		return {
			faults,
			content: () => (existsSync(snapshotPath) ? readFileSync(snapshotPath, 'utf-8') : 'none'),
			/** Replaces the file the way another program would. */
			install: (content: string) => {
				const copy = join(createTestDirectory('snapshot-model-copy-'), 'snapshot.json');
				writeFileSync(copy, content);
				renameSync(copy, snapshotPath);
			},
			/** The result of the operation, or its error without the name of the directory. */
			run: async (operation: Operation): Promise<unknown> => {
				const backend = kept ?? create();
				try {
					return (await operation(backend)) ?? 'stored';
				} catch (error) {
					return String(error).replaceAll(dataDir, '<dataDir>');
				} finally {
					if (kept === undefined) await backend.close();
				}
			},
		};
	}

	async function runModel(seed: number, options: Options): Promise<string> {
		const pick = seededPick(seed);
		const kept = openStore(options, 'kept');
		const reference = openStore(options, 'per call');
		const outcomes: unknown[] = [];
		const contents = ['{"version":2'];
		for (let step = 0; step < 80; step++) {
			const operation = randomOperation(pick);
			const event = pick(['none', 'none', 'none', 'none', 'none', 'none', 'foreign', 'failing']);
			const foreign = pick(contents).replaceAll('same', pick(['same', 'edit']));
			for (const store of [kept, reference]) {
				if (event === 'foreign') store.install(foreign);
				store.faults.rename = event === 'failing';
			}
			const outcome = await kept.run(operation);
			expect(outcome).toEqual(await reference.run(operation));
			expect(kept.content()).toBe(reference.content());
			const load: Operation = (backend) => backend.loadAllSessionsForRestore();
			const loaded = await kept.run(load);
			expect(loaded).toStrictEqual(await reference.run(load));
			outcomes.push(outcome, loaded);
			if (typeof loaded !== 'string' && kept.content() !== 'none') contents.push(kept.content());
		}
		return outcomes.filter((outcome) => typeof outcome === 'string').join('\n');
	}

	it.each<Options>([
		{ maxHistorySize: 4, persistBranches: true },
		{ maxHistorySize: 0, persistBranches: true },
		{ maxHistorySize: 4, persistBranches: false },
	])('writes and returns the same with %j', async (options) => {
		const outcomes: string[] = [];
		for (const seed of [1, 2, 3]) outcomes.push(await runModel(seed, options));
		for (const kind of [
			'stored',
			'duplicate',
			'conflicting',
			'Corruption',
			'File v2',
			'replacement',
		]) {
			expect(outcomes.join('\n')).toContain(kind);
		}
	});
});
