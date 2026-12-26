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
import { parseCliTransportConfig } from './config/CliTransportConfig.js';
import type { CliHttpTransportConfig, CliTransportConfig } from './config/CliTransportConfig.js';
import type { ToolAwareSequentialThinkingServer } from './lib.js';
import { initializeServer } from './lib.js';
import { flushLogs, StructuredLogger } from './logger/StructuredLogger.js';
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

	const thinkingServer = await initializeServer();
	let lifecycle: CliLifecycle | null = null;
	try {
		const transportConfig = parseCliTransportConfig(process.env);
		lifecycle = new CliLifecycle(thinkingServer, {
			deadlineMs: transportConfig.shutdownDeadlineMs,
		});
		server.tool(
			{
				name: 'sequentialthinking_tools',
				description: SEQUENTIAL_THINKING_TOOL.description,
				schema: SequentialThinkingSchema,
			},
			async (input) => thinkingServer.processThought(input)
		);
		if (transportConfig.kind === 'streamable-http') {
			await startStreamableHttpTransport(server, thinkingServer, {
				lifecycle,
				config: transportConfig,
			});
		} else {
			await startStdioTransport(server, thinkingServer, lifecycle);
		}
		registerShutdownHandlers(lifecycle, thinkingServer, transportConfig.kind);
	} catch (error) {
		const owner = lifecycle ?? new CliLifecycle(thinkingServer);
		await owner
			.rollbackStartup(error)
			.catch((failure: unknown) => exitAfterStartupFailure(failure, () => owner.remainingMs()));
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
		logger,
		metrics: container.resolve('Metrics'),
		metricsProvider: () => thinkingServer.getMetricsSnapshot(),
		healthChecker,
		stateful: config.stateful,
		...config.retention,
	});
	lifecycle.attachTransport(streamableTransport);
	// Connect the Streamable HTTP transport
	await streamableTransport.connect(server);
	thinkingServer['_logger'].info(
		`Sequential Thinking MCP Server running on Streamable HTTP transport at http://${host}:${port}`
	);
}
/**
 * Start stdio transport (default, single-user)
 */
async function startStdioTransport(
	server: McpServer,
	thinkingServer: ToolAwareSequentialThinkingServer,
	lifecycle: CliLifecycle
): Promise<void> {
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
 * Sends every trigger into one shutdown. The client of a stdio server is gone when stdin ends or
 * stdout fails; an HTTP server does not need either.
 */
function registerShutdownHandlers(
	lifecycle: CliLifecycle,
	thinkingServer: ToolAwareSequentialThinkingServer,
	kind: CliTransportConfig['kind']
): void {
	const shutdown = createCliShutdownHandler(lifecycle, {
		reportFailure: async (error) => {
			await flushBeforeExit(lifecycle.remainingMs());
			thinkingServer['_logger'].error('CLI shutdown failed', failureMetadata(error));
		},
		exit: async (code) => {
			await flushBeforeExit(lifecycle.remainingMs());
			process.exit(code);
		},
	});
	const requestShutdown = (): void => {
		void shutdown();
	};
	process.on('SIGHUP', requestShutdown);
	process.on('SIGINT', requestShutdown);
	process.on('SIGTERM', requestShutdown);
	if (kind === 'stdio') process.stdin.on('end', requestShutdown);
	// Bun reports a closed stdout only here, not as an uncaughtException.
	process.stdout.on('error', (error) => {
		thinkingServer['_logger'].warn('Writing to stdout failed', { error });
		if (kind === 'stdio') requestShutdown();
	});
}

function failureMetadata(error: unknown): Record<string, unknown> {
	if (!(error instanceof AggregateError)) return { error: getErrorMessage(error) };
	return {
		error: error.message,
		causes: error.errors.map((cause) => getErrorMessage(cause)),
	};
}

/** Gives a reader of stderr the lines it has not taken yet, but never waits past the deadline. */
function flushBeforeExit(remainingMs: number): Promise<void> {
	return flushLogs(Math.min(EXIT_FLUSH_MS, remainingMs));
}

async function exitAfterStartupFailure(error: unknown, remainingMs: () => number): Promise<void> {
	// Lines held back so far could leave no room for the report.
	await flushBeforeExit(remainingMs());
	const logger = new StructuredLogger({
		level: 'error',
		context: 'SequentialThinking',
		pretty: true,
	});
	logger.error('Fatal error running server', failureMetadata(error));
	await flushBeforeExit(remainingMs());
	process.exit(1);
}
main().catch((error) => exitAfterStartupFailure(error, () => CLI_SHUTDOWN_DEADLINE_MS));
