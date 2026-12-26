#!/usr/bin/env bun

// CLI entry point for tracelattice MCP server.
// This file handles CLI argument parsing, transport selection, and signal handlers.
// For library usage, import from './lib.js' or './index.js' instead.

import { ValibotJsonSchemaAdapter } from '@tmcp/adapter-valibot';
import { StdioTransport } from '@tmcp/transport-stdio';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from 'tmcp';
import {
	CLI_SHUTDOWN_DEADLINE_MS,
	CliLifecycle,
	createCliShutdownHandler,
	stopWithin,
} from './CliLifecycle.js';
import { parseCliTransportConfig, parseShutdownDeadline } from './config/CliTransportConfig.js';
import type { CliHttpTransportConfig, CliTransportConfig } from './config/CliTransportConfig.js';
import type { ToolAwareSequentialThinkingServer } from './lib.js';
import { initializeServer } from './lib.js';
import { flushLogs, StructuredLogger } from './logger/StructuredLogger.js';
import type { Logger } from './logger/StructuredLogger.js';
import { getErrorMessage } from './errors.js';
import { HealthChecker } from './health/HealthChecker.js';
import { SEQUENTIAL_THINKING_TOOL, SequentialThinkingSchema } from './schema.js';

// Get version from package.json
const CLI_NAME = 'tracelattice' as const;
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const package_json = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf-8'));
const { version } = package_json;
// Orchestrators poll /ready often; one settled probe serves every poll inside this window.
const READINESS_PROBE_FRESHNESS_MS = 1000;
// Longest wait at exit for a reader of stderr. The shutdown deadline can end it earlier.
const EXIT_FLUSH_MS = 2000;
// Handle CLI arguments
const args = process.argv.slice(2);
const shouldShowVersion = args.includes('--version') || args.includes('-v');

if (shouldShowVersion) {
	console.log(`${CLI_NAME} v${version}`);
	process.exit(0);
}
async function main() {
	const adapter = new ValibotJsonSchemaAdapter();
	const server = new McpServer(
		{
			name: CLI_NAME,
			version,
			description: 'Semantic Sequential Thinking MCP Server',
		},
		{
			adapter,
			capabilities: {
				tools: { listChanged: true },
			},
		}
	);

	const creation = Promise.withResolvers<ToolAwareSequentialThinkingServer>();
	const lifecycle = new CliLifecycle(creation.promise, { deadlineMs: shutdownDeadlineMs() });
	const requestShutdown = registerShutdownSignals(lifecycle, creation.promise);
	try {
		initializeServer().then(creation.resolve, creation.reject);
		const thinkingServer = await creation.promise;
		if (lifecycle.isShuttingDown) return;
		const transportConfig = parseCliTransportConfig(process.env);
		server.tool(
			{
				name: 'sequentialthinking_tools',
				description: SEQUENTIAL_THINKING_TOOL.description,
				schema: SequentialThinkingSchema,
			},
			async (input) => thinkingServer.processThought(input)
		);
		watchClientStreams(transportConfig.kind, thinkingServer, requestShutdown);
		if (transportConfig.kind === 'streamable-http') {
			await startStreamableHttpTransport(server, thinkingServer, {
				lifecycle,
				config: transportConfig,
			});
		} else {
			startStdioTransport(server, thinkingServer, lifecycle);
		}
	} catch (error) {
		await lifecycle
			.rollbackStartup(error)
			.catch((failure: unknown) => exitAfterStartupFailure(failure, lifecycle));
	}
}
/** The deadline is needed before the server exists, so that a signal can already end its creation. */
function shutdownDeadlineMs(): number {
	try {
		return parseShutdownDeadline(process.env);
	} catch {
		// parseCliTransportConfig() refuses the same value once there is a server to stop.
		return CLI_SHUTDOWN_DEADLINE_MS;
	}
}
/**
 * Start Streamable HTTP transport (MCP spec recommended)
 */
async function startStreamableHttpTransport(
	server: McpServer,
	thinkingServer: ToolAwareSequentialThinkingServer,
	options: { readonly lifecycle: CliLifecycle; readonly config: CliHttpTransportConfig }
): Promise<void> {
	const { StreamableHttpTransport } = await import('./transport/StreamableHttpTransport.js');
	const { lifecycle, config } = options;
	if (lifecycle.isShuttingDown) return;
	const { port, host } = config;
	const container = thinkingServer.getContainer();
	const logger = container.resolve('Logger');
	const healthChecker = new HealthChecker({
		logger,
		persistence: container.resolve('Persistence'),
		persistenceBacklog: container.resolve('HistoryManager'),
		probeFreshnessMs: READINESS_PROBE_FRESHNESS_MS,
	});
	const streamableTransport = new StreamableHttpTransport({
		port,
		host,
		corsOrigin: config.corsOrigin,
		enableCors: config.enableCors,
		allowedHosts: config.allowedHosts,
		trustProxyHops: config.trustProxyHops,
		logger,
		metrics: container.resolve('Metrics'),
		metricsProvider: () => thinkingServer.getMetricsSnapshot(),
		healthChecker,
		stateful: config.stateful,
		...config.retention,
	});
	// Connect the Streamable HTTP transport
	let connecting = true;
	const connected = streamableTransport.connect(server).finally(() => {
		connecting = false;
	});
	lifecycle.attachTransport({
		stop: async (timeoutMs) => {
			// stop() overlooks a listener that is still opening, which would listen after it.
			if (connecting) await Promise.allSettled([connected]);
			await streamableTransport.stop(timeoutMs);
		},
	});
	await connected;
	if (lifecycle.isShuttingDown) return;
	thinkingServer['_logger'].info(
		`Sequential Thinking MCP Server running on Streamable HTTP transport at http://${host}:${port}`
	);
}
/**
 * Start stdio transport (default, single-user)
 */
function startStdioTransport(
	server: McpServer,
	thinkingServer: ToolAwareSequentialThinkingServer,
	lifecycle: CliLifecycle
): void {
	const transport = new StdioTransport(server);
	const processListeners = {
		sigint: new Set(process.listeners('SIGINT')),
		sigterm: new Set(process.listeners('SIGTERM')),
		stdinEnd: new Set(process.stdin.listeners('end')),
	};
	lifecycle.attachTransport({
		stop: (timeoutMs) => stopWithin(() => transport.close(), timeoutMs),
	});
	transport.listen();
	for (const listener of process.listeners('SIGINT')) {
		if (!processListeners.sigint.has(listener)) process.off('SIGINT', listener);
	}
	for (const listener of process.listeners('SIGTERM')) {
		if (!processListeners.sigterm.has(listener)) process.off('SIGTERM', listener);
	}
	for (const listener of process.stdin.listeners('end')) {
		if (!processListeners.stdinEnd.has(listener)) process.stdin.off('end', listener);
	}
	thinkingServer['_logger'].info('Sequential Thinking MCP Server running on stdio');
}
/**
 * Registers the shutdown for signals and returns it for further triggers. Runs before the server is
 * created: an unhandled signal would end the process with the File lock held and storage open.
 */
function registerShutdownSignals(
	lifecycle: CliLifecycle,
	creation: Promise<ToolAwareSequentialThinkingServer>
): () => void {
	// A failure before the server exists is reported like a fatal startup error.
	let logger: Logger = createStartupLogger();
	creation.then(
		(thinkingServer) => (logger = thinkingServer['_logger']),
		() => undefined
	);
	const shutdown = createCliShutdownHandler(lifecycle, {
		reportFailure: async (error) => {
			await flushBeforeExit(lifecycle);
			logger.error('CLI shutdown failed', failureMetadata(error));
		},
		exit: async (code) => {
			await flushBeforeExit(lifecycle);
			if (code === 0) process.exit(0);
			exitWithFailure();
		},
	});
	const requestShutdown = (): void => {
		void shutdown();
	};
	process.on('SIGHUP', requestShutdown);
	process.on('SIGINT', requestShutdown);
	process.on('SIGTERM', requestShutdown);
	return requestShutdown;
}

/**
 * The client of a stdio server is gone when stdin ends or stdout fails. An HTTP server needs neither
 * and goes on.
 */
function watchClientStreams(
	kind: CliTransportConfig['kind'],
	thinkingServer: ToolAwareSequentialThinkingServer,
	requestShutdown: () => void
): void {
	if (kind === 'stdio') process.stdin.on('end', requestShutdown);
	// Bun reports a closed stdout only here, not as an uncaughtException.
	process.stdout.on('error', (error) => {
		thinkingServer['_logger'].warn('Writing to stdout failed', { error });
		if (kind === 'stdio') requestShutdown();
	});
}

function createStartupLogger(): StructuredLogger {
	return new StructuredLogger({ level: 'error', context: 'SequentialThinking', pretty: true });
}

function failureMetadata(error: unknown): Record<string, unknown> {
	if (!(error instanceof AggregateError)) return { error: getErrorMessage(error) };
	return {
		error: error.message,
		causes: error.errors.map((cause) => getErrorMessage(cause)),
	};
}

/**
 * Ends the process with code 1, also while a disk read hangs. On Node, `process.exit()` waits for
 * the threads of such reads, so the process is replaced by one that only exits. Bun does not wait
 * for them, and Windows cannot replace a process.
 */
function exitWithFailure(): never {
	const canReplaceProcess = process.versions.bun === undefined && process.platform !== 'win32';
	if (canReplaceProcess && process.execve !== undefined) {
		// The preloads and flags of this process must not run again.
		const env = { ...process.env, NODE_OPTIONS: '' };
		try {
			process.execve(process.execPath, [process.execPath, '--eval', 'process.exit(1)'], env);
		} catch {
			// Refused, for example under `--permission`. The failure that ends the process is already
			// reported, and a plain exit is enough unless a read hangs.
			process.exit(1);
		}
	}
	process.exit(1);
}

/** Gives a reader of stderr the lines it has not taken yet, but never waits past the deadline. */
function flushBeforeExit(lifecycle: CliLifecycle): Promise<void> {
	return flushLogs(Math.min(EXIT_FLUSH_MS, lifecycle.remainingMs()));
}

async function exitAfterStartupFailure(error: unknown, lifecycle: CliLifecycle): Promise<void> {
	// Lines held back so far could leave no room for the report.
	await flushBeforeExit(lifecycle);
	createStartupLogger().error('Fatal error running server', failureMetadata(error));
	await flushBeforeExit(lifecycle);
	exitWithFailure();
}
void main();
