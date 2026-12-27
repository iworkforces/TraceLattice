import { request, Server } from 'node:http';
import { McpServer } from 'tmcp';
import { ValibotJsonSchemaAdapter } from '@tmcp/adapter-valibot';
import * as v from 'valibot';
import { createServer, type ToolAwareSequentialThinkingServer } from '../../lib.js';
import { SequentialThinkingSchema } from '../../schema.js';
import type { HttpTransport } from '../../transport/HttpTransport.js';
import type { StreamableHttpTransport } from '../../transport/StreamableHttpTransport.js';
import { cleanServerOptions } from '../helpers/factories.js';

export type RequestId = string | number | null;

export type JsonRpcRequest = {
	readonly jsonrpc: string;
	readonly method?: string;
	readonly id?: RequestId | boolean | readonly unknown[] | Readonly<Record<string, unknown>>;
	readonly params?: unknown;
	readonly extensionField?: unknown;
};

export type NetworkTransport = HttpTransport | StreamableHttpTransport;

export type WireResponse = {
	readonly status: number;
	readonly headers: Headers;
	readonly text: string;
	readonly body: JsonRpcResponse | undefined;
};

const JsonRpcResponseSchema = v.object({
	jsonrpc: v.literal('2.0'),
	id: v.union([v.string(), v.number(), v.null()]),
	result: v.optional(v.unknown()),
	error: v.optional(
		v.object({
			code: v.number(),
			message: v.string(),
			data: v.optional(v.unknown()),
		})
	),
});

export type JsonRpcResponse = v.InferOutput<typeof JsonRpcResponseSchema>;

export const EchoInputSchema = v.object({
	value: v.string(),
	nested: v.object({
		enabled: v.boolean(),
		values: v.array(v.union([v.number(), v.string(), v.null()])),
	}),
});

export type EchoInput = v.InferOutput<typeof EchoInputSchema>;

export const ECHO_INPUT: EchoInput = {
	value: 'preserved',
	nested: {
		enabled: true,
		values: [1, 'two', null],
	},
};

export const INITIALIZE_PARAMS = {
	protocolVersion: '2025-03-26',
	capabilities: {},
	clientInfo: { name: 'transport-contract-test', version: '1.0.0' },
} as const;

/** `params._meta` of a request that carries its whole protocol context and needs no session. */
export const PER_REQUEST_META = {
	'io.modelcontextprotocol/protocolVersion': '2026-07-28',
	'io.modelcontextprotocol/clientCapabilities': {},
} as const;

export const ToolListResultSchema = v.object({
	tools: v.array(v.object({ name: v.string() })),
});

export const ToolCallResultSchema = v.object({
	isError: v.optional(v.boolean()),
	content: v.array(v.object({ type: v.literal('text'), text: v.string() })),
});

export const EchoObservationSchema = v.object({
	callCount: v.number(),
	input: EchoInputSchema,
});

export class ProtocolFixtureError extends Error {
	override readonly name = 'ProtocolFixtureError';
}

export function createProtocolServer(): {
	readonly server: McpServer;
	readonly calls: EchoInput[];
} {
	const calls: EchoInput[] = [];
	const server = new McpServer(
		{ name: 'transport-contract', version: '1.0.0' },
		{
			adapter: new ValibotJsonSchemaAdapter(),
			capabilities: { tools: { listChanged: true } },
		}
	);

	server.tool(
		{
			name: 'echo',
			description: 'Echo structured protocol input',
			schema: EchoInputSchema,
		},
		async (input) => {
			calls.push(input);
			return {
				content: [
					{
						type: 'text',
						text: JSON.stringify({ callCount: calls.length, input }),
					},
				],
			};
		}
	);

	return { server, calls };
}

/** The thought tool on a real server, registered the way the CLI registers it. */
export async function createThoughtProtocolServer(): Promise<{
	readonly server: McpServer;
	readonly thinking: ToolAwareSequentialThinkingServer;
}> {
	const thinking = await createServer({ ...cleanServerOptions(), loadFromPersistence: false });
	const server = new McpServer(
		{ name: 'thought-contract', version: '1.0.0' },
		{
			adapter: new ValibotJsonSchemaAdapter(),
			capabilities: { tools: { listChanged: true } },
		}
	);
	server.tool(
		{
			name: 'sequentialthinking_tools',
			description: 'Record one thought',
			schema: SequentialThinkingSchema,
		},
		async (input) => thinking.processThought(input)
	);
	return { server, thinking };
}

export type ThoughtCall = {
	readonly sessionId: string;
	readonly number: number;
	readonly resetState?: boolean;
	readonly meta?: Readonly<Record<string, unknown>>;
};

/** Sends one thought and returns the tool result's JSON payload. */
export async function postThought(
	url: string,
	call: ThoughtCall,
	headers: Readonly<Record<string, string>> = {}
): Promise<Record<string, unknown>> {
	const response = await postJson(
		url,
		{
			jsonrpc: '2.0',
			id: call.number,
			method: 'tools/call',
			params: {
				name: 'sequentialthinking_tools',
				arguments: {
					thought: `Thought ${call.number}`,
					thought_number: call.number,
					total_thoughts: 3,
					next_thought_needed: true,
					session_id: call.sessionId,
					...(call.resetState === undefined ? {} : { reset_state: call.resetState }),
				},
				...(call.meta === undefined ? {} : { _meta: call.meta }),
			},
		},
		headers
	);
	const result = v.parse(ToolCallResultSchema, response.body?.result);
	return v.parse(v.record(v.string(), v.unknown()), JSON.parse(result.content[0]?.text ?? ''));
}

export function getListeningPort(transport: NetworkTransport): number {
	const server: unknown = Reflect.get(transport, '_server');
	if (!(server instanceof Server)) {
		throw new ProtocolFixtureError('Transport server is not initialized');
	}
	const address = server.address();
	if (address === null || typeof address === 'string') {
		throw new ProtocolFixtureError('Transport server has no TCP address');
	}
	return address.port;
}

export async function postJson(
	url: string,
	request: JsonRpcRequest,
	headers: Readonly<Record<string, string>> = {}
): Promise<WireResponse> {
	const response = await fetch(url, {
		method: 'POST',
		headers: { 'content-type': 'application/json', ...headers },
		body: JSON.stringify(request),
		signal: AbortSignal.timeout(5_000),
	});
	const text = await response.text();
	return {
		status: response.status,
		headers: response.headers,
		text,
		body: text.length === 0 ? undefined : parseJsonRpcResponse(text),
	};
}

export async function postJsonChunks(
	url: string,
	chunks: readonly Buffer[],
	headers: Readonly<Record<string, string>> = {}
): Promise<WireResponse> {
	const target = new URL(url);
	return new Promise((resolve, reject) => {
		const clientRequest = request(
			{
				hostname: target.hostname,
				port: Number(target.port),
				path: target.pathname,
				method: 'POST',
				headers: { 'content-type': 'application/json', ...headers },
			},
			(response) => {
				const responseChunks: Buffer[] = [];
				response.on('data', (chunk: Buffer) => {
					responseChunks.push(chunk);
				});
				response.once('end', () => {
					const text = Buffer.concat(responseChunks).toString('utf8');
					resolve({
						status: response.statusCode ?? 0,
						headers: new Headers(response.headers as Record<string, string>),
						text,
						body: text.length === 0 ? undefined : parseJsonRpcResponse(text),
					});
				});
			}
		);
		clientRequest.once('error', reject);
		void (async () => {
			for (const [index, chunk] of chunks.entries()) {
				if (index > 0) await new Promise<void>((next) => setImmediate(next));
				clientRequest.write(chunk);
			}
			clientRequest.end();
		})().catch(reject);
	});
}

export function parseJsonRpcResponse(text: string): JsonRpcResponse {
	return v.parse(JsonRpcResponseSchema, JSON.parse(text));
}
