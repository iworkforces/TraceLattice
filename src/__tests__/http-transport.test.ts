import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { request } from 'node:http';
import { McpServer } from 'tmcp';
import { ValibotJsonSchemaAdapter } from '@tmcp/adapter-valibot';
import { TransportStopTimeoutError } from '../errors.js';
import {
	ERROR_CODES,
	SequentialThinkingError,
	TransportStopTimeoutError as RootTransportStopTimeoutError,
} from '../lib.js';
import { Metrics } from '../metrics/metrics.impl.js';
import { HttpTransport } from '../transport/HttpTransport.js';
import { getListeningPort } from './integration/ProtocolHarness.js';
import {
	connectGatedTransport,
	controlledCallBody,
	getTransportServer,
	startWireRequest,
} from './integration/TransportLifecycleHarness.js';

const EXPECTED_METRICS =
	'# HELP test_metric_total Test metric\n' +
	'# TYPE test_metric_total counter\n' +
	'test_metric_total{workflow="plan\\\\review\\"\\nnext"} 42';

class HttpFixtureError extends Error {
	override readonly name = 'HttpFixtureError';
}

function createMockMcpServer(): McpServer {
	return new McpServer(
		{ name: 'test-http-transport', version: '1.0.0' },
		{
			adapter: new ValibotJsonSchemaAdapter(),
			capabilities: {
				tools: { listChanged: true },
			},
		}
	);
}

function httpRequest(options: {
	port: number;
	method?: string;
	path?: string;
	headers?: Record<string, string>;
	body?: string;
}): Promise<{
	statusCode: number;
	body: string;
	headers: Record<string, string | string[] | undefined>;
}> {
	return new Promise((resolve, reject) => {
		let responseEnded = false;
		const req = request(
			{
				hostname: '127.0.0.1',
				port: options.port,
				path: options.path ?? '/messages',
				method: options.method ?? 'POST',
				headers: options.headers,
			},
			(res) => {
				let body = '';
				res.on('data', (chunk) => {
					body += chunk.toString();
				});
				res.once('error', reject);
				res.once('aborted', () => {
					reject(new HttpFixtureError('Response aborted'));
				});
				res.once('close', () => {
					if (!responseEnded || !res.complete) {
						reject(new HttpFixtureError('Response closed before completing'));
					}
				});
				res.on('end', () => {
					responseEnded = true;
					resolve({
						statusCode: res.statusCode ?? 0,
						body,
						headers: res.headers,
					});
				});
			}
		);

		req.on('error', reject);
		if (options.body) {
			req.write(options.body);
		}
		req.end();
	});
}

describe('HttpTransport', () => {
	let transport: HttpTransport;
	let port: number;
	let metrics: Metrics;

	beforeEach(async () => {
		port = 0;
		metrics = new Metrics();
		metrics.counter('test_metric_total', 42, { workflow: 'plan\\review"\nnext' }, 'Test metric');
		transport = new HttpTransport({
			port,
			host: '127.0.0.1',
			corsOrigin: 'https://allowed.example.com',
			maxRequestsPerMinute: 1,
			metricsProvider: () => metrics.export(),
		});

		await transport.connect(createMockMcpServer());
		port = getListeningPort(transport);
	});

	afterEach(async () => {
		await transport.stop();
	});

	it('returns 403 for invalid CORS origin', async () => {
		const response = await httpRequest({
			port,
			headers: {
				origin: 'https://blocked.example.com',
				'content-type': 'application/json',
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
		});

		expect(response.statusCode).toBe(403);
		expect(response.body).toContain('Forbidden - invalid origin');
	});

	it('returns 429 when rate limit exceeded', async () => {
		const firstResponse = await httpRequest({
			port,
			headers: {
				origin: 'https://allowed.example.com',
				'content-type': 'application/json',
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
		});

		expect(firstResponse.statusCode).toBe(200);

		const secondResponse = await httpRequest({
			port,
			headers: {
				origin: 'https://allowed.example.com',
				'content-type': 'application/json',
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
		});

		expect(secondResponse.statusCode).toBe(429);
		expect(secondResponse.body).toContain('Too many requests');
	});

	it('counts a client by its connection, whatever X-Forwarded-For says', async () => {
		const answers: number[] = [];
		for (const address of ['1.2.3.4', '5.6.7.8']) {
			const headers = { 'x-forwarded-for': address };
			answers.push(
				(await httpRequest({ port, method: 'GET', path: '/metrics', headers })).statusCode
			);
		}
		expect(answers).toEqual([200, 429]);
	});

	it('handles OPTIONS preflight with CORS headers', async () => {
		const response = await httpRequest({
			port,
			method: 'OPTIONS',
			path: '/messages',
			headers: {
				origin: 'https://allowed.example.com',
			},
		});

		expect(response.statusCode).toBe(204);
		expect(response.headers['access-control-allow-origin']).toBe('https://allowed.example.com');
		expect(response.headers['access-control-allow-methods']).toBe('GET, POST, OPTIONS');
	});

	it('returns metrics from /metrics endpoint', async () => {
		const response = await httpRequest({
			port,
			method: 'GET',
			path: '/metrics',
			headers: { origin: 'https://allowed.example.com' },
		});

		expect(response.statusCode).toBe(200);
		expect(response.body).toBe(EXPECTED_METRICS);
		expect(response.headers['content-type']).toBe('text/plain; version=0.0.4; charset=utf-8');
	});

	it('serves stable collector buckets and escaped HELP after a rejected layout', async () => {
		metrics.gauge('queue_depth', 2, {}, 'queue\\depth\nnext');
		metrics.histogram('latency', 2, { route: 'api' }, [1, 5]);
		metrics.histogram('latency', 4, { route: 'api' }, [1, 5]);
		const snapshot = metrics.export();
		expect(() => metrics.histogram('latency', 3, { route: 'api' }, [1, 10])).toThrow();
		const response = await httpRequest({
			port,
			method: 'GET',
			path: '/metrics',
			headers: { origin: 'https://allowed.example.com' },
		});
		expect(response.statusCode).toBe(200);
		expect(response.body).toBe(snapshot);
		expect(response.body).toContain('# HELP queue_depth queue\\\\depth\\nnext\n');
		expect(response.body).toContain('latency_bucket{route="api",le="5"} 2');
		expect(response.body).toContain('latency_bucket{route="api",le="+Inf"} 2');
	});

	it('returns the existing 404 response when no metrics provider is configured', async () => {
		await transport.stop();
		transport = new HttpTransport({
			port: 0,
			host: '127.0.0.1',
			enableRateLimit: false,
		});
		await transport.connect(createMockMcpServer());
		port = getListeningPort(transport);

		const response = await httpRequest({ port, method: 'GET', path: '/metrics' });

		expect(response.statusCode).toBe(404);
		expect(response.body).toBe('Not Found');
		expect(response.headers['content-type']).toBe('text/plain');
	});

	it('returns 403 for invalid host header', async () => {
		const response = await httpRequest({
			port,
			headers: {
				host: 'evil.example.com',
				origin: 'https://allowed.example.com',
				'content-type': 'application/json',
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
		});

		expect(response.statusCode).toBe(403);
		expect(response.body).toContain('invalid host header');
	});
});

describe('HttpTransport bounded stop', () => {
	let transport: HttpTransport;

	beforeEach(() => {
		transport = new HttpTransport({
			port: 0,
			host: '127.0.0.1',
			enableRateLimit: false,
			requestTimeout: 60_000,
		});
	});

	afterEach(async () => {
		vi.useRealTimers();
		await transport.stop(1_000);
	});

	it('honors its stop timeout and reports the abandoned count while a handler never finishes', async () => {
		// Given
		const gate = await connectGatedTransport(transport, '/messages');
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const pending = startWireRequest(gate.endpoint, controlledCallBody(), {
			...gate.headers,
			connection: 'close',
		});
		await gate.started;
		const outcome = transport.stop(50).then(
			() => null,
			(error: unknown) => error
		);

		// When
		await vi.advanceTimersByTimeAsync(50);

		// Then
		const error = await outcome;
		expect(error).toBeInstanceOf(TransportStopTimeoutError);
		expect(error).toMatchObject({
			code: 'TRANSPORT_STOP_TIMEOUT',
			timeoutMs: 50,
			abandonedRequests: 1,
		});
		gate.release();
		await pending.outcome;
	});

	it('rejects a timed-out stop with the error classes exported from the package root', async () => {
		// Given
		const gate = await connectGatedTransport(transport, '/messages');
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const pending = startWireRequest(gate.endpoint, controlledCallBody(), {
			...gate.headers,
			connection: 'close',
		});
		await gate.started;
		const outcome = transport.stop(50).then(
			() => null,
			(error: unknown) => error
		);

		// When
		await vi.advanceTimersByTimeAsync(50);

		// Then
		const error = await outcome;
		expect(error).toBeInstanceOf(RootTransportStopTimeoutError);
		expect(error).toBeInstanceOf(SequentialThinkingError);
		expect(error).toMatchObject({ code: ERROR_CODES.TRANSPORT_STOP_TIMEOUT });
		gate.release();
		await pending.outcome;
	});

	it('resolves from its own timer when server.close never calls back and no work is pending', async () => {
		// Given
		await transport.connect(createMockMcpServer());
		const server = getTransportServer(transport);
		const close = vi.spyOn(server, 'close').mockImplementation(() => server);
		const forceClose = vi.spyOn(server, 'closeAllConnections');
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const settled: string[] = [];
		const stopping = transport.stop(5_000);
		void stopping.then(() => settled.push('resolved'));

		// When
		await vi.advanceTimersByTimeAsync(4_999);
		const settledBeforeTimeout = [...settled];
		await vi.advanceTimersByTimeAsync(1);
		await stopping;

		// Then
		expect(settledBeforeTimeout).toEqual([]);
		expect(settled).toEqual(['resolved']);
		expect(forceClose).toHaveBeenCalledTimes(1);
		close.mockRestore();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
});

describe('HttpTransport request metric labels', () => {
	const JSON_RPC_BODY = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

	it.each([
		{ method: 'GET', url: '/health', labels: { method: 'GET', path: '/health' } },
		{ method: 'GET', url: '/health?probe=1', labels: { method: 'GET', path: '/health' } },
		{ method: 'GET', url: '/ready?probe=2', labels: { method: 'GET', path: '/ready' } },
		{ method: 'GET', url: '/metrics', labels: { method: 'GET', path: '/metrics' } },
		{ method: 'POST', url: '/messages', labels: { method: 'POST', path: '/messages' } },
		{ method: 'POST', url: '/messages?token=a?b', labels: { method: 'POST', path: '/messages' } },
		{ method: 'OPTIONS', url: '/messages', labels: { method: 'OPTIONS', path: '/messages' } },
		{ method: 'GET', url: '/', labels: { method: 'GET', path: 'other' } },
		{ method: 'GET', url: '/health/', labels: { method: 'GET', path: 'other' } },
		{ method: 'POST', url: '/wp-login.php?x=1', labels: { method: 'POST', path: 'other' } },
		{ method: 'DELETE', url: '/messages', labels: { method: 'other', path: '/messages' } },
		{ method: 'PROPFIND', url: '/backup', labels: { method: 'other', path: 'other' } },
	])('counts $method $url once under $labels', async ({ method, url, labels }) => {
		const metrics = new Metrics();
		const transport = new HttpTransport({ port: 0, host: '127.0.0.1', metrics });
		await transport.connect(createMockMcpServer());

		try {
			await httpRequest({
				port: getListeningPort(transport),
				method,
				path: url,
				...(method === 'POST' ? { body: JSON_RPC_BODY } : {}),
			});
		} finally {
			await transport.stop();
		}

		const lines = metrics.export().split('\n');
		expect(lines.filter((line) => line.startsWith('http_transport_requests_total{'))).toEqual([
			`http_transport_requests_total{transport="http",method="${labels.method}",path="${labels.path}"} 1`,
		]);
		expect(
			lines.filter((line) => line.startsWith('http_transport_request_duration_seconds_count'))
		).toEqual([
			`http_transport_request_duration_seconds_count{transport="http",path="${labels.path}"} 1`,
		]);
	});
});
