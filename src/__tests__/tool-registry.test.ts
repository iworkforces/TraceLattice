import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import type * as FileSystem from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi, type Mock } from 'vitest';
import type { Logger } from '../logger/StructuredLogger.js';
import type { Tool } from '../types/tool.js';
import { ToolRegistry } from '../registry/ToolRegistry.js';
import { ConfigLoader } from '../config/ConfigLoader.js';
import { hideHostSettings } from './helpers/factories.js';

beforeEach(() => hideHostSettings());

vi.mock('node:fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof FileSystem>();
	return { ...actual, readdir: vi.fn(actual.readdir), readFile: vi.fn(actual.readFile) };
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe('Tool Registration', () => {
	it('should add tool successfully', () => {
		const toolRegistry = new ToolRegistry();
		const tool: Tool = { name: 'test-tool', description: 'Test tool', inputSchema: {} };
		toolRegistry.add(tool);
		expect(toolRegistry.has('test-tool')).toBe(true);
	});

	it('should throw error for duplicate tool', () => {
		const toolRegistry = new ToolRegistry();
		const tool = { name: 'test-tool', description: 'Test tool', inputSchema: {} };
		toolRegistry.add(tool);
		expect(() => toolRegistry.add(tool)).toThrow("tool 'test-tool' already exists");
	});

	it('should remove tool successfully', () => {
		const toolRegistry = new ToolRegistry();
		const tool = { name: 'test-tool', description: 'Test tool', inputSchema: {} };
		toolRegistry.add(tool);
		toolRegistry.remove('test-tool');
		expect(toolRegistry.has('test-tool')).toBe(false);
	});

	it('should throw error for removing non-existent tool', () => {
		const toolRegistry = new ToolRegistry();
		expect(() => toolRegistry.remove('non-existent')).toThrow(
			"Tool 'non-existent' not found, cannot remove"
		);
	});

	it('should update tool successfully', () => {
		const toolRegistry = new ToolRegistry();
		const tool = { name: 'test-tool', description: 'Test tool', inputSchema: {} };
		toolRegistry.add(tool);
		toolRegistry.update('test-tool', { description: 'Updated test tool' });
		const updated = toolRegistry.get('test-tool');
		expect(updated?.description).toBe('Updated test tool');
	});

	it('should get all tools', () => {
		const toolRegistry = new ToolRegistry();
		const tool1 = { name: 'tool1', description: 'Tool 1', inputSchema: {} };
		const tool2 = { name: 'tool2', description: 'Tool 2', inputSchema: {} };
		toolRegistry.add(tool1);
		toolRegistry.add(tool2);
		const tools = toolRegistry.getAll();
		expect(tools).toHaveLength(2);
	});

	it('should get tool by name', () => {
		const toolRegistry = new ToolRegistry();
		const tool = { name: 'my-tool', description: 'My tool', inputSchema: {} };
		toolRegistry.add(tool);
		const retrieved = toolRegistry.get('my-tool');
		expect(retrieved).toEqual(tool);
	});

	it('should clear all tools', () => {
		const toolRegistry = new ToolRegistry();
		const tool1 = { name: 'tool1', description: 'Tool 1', inputSchema: {} };
		toolRegistry.add(tool1);
		toolRegistry.clear();
		expect(toolRegistry.size()).toBe(0);
	});
});

describe('Environment Variable Overrides', () => {
	it('should override maxHistorySize from env variable', async () => {
		vi.stubEnv('TRACELATTICE_MAX_HISTORY_SIZE', '500');

		const configLoader = new ConfigLoader();
		const config = configLoader.load();

		expect(config?.maxHistorySize).toBe(500);
	});

	it('should override logLevel from env variable', async () => {
		vi.stubEnv('TRACELATTICE_LOG_LEVEL', 'debug');

		const configLoader = new ConfigLoader();
		const config = configLoader.load();

		expect(config?.logLevel).toBe('debug');
	});

	it('should override prettyLog from env variable', async () => {
		vi.stubEnv('TRACELATTICE_PRETTY_LOG', 'false');

		const configLoader = new ConfigLoader();
		const config = configLoader.load();

		expect(config?.prettyLog).toBe(false);
	});

	it('should override skillDirs from env variable', async () => {
		vi.stubEnv('TRACELATTICE_SKILL_DIRS', '/custom/skills:/fallback/skills');

		const configLoader = new ConfigLoader();
		const config = configLoader.load();

		expect(config?.skillDirs).toEqual(['/custom/skills', '/fallback/skills']);
	});

	it('should parse colon-separated paths correctly', async () => {
		vi.stubEnv('TRACELATTICE_SKILL_DIRS', 'path1:path2:path3');

		const configLoader = new ConfigLoader();
		const config = configLoader.load();

		expect(config?.skillDirs).toEqual(['path1', 'path2', 'path3']);
	});

	it('should not override if env variable is not set', async () => {
		vi.stubEnv('TRACELATTICE_MAX_HISTORY_SIZE', undefined);

		const configLoader = new ConfigLoader();
		const config = configLoader.load();

		expect(config?.maxHistorySize).not.toBeDefined();
	});
});

describe('Discovery Cache Configuration', () => {
	it('should override cache TTL from env variable', async () => {
		// DISCOVERY_CACHE_TTL is in seconds, converted to milliseconds by ConfigLoader
		vi.stubEnv('TRACELATTICE_DISCOVERY_CACHE_TTL', '60');

		const configLoader = new ConfigLoader();
		const config = configLoader.load();

		const ttl = config?.discoveryCache?.ttl;
		expect(ttl).toBe(60000); // 60 seconds * 1000 = 60000 milliseconds
	});

	it('should override cache maxSize from env variable', async () => {
		vi.stubEnv('TRACELATTICE_DISCOVERY_CACHE_MAX_SIZE', '50');

		const configLoader = new ConfigLoader();
		const config = configLoader.load();

		const maxSize = config?.discoveryCache?.maxSize;
		expect(maxSize).toBe(50);
	});
});

describe('Discovery Read Errors', () => {
	const document = '---\nname: alpha\ndescription: first\ninputSchema:\n  type: object\n---\n';
	let directory: string;
	let warn: Mock<Logger['warn']>;
	let registry: ToolRegistry;

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'tool-registry-errors-'));
		await writeFile(join(directory, 'alpha.tool.md'), document);
		warn = vi.fn<Logger['warn']>();
		const logger: Logger = {
			info: vi.fn(),
			warn,
			error: vi.fn(),
			debug: vi.fn(),
			setLevel: vi.fn(),
			getLevel: vi.fn(() => 'info' as const),
		};
		registry = new ToolRegistry({ toolDirs: [directory], logger });
		await registry.discoverAsync();
	});

	afterEach(async () => {
		await rm(directory, { recursive: true, force: true });
	});

	it.each(['EACCES', 'EIO', 'ETIMEDOUT'])(
		'should keep known tools while their directory or file fails with %s',
		async (code) => {
			const fail = () => Promise.reject(Object.assign(new Error(`${code}: injected`), { code }));
			for (const failNext of [
				() => vi.mocked(readdir).mockImplementationOnce(fail),
				() => vi.mocked(readFile).mockImplementationOnce(fail),
			]) {
				warn.mockClear();
				failNext();
				await registry.refreshAsync();
				expect(registry.getNames()).toEqual(['alpha']);
				expect(warn).toHaveBeenCalledTimes(1);
			}
		}
	);

	it('should keep a known tool whose file is unfinished', async () => {
		await writeFile(join(directory, 'alpha.tool.md'), document.slice(0, 20));
		await registry.refreshAsync();
		expect(registry.get('alpha')?.description).toBe('first');
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it('should remove the tools of a deleted directory without a warning', async () => {
		await rm(directory, { recursive: true });
		expect(await registry.refreshAsync()).toBe(0);
		expect(registry.getNames()).toEqual([]);
		expect(warn).not.toHaveBeenCalled();
	});
});
