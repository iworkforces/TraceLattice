import { on } from 'node:events';
import { writeFileSync } from 'node:fs';
import type * as FileSystem from 'node:fs/promises';
import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { watch, type FSWatcher } from 'chokidar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type ToolAwareSequentialThinkingServer } from '../../lib.js';
import { StructuredLogger, type Logger, type LogLevel } from '../../logger/StructuredLogger.js';
import { SkillRegistry } from '../../registry/SkillRegistry.js';
import { ToolRegistry } from '../../registry/ToolRegistry.js';
import { ServerConfig } from '../../ServerConfig.js';
import { SkillWatcher } from '../../watchers/SkillWatcher.js';
import { ToolWatcher } from '../../watchers/ToolWatcher.js';

vi.mock('node:fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof FileSystem>();
	return { ...actual, readdir: vi.fn(actual.readdir), readFile: vi.fn(actual.readFile) };
});

const EVENT_DEADLINE_MS = 5_000;
const PROBE_PREFIX = 'delivery-probe-';

type RefreshableRegistry = {
	refreshAsync(): Promise<number>;
};

type RefreshWaiter = {
	readonly isIntended: () => boolean;
	readonly resolve: (count: number) => void;
	readonly reject: (error: unknown) => void;
};

function skillDocument(name: string, description: string): string {
	return ['---', `name: ${name}`, `description: ${description}`, '---', '# Body'].join('\n');
}

function toolDocument(name: string, description: string): string {
	return [
		'---',
		`name: ${name}`,
		`description: ${description}`,
		'inputSchema:',
		'  type: object',
		'---',
		'# Body',
	].join('\n');
}

function createLogger(): Logger {
	return {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		setLevel: vi.fn(),
		getLevel: vi.fn((): LogLevel => 'info'),
	};
}

async function withDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
	let timeout: NodeJS.Timeout | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timeout = setTimeout(
			() => reject(new Error(`Timed out waiting for ${label}`)),
			EVENT_DEADLINE_MS
		);
	});
	try {
		return await Promise.race([promise, deadline]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

function observeRefreshes(
	registry: RefreshableRegistry
): (isIntended: () => boolean) => Promise<number> {
	const originalRefresh = registry.refreshAsync.bind(registry);
	const waiters = new Set<RefreshWaiter>();
	vi.spyOn(registry, 'refreshAsync').mockImplementation(async () => {
		try {
			const count = await originalRefresh();
			for (const waiter of waiters) {
				if (!waiter.isIntended()) continue;
				waiters.delete(waiter);
				waiter.resolve(count);
			}
			return count;
		} catch (error) {
			for (const waiter of waiters) waiter.reject(error);
			waiters.clear();
			throw error;
		}
	});
	return (isIntended) =>
		new Promise<number>((resolve, reject) => {
			waiters.add({ isIntended, resolve, reject });
		});
}

async function withObserver<T>(
	observer: FSWatcher,
	action: (observer: FSWatcher) => Promise<T>
): Promise<T> {
	try {
		return await action(observer);
	} finally {
		await observer.close();
	}
}

function observerReady(observer: FSWatcher): Promise<void> {
	return withDeadline(
		new Promise<void>((resolve) => observer.once('ready', resolve)),
		'observer ready'
	);
}

async function waitForAdd(
	watcher: FSWatcher,
	isExpected: (path: string) => boolean
): Promise<void> {
	for await (const [path] of on(watcher, 'add')) {
		if (isExpected(path)) return;
	}
}

// On macOS chokidar reports `ready` before the native backend delivers events, and a write made in
// that gap is never reported. Probes are written until the observer sees one: a delivered event
// proves delivery is live for every watcher that was opened before the observer.
async function proveDelivery(observer: FSWatcher, directory: string): Promise<void> {
	const delivered = waitForAdd(observer, (path) => basename(path).startsWith(PROBE_PREFIX));
	let probing = true;
	const writer = (async () => {
		for (let probe = 0; probing; probe++) {
			await writeFile(join(directory, `${PROBE_PREFIX}${probe}`), 'probe', 'utf8');
		}
	})();
	try {
		await withDeadline(delivered, 'native event delivery');
	} finally {
		probing = false;
		await writer;
	}
}

async function awaitNativeDelivery(directory: string): Promise<void> {
	await mkdir(directory, { recursive: true });
	await withObserver(watch(directory, { ignoreInitial: true }), async (observer) => {
		await observerReady(observer);
		await proveDelivery(observer, directory);
	});
}

describe('Discovery refresh integration', () => {
	let rootDir: string;
	const activeWatchers: Array<{ stop(): Promise<void> }> = [];
	const activeServers: ToolAwareSequentialThinkingServer[] = [];
	const awaitDelivery = (): Promise<void> => awaitNativeDelivery(join(rootDir, 'delivery-probe'));

	beforeEach(async () => {
		rootDir = await mkdtemp(join(tmpdir(), 'tracelattice-discovery-refresh-'));
	});

	afterEach(async () => {
		await Promise.all(activeServers.splice(0).map((server) => server.dispose()));
		await Promise.all(activeWatchers.splice(0).map((watcher) => watcher.stop()));
		await rm(rootDir, { recursive: true, force: true });
	});

	it('reconciles real skill add, change, and unlink events', async () => {
		// Given
		const skillDir = join(rootDir, 'skills');
		const alphaPath = join(skillDir, 'alpha.md');
		const betaPath = join(skillDir, 'beta.md');
		await mkdir(skillDir, { recursive: true });
		await writeFile(alphaPath, skillDocument('alpha', 'first'), 'utf8');
		const registry = new SkillRegistry({ skillDirs: [skillDir] });
		await registry.discoverAsync();
		const watcher = new SkillWatcher(registry, undefined, [skillDir]);
		activeWatchers.push(watcher);
		await withDeadline(watcher.ready(), 'skill watcher readiness');
		await registry.refreshAsync();
		await awaitDelivery();
		const nextRefresh = observeRefreshes(registry);

		// When/Then: add
		let refreshed = nextRefresh(() => registry.has('beta'));
		await writeFile(betaPath, skillDocument('beta', 'second'), 'utf8');
		await withDeadline(refreshed, 'skill add refresh');
		expect(registry.getNames().sort()).toEqual(['alpha', 'beta']);

		// When/Then: change
		refreshed = nextRefresh(() => registry.get('alpha')?.description === 'updated');
		await writeFile(alphaPath, skillDocument('alpha', 'updated'), 'utf8');
		await withDeadline(refreshed, 'skill change refresh');
		expect(registry.get('alpha')?.description).toBe('updated');

		// When/Then: unlink
		refreshed = nextRefresh(() => !registry.has('beta'));
		await unlink(betaPath);
		await withDeadline(refreshed, 'skill unlink refresh');
		expect(registry.getNames()).toEqual(['alpha']);
	});

	it('retains the last-known-good skill when replacement metadata is malformed', async () => {
		// Given
		const skillDir = join(rootDir, 'skills');
		const skillPath = join(skillDir, 'alpha.md');
		await mkdir(skillDir, { recursive: true });
		await writeFile(skillPath, skillDocument('alpha', 'stable'), 'utf8');
		const logger = createLogger();
		const registry = new SkillRegistry({ skillDirs: [skillDir], logger });
		await registry.discoverAsync();
		const watcher = new SkillWatcher(registry, logger, [skillDir]);
		activeWatchers.push(watcher);
		await withDeadline(watcher.ready(), 'malformed skill watcher readiness');
		await registry.refreshAsync();
		await awaitDelivery();
		const refreshed = observeRefreshes(registry)(() =>
			vi
				.mocked(logger.warn)
				.mock.calls.some(
					([message, meta]) =>
						message === 'Invalid skill discovery file' && meta?.retainedLastKnownGood === true
				)
		);

		// When
		await writeFile(skillPath, '---\n: invalid: [yaml\n---\n# Body', 'utf8');
		await withDeadline(refreshed, 'malformed skill refresh');

		// Then
		expect(registry.get('alpha')?.description).toBe('stable');
		expect(logger.warn).toHaveBeenCalledWith(
			'Invalid skill discovery file',
			expect.objectContaining({ retainedLastKnownGood: true })
		);
	});

	it('keeps a skill while its file is truncated and shows the completed version', async () => {
		// Given
		const skillDir = join(rootDir, 'skills');
		const skillPath = join(skillDir, 'alpha.md');
		await mkdir(skillDir, { recursive: true });
		await writeFile(skillPath, skillDocument('alpha', 'stable'), 'utf8');
		const logger = createLogger();
		const registry = new SkillRegistry({ skillDirs: [skillDir], logger });
		await registry.discoverAsync();
		const watcher = new SkillWatcher(registry, logger, [skillDir]);
		activeWatchers.push(watcher);
		await withDeadline(watcher.ready(), 'truncated skill watcher readiness');
		await registry.refreshAsync();
		await awaitDelivery();
		const nextRefresh = observeRefreshes(registry);

		// When: an editor has written only the start of the new version
		const truncated = nextRefresh(() => vi.mocked(logger.warn).mock.calls.length > 0);
		await writeFile(skillPath, skillDocument('alpha', 'completed').slice(0, 12), 'utf8');
		await withDeadline(truncated, 'truncated skill refresh');

		// Then
		expect(registry.get('alpha')?.description).toBe('stable');

		// When: it writes the rest
		const completed = nextRefresh(() => registry.get('alpha')?.description === 'completed');
		await writeFile(skillPath, skillDocument('alpha', 'completed'), 'utf8');
		await withDeadline(completed, 'completed skill refresh');

		// Then
		expect(registry.getNames()).toEqual(['alpha']);
	});

	it('reconciles real tool add, change, and unlink events without duplicates', async () => {
		// Given
		const toolDir = join(rootDir, 'tools');
		const toolPath = join(toolDir, 'search.tool.md');
		await mkdir(toolDir, { recursive: true });
		const registry = new ToolRegistry({ toolDirs: [toolDir] });
		await registry.discoverAsync();
		const watcher = new ToolWatcher(registry, undefined, [toolDir]);
		activeWatchers.push(watcher);
		await withDeadline(watcher.ready(), 'tool watcher readiness');
		await awaitDelivery();
		const nextRefresh = observeRefreshes(registry);

		// When/Then: add
		let refreshed = nextRefresh(() => registry.has('search'));
		await writeFile(toolPath, toolDocument('search', 'first'), 'utf8');
		await withDeadline(refreshed, 'tool add refresh');
		expect(registry.getNames()).toEqual(['search']);

		// When/Then: change
		refreshed = nextRefresh(() => registry.get('search')?.description === 'updated');
		await writeFile(toolPath, toolDocument('search', 'updated'), 'utf8');
		await withDeadline(refreshed, 'tool change refresh');
		expect(registry.get('search')?.description).toBe('updated');
		expect(registry.size()).toBe(1);

		// When/Then: unlink
		refreshed = nextRefresh(() => !registry.has('search'));
		await unlink(toolPath);
		await withDeadline(refreshed, 'tool unlink refresh');
		expect(registry.getNames()).toEqual([]);
	});

	it('waits past an earlier refresh for the intended tool state', async () => {
		// Given
		const toolDir = join(rootDir, 'targeted-tools');
		const toolPath = join(toolDir, 'target.tool.md');
		await mkdir(toolDir, { recursive: true });
		const registry = new ToolRegistry({ toolDirs: [toolDir] });
		await registry.discoverAsync();
		let waiterResolved = false;
		const refreshed = observeRefreshes(registry)(() => registry.has('target')).then(() => {
			waiterResolved = true;
		});

		// When
		await registry.refreshAsync();

		// Then
		expect(waiterResolved).toBe(false);
		await writeFile(toolPath, toolDocument('target', 'intended'), 'utf8');
		await registry.refreshAsync();
		await refreshed;
		expect(registry.getNames()).toEqual(['target']);
	});

	it('closes an independent observer when its operation fails', async () => {
		// Given
		const observedDir = join(rootDir, 'failing-observer');
		await mkdir(observedDir);
		const observer = watch(observedDir, { ignoreInitial: true });
		await observerReady(observer);
		const closeObserver = vi.spyOn(observer, 'close');
		const failure = new Error('forced observer operation failure');

		// When/Then
		await expect(withObserver(observer, () => Promise.reject(failure))).rejects.toBe(failure);
		expect(closeObserver).toHaveBeenCalledOnce();
	});

	it('joins an accepted refresh on stop and ignores later filesystem events', async () => {
		// Given
		const skillDir = join(rootDir, 'skills');
		await mkdir(skillDir, { recursive: true });
		const registry = new SkillRegistry({ skillDirs: [skillDir] });
		await registry.discoverAsync();
		let releaseRefresh: (() => void) | undefined;
		let markStarted: (() => void) | undefined;
		const refreshGate = new Promise<void>((resolve) => {
			releaseRefresh = resolve;
		});
		const refreshStarted = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const originalRefresh = registry.refreshAsync.bind(registry);
		let intendedRefreshStarted = false;
		const refreshSpy = vi.spyOn(registry, 'refreshAsync').mockImplementation(async () => {
			const count = await originalRefresh();
			if (registry.has('before-stop') && !intendedRefreshStarted) {
				intendedRefreshStarted = true;
				markStarted?.();
				await refreshGate;
			}
			return count;
		});
		const watcher = new SkillWatcher(registry, undefined, [skillDir]);
		activeWatchers.push(watcher);
		await withDeadline(watcher.ready(), 'stoppable watcher readiness');
		await awaitDelivery();

		// When
		await writeFile(join(skillDir, 'before-stop.md'), skillDocument('before-stop', 'one'), 'utf8');
		await withDeadline(refreshStarted, 'pending refresh start');
		let stopCompleted = false;
		const stopping = watcher.stop().then(() => {
			stopCompleted = true;
		});
		await Promise.resolve();

		// Then
		expect(stopCompleted).toBe(false);
		releaseRefresh?.();
		await withDeadline(stopping, 'watcher stop');
		expect(registry.has('before-stop')).toBe(true);

		await withObserver(watch(skillDir, { ignoreInitial: true }), async (observer) => {
			await observerReady(observer);
			await proveDelivery(observer, skillDir);
			const observedAdd = waitForAdd(observer, (path) => basename(path) === 'after-stop.md');
			await writeFile(join(skillDir, 'after-stop.md'), skillDocument('after-stop', 'two'), 'utf8');
			await withDeadline(observedAdd, 'post-stop filesystem event');
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(refreshSpy).toHaveBeenCalledTimes(1);
		});
	});

	describe.each([
		{
			kind: 'skill',
			extension: '.md',
			document: skillDocument,
			open: (directory: string) => {
				const registry = new SkillRegistry({ skillDirs: [directory] });
				return { registry, watcher: new SkillWatcher(registry, undefined, [directory]) };
			},
		},
		{
			kind: 'tool',
			extension: '.tool.md',
			document: toolDocument,
			open: (directory: string) => {
				const registry = new ToolRegistry({ toolDirs: [directory] });
				return { registry, watcher: new ToolWatcher(registry, undefined, [directory]) };
			},
		},
	])('scope of the $kind watcher', ({ extension, document, open }) => {
		/** Rewrites a file until a refresh has read it: a new directory has the same delivery gap. */
		async function writeUntilRead(
			registry: SkillRegistry | ToolRegistry,
			nextRefresh: (isIntended: () => boolean) => Promise<number>,
			directory: string,
			name: string
		): Promise<void> {
			let writing = true;
			const refreshed = nextRefresh(() => registry.has(name));
			const writer = (async () => {
				while (writing) await writeFile(join(directory, name + extension), document(name, 'x'));
			})();
			try {
				await withDeadline(refreshed, `refresh for ${name}`);
			} finally {
				writing = false;
				await writer;
			}
		}

		it('rescans for direct files only', async () => {
			// Given
			const directory = join(rootDir, 'scoped');
			const nested = join(directory, 'nested');
			const nestedPath = join(nested, `old${extension}`);
			await mkdir(nested, { recursive: true });
			await writeFile(nestedPath, document('old', 'first'));
			const { registry, watcher } = open(directory);
			activeWatchers.push(watcher);
			await withDeadline(watcher.ready(), 'scoped watcher readiness');
			await awaitDelivery();
			const refresh = vi.spyOn(registry, 'refreshAsync');

			// When: an observer opened later than the watcher sees every one of these files
			await withObserver(watch(directory, { ignoreInitial: true }), async (observer) => {
				await observerReady(observer);
				await proveDelivery(observer, nested);
				const observed = waitForAdd(observer, (path) => basename(path) === 'last.txt');
				await writeFile(nestedPath, document('old', 'second'));
				await writeFile(join(nested, `new${extension}`), document('new', 'first'));
				await mkdir(join(directory, 'later'));
				await writeFile(join(directory, 'later', `late${extension}`), document('late', 'first'));
				await writeFile(join(directory, 'last.txt'), 'not a type that discovery reads');
				await withDeadline(observed, 'the last unread file');
			});

			// Then
			expect(refresh).not.toHaveBeenCalled();
			refresh.mockRestore();
			const refreshed = observeRefreshes(registry)(() => registry.has('direct'));
			await writeFile(join(directory, `direct${extension}`), document('direct', 'first'));
			await withDeadline(refreshed, 'direct file refresh');
			expect(registry.getNames()).toEqual(['direct']);
		});

		it('discovers files in a directory that was missing at the start', async () => {
			// Given
			const directory = join(rootDir, 'missing', 'parents', 'scoped');
			const { registry, watcher } = open(directory);
			activeWatchers.push(watcher);
			await withDeadline(watcher.ready(), 'missing directory watcher readiness');
			await awaitDelivery();
			const nextRefresh = observeRefreshes(registry);

			// When
			await mkdir(directory, { recursive: true });
			await writeUntilRead(registry, nextRefresh, directory, 'created');

			// Then
			expect(registry.getNames()).toEqual(['created']);
		});

		it('discovers files in a directory that was deleted and recreated', async () => {
			// Given
			const directory = join(rootDir, 'scoped');
			await mkdir(directory);
			await writeFile(join(directory, `known${extension}`), document('known', 'first'));
			const { registry, watcher } = open(directory);
			await registry.discoverAsync();
			activeWatchers.push(watcher);
			await withDeadline(watcher.ready(), 'recreated directory watcher readiness');
			await awaitDelivery();
			const nextRefresh = observeRefreshes(registry);

			// When
			await rm(directory, { recursive: true });
			await mkdir(directory);
			await writeUntilRead(registry, nextRefresh, directory, 'recreated');

			// Then
			expect(registry.getNames()).toEqual(['recreated']);
		});
	});

	it('refreshes both configured registries through a real server watcher lifecycle', async () => {
		const skillDir = join(rootDir, 'factory-skills');
		const toolDir = join(rootDir, 'factory-tools');
		await Promise.all([mkdir(skillDir), mkdir(toolDir)]);
		const skillReady = vi.spyOn(SkillWatcher.prototype, 'ready');
		const toolReady = vi.spyOn(ToolWatcher.prototype, 'ready');
		const skillRefreshDuringStartup = vi.spyOn(SkillRegistry.prototype, 'refreshAsync');
		const toolRefreshDuringStartup = vi.spyOn(ToolRegistry.prototype, 'refreshAsync');
		const server = await createServer({
			config: new ServerConfig({
				skillDirs: [skillDir],
				toolDirs: [toolDir],
				features: { toolInterleave: false },
			}),
			enableWatcher: true,
			autoDiscover: true,
			loadFromPersistence: false,
		});
		activeServers.push(server);

		expect(skillReady).toHaveBeenCalledOnce();
		expect(toolReady).toHaveBeenCalledOnce();
		expect(skillRefreshDuringStartup).not.toHaveBeenCalled();
		expect(toolRefreshDuringStartup).not.toHaveBeenCalled();
		skillRefreshDuringStartup.mockRestore();
		toolRefreshDuringStartup.mockRestore();
		await awaitDelivery();

		const nextSkillRefresh = observeRefreshes(server.skills);
		const nextToolRefresh = observeRefreshes(server.tools);
		const skillPath = join(skillDir, 'factory.md');
		const toolPath = join(toolDir, 'factory.tool.md');

		let skillRefreshed = nextSkillRefresh(
			() => server.skills.get('factory-skill')?.description === 'first'
		);
		await writeFile(skillPath, skillDocument('factory-skill', 'first'), 'utf8');
		await withDeadline(skillRefreshed, 'factory skill add refresh');
		let toolRefreshed = nextToolRefresh(
			() => server.tools.get('factory-tool')?.description === 'first'
		);
		await writeFile(toolPath, toolDocument('factory-tool', 'first'), 'utf8');
		await withDeadline(toolRefreshed, 'factory tool add refresh');
		expect(server.skills.get('factory-skill')?.description).toBe('first');
		expect(server.tools.get('factory-tool')?.description).toBe('first');

		skillRefreshed = nextSkillRefresh(
			() => server.skills.get('factory-skill')?.description === 'updated'
		);
		await writeFile(skillPath, skillDocument('factory-skill', 'updated'), 'utf8');
		await withDeadline(skillRefreshed, 'factory skill change refresh');
		toolRefreshed = nextToolRefresh(
			() => server.tools.get('factory-tool')?.description === 'updated'
		);
		await writeFile(toolPath, toolDocument('factory-tool', 'updated'), 'utf8');
		await withDeadline(toolRefreshed, 'factory tool change refresh');
		expect(server.skills.get('factory-skill')?.description).toBe('updated');
		expect(server.tools.get('factory-tool')?.description).toBe('updated');

		skillRefreshed = nextSkillRefresh(() => !server.skills.has('factory-skill'));
		await unlink(skillPath);
		await withDeadline(skillRefreshed, 'factory skill unlink refresh');
		toolRefreshed = nextToolRefresh(() => !server.tools.has('factory-tool'));
		await unlink(toolPath);
		await withDeadline(toolRefreshed, 'factory tool unlink refresh');
		expect(server.skills.has('factory-skill')).toBe(false);
		expect(server.tools.has('factory-tool')).toBe(false);
	});

	it('retains both last-known-good items after malformed configured watcher changes', async () => {
		const skillDir = join(rootDir, 'stable-skills');
		const toolDir = join(rootDir, 'stable-tools');
		await Promise.all([mkdir(skillDir), mkdir(toolDir)]);
		const skillPath = join(skillDir, 'stable.md');
		const toolPath = join(toolDir, 'stable.tool.md');
		await Promise.all([
			writeFile(skillPath, skillDocument('stable-skill', 'stable'), 'utf8'),
			writeFile(toolPath, toolDocument('stable-tool', 'stable'), 'utf8'),
		]);
		const server = await createServer({
			config: new ServerConfig({
				skillDirs: [skillDir],
				toolDirs: [toolDir],
				features: { toolInterleave: false },
			}),
			enableWatcher: true,
			autoDiscover: true,
			loadFromPersistence: false,
		});
		activeServers.push(server);
		await awaitDelivery();
		const warning = vi.spyOn(StructuredLogger.prototype, 'warn');
		const skillRefreshed = observeRefreshes(server.skills)(() =>
			warning.mock.calls.some(([message]) => message === 'Invalid skill discovery file')
		);
		const toolRefreshed = observeRefreshes(server.tools)(() =>
			warning.mock.calls.some(([message]) => message === 'Invalid tool discovery file')
		);

		try {
			await writeFile(skillPath, '---\n: invalid: [yaml\n---\n# Body', 'utf8');
			await withDeadline(skillRefreshed, 'malformed configured skill change');
			await writeFile(toolPath, '---\n: invalid: [yaml\n---\n# Body', 'utf8');
			await withDeadline(toolRefreshed, 'malformed configured tool change');
		} finally {
			warning.mockRestore();
		}

		expect(server.skills.get('stable-skill')?.description).toBe('stable');
		expect(server.tools.get('stable-tool')?.description).toBe('stable');
	});

	it('refreshes real files with lazy startup and watchers disabled', async () => {
		// Given
		const skillDir = join(rootDir, 'lazy-skills');
		const toolDir = join(rootDir, 'lazy-tools');
		await Promise.all([mkdir(skillDir), mkdir(toolDir)]);
		await Promise.all([
			writeFile(
				join(skillDir, 'filesystem.md'),
				skillDocument('filesystem-skill', 'fresh'),
				'utf8'
			),
			writeFile(
				join(toolDir, 'filesystem.tool.md'),
				toolDocument('filesystem-tool', 'fresh'),
				'utf8'
			),
		]);
		const server = await createServer({
			config: new ServerConfig({
				skillDirs: [skillDir],
				toolDirs: [toolDir],
				features: { toolInterleave: false },
			}),
			enableWatcher: false,
			autoDiscover: true,
			lazyDiscovery: true,
			loadFromPersistence: false,
		});
		activeServers.push(server);
		expect(server.skills.has('filesystem-skill')).toBe(false);
		expect(server.tools.has('filesystem-tool')).toBe(false);

		// When
		const result = await server.refreshDiscovery();

		// Then
		expect(result).toEqual({ tools: 1, skills: 1 });
		expect(server.skills.get('filesystem-skill')?.description).toBe('fresh');
		expect(server.tools.get('filesystem-tool')?.description).toBe('fresh');
	});

	it('preserves last-known-good, manual precedence, and the built-in while reporting file counts', async () => {
		// Given
		const skillDir = join(rootDir, 'precedence-skills');
		const toolDir = join(rootDir, 'precedence-tools');
		const stableSkillPath = join(skillDir, 'stable.md');
		const stableToolPath = join(toolDir, 'stable.tool.md');
		await Promise.all([mkdir(skillDir), mkdir(toolDir)]);
		await Promise.all([
			writeFile(stableSkillPath, skillDocument('stable-skill', 'stable'), 'utf8'),
			writeFile(join(skillDir, 'manual.md'), skillDocument('manual-skill', 'filesystem'), 'utf8'),
			writeFile(stableToolPath, toolDocument('stable-tool', 'stable'), 'utf8'),
			writeFile(join(toolDir, 'manual.tool.md'), toolDocument('manual-tool', 'filesystem'), 'utf8'),
			writeFile(
				join(toolDir, 'built-in.tool.md'),
				toolDocument('sequentialthinking_tools', 'filesystem'),
				'utf8'
			),
		]);
		const server = await createServer({
			config: new ServerConfig({
				skillDirs: [skillDir],
				toolDirs: [toolDir],
				features: { toolInterleave: false },
			}),
			enableWatcher: false,
			autoDiscover: false,
			loadFromPersistence: false,
		});
		activeServers.push(server);
		server.skills.add({
			name: 'manual-skill',
			description: 'manual',
			user_invocable: false,
		});
		server.tools.add({ name: 'manual-tool', description: 'manual', inputSchema: {} });
		await expect(server.refreshDiscovery()).resolves.toEqual({ tools: 1, skills: 1 });
		await Promise.all([
			writeFile(stableSkillPath, '---\n: invalid: [yaml\n---\n# Body', 'utf8'),
			writeFile(stableToolPath, '---\n: invalid: [yaml\n---\n# Body', 'utf8'),
		]);

		// When
		const result = await server.refreshDiscovery();

		// Then
		expect(result).toEqual({ tools: 1, skills: 1 });
		expect(server.skills.get('stable-skill')?.description).toBe('stable');
		expect(server.tools.get('stable-tool')?.description).toBe('stable');
		expect(server.skills.get('manual-skill')?.description).toBe('manual');
		expect(server.tools.get('manual-tool')?.description).toBe('manual');
		expect(server.tools.has('sequentialthinking_tools')).toBe(true);
		expect(server.tools.get('sequentialthinking_tools')?.description).not.toBe('filesystem');
	});

	describe('calls to refreshDiscovery() during a scan', () => {
		/** Lets a scan list its directories, then holds it at the next file it reads. */
		function holdNextRead(): { readonly started: Promise<void>; readonly release: () => void } {
			const started = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			const read = vi.mocked(readFile).getMockImplementation();
			if (read === undefined) throw new TypeError('Expected the real readFile');
			vi.mocked(readFile).mockImplementationOnce(async (path, options) => {
				started.resolve();
				await released.promise;
				return await read(path, options);
			});
			return {
				started: withDeadline(started.promise, 'held file read'),
				release: () => released.resolve(),
			};
		}

		function listingsOf(directory: string): number {
			return vi.mocked(readdir).mock.calls.filter(([path]) => path === directory).length;
		}

		async function createDiscoveryServer(
			kind: 'skills' | 'tools'
		): Promise<{ server: ToolAwareSequentialThinkingServer; directory: string }> {
			const directory = join(rootDir, kind);
			await mkdir(directory);
			const server = await createServer({
				config: new ServerConfig({
					skillDirs: kind === 'skills' ? [directory] : [],
					toolDirs: kind === 'tools' ? [directory] : [],
					features: { toolInterleave: false },
				}),
				enableWatcher: false,
				autoDiscover: false,
				loadFromPersistence: false,
			});
			activeServers.push(server);
			vi.mocked(readdir).mockClear();
			return { server, directory };
		}

		const kinds = [
			{ kind: 'skills', extension: '.md', document: skillDocument },
			{ kind: 'tools', extension: '.tool.md', document: toolDocument },
		] as const;

		it.each(kinds)(
			'includes a file written after the running scan listed the $kind',
			async ({ kind, extension, document }) => {
				// Given
				const { server, directory } = await createDiscoveryServer(kind);
				await writeFile(join(directory, `early${extension}`), document('early', 'first'));
				const held = holdNextRead();
				const first = server.refreshDiscovery();
				await held.started;

				// When
				await writeFile(join(directory, `late${extension}`), document('late', 'first'));
				const second = server.refreshDiscovery();
				held.release();

				// Then
				await expect(first).resolves.toMatchObject({ [kind]: 1 });
				await expect(second).resolves.toMatchObject({ [kind]: 2 });
				expect(server[kind].get('late')?.description).toBe('first');
			}
		);

		it.each(kinds)(
			'includes a file written between two calls of one tick for $kind',
			async ({ kind, extension, document }) => {
				// Given
				const { server, directory } = await createDiscoveryServer(kind);

				// When
				const first = server.refreshDiscovery();
				writeFileSync(join(directory, `late${extension}`), document('late', 'first'));
				const second = server.refreshDiscovery();

				// Then
				expect(second).toBe(first);
				await expect(second).resolves.toMatchObject({ [kind]: 1 });
				expect(listingsOf(directory)).toBe(1);
			}
		);

		it.each(kinds)(
			'runs at most one waiting scan and does not starve earlier callers of $kind',
			async ({ kind, extension, document }) => {
				// Given
				const { server, directory } = await createDiscoveryServer(kind);
				await writeFile(join(directory, `early${extension}`), document('early', 'first'));
				const firstRead = holdNextRead();
				const first = server.refreshDiscovery();
				await firstRead.started;

				// When: calls keep coming while the first scan runs
				const second = server.refreshDiscovery();
				for (let call = 0; call < 20; call++) {
					expect(server.refreshDiscovery()).toBe(second);
					await Promise.resolve();
				}
				const secondRead = holdNextRead();
				firstRead.release();
				await first;
				await secondRead.started;

				// And: while the second one does
				const third = server.refreshDiscovery();
				expect(third).not.toBe(second);
				expect(server.refreshDiscovery()).toBe(third);
				const thirdRead = holdNextRead();
				secondRead.release();
				await withDeadline(second, 'caller of the second scan');
				await thirdRead.started;

				// Then
				expect(listingsOf(directory)).toBe(3);
				thirdRead.release();
				await third;
				expect(listingsOf(directory)).toBe(3);
			}
		);
	});
});
