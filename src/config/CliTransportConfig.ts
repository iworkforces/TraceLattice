import { ConfigurationError } from '../errors.js';
import { parseEnvironmentInteger } from './EnvironmentInteger.js';

export const DEFAULT_STREAMABLE_HTTP_PORT = 9007;
export const DEFAULT_SHUTDOWN_DEADLINE_MS = 30_000;
// Node and Bun clamp larger setInterval delays to 1 ms.
export const MAX_SESSION_SWEEP_INTERVAL_MS = 2_147_483_647;
// Node and Bun clamp larger setTimeout delays to 1 ms, which would fire the deadline at once.
export const MAX_SHUTDOWN_DEADLINE_MS = 2_147_483_647;

const SHUTDOWN_DEADLINE_NAME = 'TRACELATTICE_SHUTDOWN_DEADLINE_MS';

export type CliSessionRetention = {
	readonly maxSessions: number;
	readonly sessionIdleTimeoutMs: number;
	readonly sessionSweepIntervalMs: number;
};

export type CliHttpTransportConfig = {
	readonly kind: 'streamable-http';
	readonly shutdownDeadlineMs: number;
	readonly port: number;
	readonly host: string;
	readonly corsOrigin: string;
	readonly enableCors: boolean;
	readonly allowedHosts: string[] | undefined;
	readonly trustProxyHops: number;
	readonly stateful: boolean;
	readonly retention: CliSessionRetention | undefined;
};

export type CliTransportConfig =
	{ readonly kind: 'stdio'; readonly shutdownDeadlineMs: number } | CliHttpTransportConfig;

const retentionNames = [
	'TRACELATTICE_STREAMABLE_HTTP_MAX_SESSIONS',
	'TRACELATTICE_STREAMABLE_HTTP_SESSION_IDLE_TIMEOUT_MS',
	'TRACELATTICE_STREAMABLE_HTTP_SESSION_SWEEP_INTERVAL_MS',
] as const;

function positiveRetentionInteger(env: NodeJS.ProcessEnv, name: string): number {
	const raw = env[name];
	if (raw === undefined) throw new ConfigurationError(`Missing ${name}`);
	const value = parseEnvironmentInteger(name, raw);
	if (value === 0) throw new ConfigurationError(`${name} must be greater than zero`);
	return value;
}

function parseRetention(
	env: NodeJS.ProcessEnv,
	stateful: boolean
): CliSessionRetention | undefined {
	const missing = retentionNames.filter((name) => env[name] === undefined);
	if (missing.length === retentionNames.length) return undefined;
	if (missing.length > 0) {
		throw new ConfigurationError(
			`Missing Streamable HTTP retention variables: ${missing.join(', ')}`
		);
	}
	if (!stateful) {
		throw new ConfigurationError(
			'Streamable HTTP retention requires TRACELATTICE_STREAMABLE_HTTP_STATEFUL to not be false'
		);
	}
	const retention = {
		maxSessions: positiveRetentionInteger(env, retentionNames[0]),
		sessionIdleTimeoutMs: positiveRetentionInteger(env, retentionNames[1]),
		sessionSweepIntervalMs: positiveRetentionInteger(env, retentionNames[2]),
	};
	if (retention.sessionSweepIntervalMs > MAX_SESSION_SWEEP_INTERVAL_MS) {
		throw new ConfigurationError(
			`${retentionNames[2]} must be at most ${MAX_SESSION_SWEEP_INTERVAL_MS}`
		);
	}
	return retention;
}

export function parseShutdownDeadline(env: NodeJS.ProcessEnv): number {
	const raw = env[SHUTDOWN_DEADLINE_NAME];
	if (raw === undefined) return DEFAULT_SHUTDOWN_DEADLINE_MS;
	const value = parseEnvironmentInteger(SHUTDOWN_DEADLINE_NAME, raw);
	if (value === 0)
		throw new ConfigurationError(`${SHUTDOWN_DEADLINE_NAME} must be greater than zero`);
	if (value > MAX_SHUTDOWN_DEADLINE_MS) {
		throw new ConfigurationError(
			`${SHUTDOWN_DEADLINE_NAME} must be at most ${MAX_SHUTDOWN_DEADLINE_MS}`
		);
	}
	return value;
}

export function parseCliTransportConfig(env: NodeJS.ProcessEnv): CliTransportConfig {
	const shutdownDeadlineMs = parseShutdownDeadline(env);
	const kind = env.TRACELATTICE_TRANSPORT_TYPE ?? 'stdio';
	if (kind === 'stdio') return { kind, shutdownDeadlineMs };
	if (kind !== 'streamable-http') {
		throw new ConfigurationError(
			`TRACELATTICE_TRANSPORT_TYPE must be one of stdio, streamable-http, got ${kind}`
		);
	}
	const port = parseEnvironmentInteger(
		'TRACELATTICE_STREAMABLE_HTTP_PORT',
		env.TRACELATTICE_STREAMABLE_HTTP_PORT ?? String(DEFAULT_STREAMABLE_HTTP_PORT)
	);
	if (port > 65535)
		throw new ConfigurationError('TRACELATTICE_STREAMABLE_HTTP_PORT must be between 0 and 65535');
	const stateful = env.TRACELATTICE_STREAMABLE_HTTP_STATEFUL !== 'false';
	return {
		kind,
		shutdownDeadlineMs,
		port,
		host: env.TRACELATTICE_STREAMABLE_HTTP_HOST || 'localhost',
		corsOrigin: env.TRACELATTICE_CORS_ORIGIN || '*',
		enableCors: env.TRACELATTICE_ENABLE_CORS !== 'false',
		allowedHosts: env.TRACELATTICE_ALLOWED_HOSTS?.split(',').map((hostValue) => hostValue.trim()),
		trustProxyHops: parseEnvironmentInteger(
			'TRACELATTICE_TRUST_PROXY_HOPS',
			env.TRACELATTICE_TRUST_PROXY_HOPS ?? '0'
		),
		stateful,
		retention: parseRetention(env, stateful),
	};
}
