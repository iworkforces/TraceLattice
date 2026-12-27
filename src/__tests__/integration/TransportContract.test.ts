import { describe, expect, it } from 'vitest';
import * as v from 'valibot';
import type { ToolAwareSequentialThinkingServer } from '../../lib.js';
import { HttpTransport } from '../../transport/HttpTransport.js';
import { StreamableHttpTransport } from '../../transport/StreamableHttpTransport.js';
import {
	ECHO_INPUT,
	EchoObservationSchema,
	INITIALIZE_PARAMS,
	PER_REQUEST_META,
	ProtocolFixtureError,
	ToolCallResultSchema,
	ToolListResultSchema,
	createProtocolServer,
	createThoughtProtocolServer,
	getListeningPort,
	postJson,
	postJsonChunks,
	postThought,
	type JsonRpcRequest,
	type JsonRpcResponse,
	type NetworkTransport,
	type RequestId,
	type WireResponse,
} from './ProtocolHarness.js';
import { runStdioContract } from './StdioProtocolHarness.js';

type AdapterCase = {
	readonly name: string;
	readonly path: string;
	readonly notificationStatus: number;
	readonly stateful: boolean;
	readonly create: (maxBodySize?: number) => NetworkTransport;
};

const ADAPTER_CASES = [
	{
		name: 'HTTP',
		path: '/messages',
		notificationStatus: 204,
		stateful: false,
		create: (maxBodySize) =>
			new HttpTransport({
				port: 0,
				host: '127.0.0.1',
				enableRateLimit: false,
				...(maxBodySize === undefined ? {} : { maxBodySize }),
			}),
	},
	{
		name: 'stateful Streamable HTTP',
		path: '/mcp',
		notificationStatus: 202,
		stateful: true,
		create: (maxBodySize) =>
			new StreamableHttpTransport({
				port: 0,
				host: '127.0.0.1',
				enableRateLimit: false,
				stateful: true,
				...(maxBodySize === undefined ? {} : { maxBodySize }),
			}),
	},
	{
		name: 'stateless Streamable HTTP',
		path: '/mcp',
		notificationStatus: 202,
		stateful: false,
		create: (maxBodySize) =>
			new StreamableHttpTransport({
				port: 0,
				host: '127.0.0.1',
				enableRateLimit: false,
				stateful: false,
				...(maxBodySize === undefined ? {} : { maxBodySize }),
			}),
	},
] satisfies readonly AdapterCase[];

function requireBody(response: WireResponse): JsonRpcResponse {
	if (response.body === undefined) {
		throw new ProtocolFixtureError('Expected a JSON-RPC response body');
	}
	return response.body;
}

function expectCorrelation(response: WireResponse, id: RequestId): JsonRpcResponse {
	const body = requireBody(response);
	expect(body.id).toBe(id);
	return body;
}

function expectRejectedToolCall(response: WireResponse, id: RequestId): void {
	const body = expectCorrelation(response, id);
	const result = v.parse(ToolCallResultSchema, body.result);
	expect(result.isError).toBe(true);
}

function sessionHeaders(response: WireResponse, stateful: boolean): Record<string, string> {
	const sessionId = response.headers.get('mcp-session-id');
	if (!stateful) {
		expect(sessionId).toBeNull();
		return {};
	}
	if (sessionId === null) {
		throw new ProtocolFixtureError('Stateful initialization omitted Mcp-Session-Id');
	}
	return { 'mcp-session-id': sessionId };
}

async function runNetworkContract(adapterCase: AdapterCase): Promise<void> {
	const harness = createProtocolServer();
	const transport = adapterCase.create();
	await transport.connect(harness.server);
	const endpoint = `http://127.0.0.1:${getListeningPort(transport)}${adapterCase.path}`;

	try {
		const initialized = await postJson(endpoint, {
			jsonrpc: '2.0',
			id: 'initialize-request',
			method: 'initialize',
			params: INITIALIZE_PARAMS,
		});
		expect(initialized.status).toBe(200);
		const initializeBody = expectCorrelation(initialized, 'initialize-request');
		expect(v.parse(v.object({ protocolVersion: v.string() }), initializeBody.result)).toEqual({
			protocolVersion: '2025-03-26',
		});
		const headers = sessionHeaders(initialized, adapterCase.stateful);

		const notification = await postJson(
			endpoint,
			{ jsonrpc: '2.0', method: 'notifications/initialized' },
			headers
		);
		expect(notification.status).toBe(adapterCase.notificationStatus);

		const listed = await postJson(
			endpoint,
			{
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/list',
				params: {},
				extensionField: { ignored: true },
			},
			headers
		);
		const list = v.parse(ToolListResultSchema, expectCorrelation(listed, 2).result);
		expect(list.tools.map((tool) => tool.name)).toContain('echo');

		const malformed = await postJson(
			endpoint,
			{ jsonrpc: '1.0', id: 'malformed-request', method: 'tools/call', params: {} },
			headers
		);
		const malformedBody = expectCorrelation(malformed, 'malformed-request');
		expect(malformedBody.error?.code).toBe(-32600);
		expect(harness.calls).toHaveLength(0);

		const missingArguments = await postJson(
			endpoint,
			{
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: { name: 'echo' },
			},
			headers
		);
		expectRejectedToolCall(missingArguments, 3);
		expect(harness.calls).toHaveLength(0);

		const unknownTool = await postJson(
			endpoint,
			{
				jsonrpc: '2.0',
				id: 4,
				method: 'tools/call',
				params: { name: 'unknown-tool', arguments: {} },
			},
			headers
		);
		expectRejectedToolCall(unknownTool, 4);
		expect(harness.calls).toHaveLength(0);

		const called = await postJson(
			endpoint,
			{
				jsonrpc: '2.0',
				id: 'nested-call',
				method: 'tools/call',
				params: { name: 'echo', arguments: ECHO_INPUT },
			},
			headers
		);
		const callResult = v.parse(
			ToolCallResultSchema,
			expectCorrelation(called, 'nested-call').result
		);
		const observation = v.parse(EchoObservationSchema, JSON.parse(callResult.content[0]!.text));
		expect(observation).toEqual({ callCount: 1, input: ECHO_INPUT });
		expect(harness.calls).toEqual([ECHO_INPUT]);
	} finally {
		await transport.stop(1_000);
	}
}

/** Upper bound for the answer to any invalid request, whatever the request contained. */
const MAX_INVALID_REQUEST_ANSWER = 4096;

async function withEchoServer(
	adapterCase: AdapterCase,
	run: (endpoint: string) => Promise<void>
): Promise<void> {
	const transport = adapterCase.create();
	await transport.connect(createProtocolServer().server);
	try {
		await run(`http://127.0.0.1:${getListeningPort(transport)}${adapterCase.path}`);
	} finally {
		await transport.stop(1_000);
	}
}

describe.each(ADAPTER_CASES)('$name initialized wire contract', (adapterCase) => {
	it('lists and calls tools while rejecting invalid requests without handler effects', async () => {
		await runNetworkContract(adapterCase);
	});

	it('preserves split UTF-8 at an exact encoded-byte limit over chunked HTTP', async () => {
		const requestId = 'split-💡-boundary';
		const body = Buffer.from(
			JSON.stringify({
				jsonrpc: '2.0',
				id: requestId,
				method: 'initialize',
				params: INITIALIZE_PARAMS,
			})
		);
		const codePointStart = body.indexOf(Buffer.from('💡'));
		const transport = adapterCase.create(body.length);
		await transport.connect(createProtocolServer().server);
		const endpoint = `http://127.0.0.1:${getListeningPort(transport)}${adapterCase.path}`;

		try {
			const response = await postJsonChunks(endpoint, [
				body.subarray(0, codePointStart + 2),
				body.subarray(codePointStart + 2),
			]);

			expect(response.status).toBe(200);
			expect(response.body?.id).toBe(requestId);
		} finally {
			await transport.stop(1_000);
		}
	});

	it('answers megabytes of invalid JSON-RPC with a small error that quotes nothing', async () => {
		await withEchoServer(adapterCase, async (endpoint) => {
			const marker = 'received-value-marker';
			const filler = marker.repeat(150_000);
			const requests: readonly JsonRpcRequest[] = [
				{ jsonrpc: filler, id: { [marker]: filler }, method: 'tools/list' },
				{ jsonrpc: '2.0', id: 'scalar-params', method: 'tools/list', params: filler },
				{
					jsonrpc: '1.0',
					id: 'many-names',
					method: 'tools/list',
					params: Object.fromEntries(
						Array.from({ length: 100_000 }, (_value, index) => [`${marker}-${index}`, null])
					),
				},
			];
			for (const request of requests) {
				const response = await postJson(endpoint, request);

				expect(response.status).toBe(200);
				expect(response.text.length).toBeLessThan(MAX_INVALID_REQUEST_ANSWER);
				expect(response.text.includes(marker)).toBe(false);
				expect(response.body?.error).toMatchObject({ code: -32600, message: 'Invalid Request' });
				expect(response.body?.error?.data).toBeDefined();
			}
		});
	});

	it.each([
		['number', 42, 42],
		['string', 'ordinary-id', 'ordinary-id'],
		['object', { nested: 1 }, null],
		['array', [1, 2], null],
		['boolean', true, null],
		['overlong string', 'i'.repeat(10_000), null],
	])('answers an invalid request that has a %s id', async (_case, id, expectedId) => {
		await withEchoServer(adapterCase, async (endpoint) => {
			const response = await postJson(endpoint, { jsonrpc: '1.0', id, method: 'tools/list' });

			expect(response.status).toBe(200);
			expect(response.body?.id).toBe(expectedId);
			expect(response.body?.error?.code).toBe(-32600);
		});
	});
});

async function withThoughtServer(
	adapterCase: AdapterCase,
	run: (endpoint: string, thinking: ToolAwareSequentialThinkingServer) => Promise<void>
): Promise<void> {
	const { server, thinking } = await createThoughtProtocolServer();
	const transport = adapterCase.create();
	try {
		await transport.connect(server);
		await run(`http://127.0.0.1:${getListeningPort(transport)}${adapterCase.path}`, thinking);
	} finally {
		await transport.stop(1_000);
		await thinking.dispose();
	}
}

async function openTransportSession(endpoint: string): Promise<Record<string, string>> {
	const initialized = await postJson(endpoint, {
		jsonrpc: '2.0',
		id: 'open-session',
		method: 'initialize',
		params: INITIALIZE_PARAMS,
	});
	return sessionHeaders(initialized, true);
}

describe.each(ADAPTER_CASES.filter(({ stateful }) => !stateful))(
	'$name thought sessions',
	(adapterCase) => {
		it('builds one history from two requests with the same session_id', async () => {
			await withThoughtServer(adapterCase, async (endpoint, thinking) => {
				const first = await postThought(endpoint, { sessionId: 'chain', number: 1 });
				const second = await postThought(endpoint, { sessionId: 'chain', number: 2 });

				expect(first).toMatchObject({ session_id: 'chain', thought_history_length: 1 });
				expect(second).toMatchObject({ session_id: 'chain', thought_history_length: 2 });
				expect(thinking.history.getHistory('chain')).toHaveLength(2);
			});
		});
	}
);

describe.each(ADAPTER_CASES.filter(({ stateful }) => stateful))(
	'$name thought sessions',
	(adapterCase) => {
		it('refuses a transport session that does not own the thought session', async () => {
			await withThoughtServer(adapterCase, async (endpoint, thinking) => {
				const owner = await openTransportSession(endpoint);
				const other = await openTransportSession(endpoint);

				await postThought(endpoint, { sessionId: 'owned', number: 1 }, owner);
				const append = await postThought(endpoint, { sessionId: 'owned', number: 2 }, other);
				const reset = await postThought(
					endpoint,
					{ sessionId: 'owned', number: 1, resetState: true },
					other
				);
				const continued = await postThought(endpoint, { sessionId: 'owned', number: 2 }, owner);

				for (const denied of [append, reset]) {
					expect(denied).toMatchObject({ code: 'SESSION_ACCESS_DENIED', status: 'failed' });
					expect(JSON.stringify(denied)).not.toContain(owner['mcp-session-id']);
				}
				expect(continued).toMatchObject({ thought_history_length: 2 });
				expect(thinking.history.getHistory('owned')).toHaveLength(2);
			});
		});

		it('answers a request with only per-request metadata but keeps it out of owned thought sessions', async () => {
			await withThoughtServer(adapterCase, async (endpoint, thinking) => {
				const owner = await openTransportSession(endpoint);
				await postThought(endpoint, { sessionId: 'owned', number: 1 }, owner);

				const meta = PER_REQUEST_META;
				const append = await postThought(endpoint, { sessionId: 'owned', number: 2, meta });
				const reset = await postThought(endpoint, {
					sessionId: 'owned',
					number: 1,
					resetState: true,
					meta,
				});
				const first = await postThought(endpoint, { sessionId: 'one-off', number: 1, meta });
				const second = await postThought(endpoint, { sessionId: 'one-off', number: 2, meta });
				const continued = await postThought(endpoint, { sessionId: 'owned', number: 2 }, owner);

				for (const denied of [append, reset, second]) {
					expect(denied).toMatchObject({ code: 'SESSION_ACCESS_DENIED', status: 'failed' });
					expect(denied).not.toHaveProperty('thought_history_length');
				}
				expect(first).toMatchObject({ session_id: 'one-off', thought_history_length: 1 });
				expect(continued).toMatchObject({ thought_history_length: 2 });
				expect(thinking.history.getHistory('owned').map(({ thought }) => thought)).toEqual([
					'Thought 1',
					'Thought 2',
				]);
			});
		});
		it('keeps the idle session of a client while many requests carry only per-request metadata', async () => {
			await withThoughtServer(adapterCase, async (endpoint, thinking) => {
				// Given
				const owner = await openTransportSession(endpoint);
				await postThought(endpoint, { sessionId: 'owned', number: 1 }, owner);

				// When: one more than the server keeps live in all
				for (let request = 0; request <= 100; request++) {
					const thought = { sessionId: `one-off-${request}`, number: 1, meta: PER_REQUEST_META };
					const answer = await postThought(endpoint, thought);
					expect(answer).toMatchObject({ thought_history_length: 1 });
				}

				// Then
				expect(thinking.history.getHistory('owned')).toHaveLength(1);
				const continued = await postThought(endpoint, { sessionId: 'owned', number: 2 }, owner);
				expect(continued).toMatchObject({ thought_history_length: 2 });
			});
		});
	}
);

it('runs the initialized real stdio contract with preserved nested arguments', async () => {
	await runStdioContract();
});
