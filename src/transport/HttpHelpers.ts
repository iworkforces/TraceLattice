/**
 * Shared HTTP helper utilities for MCP transport implementations.
 *
 * Centralizes JSON-RPC response formatting, request body reading,
 * and common HTTP response patterns to eliminate duplication across
 * HttpTransport and StreamableHttpTransport.
 *
 * @module transport/HttpHelpers
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import type { McpServer } from 'tmcp';
import { safeParse } from 'valibot';
import { JsonRpcRequestSchema } from '../schema.js';

export class RequestBodyAbortedError extends Error {
	override readonly name = 'RequestBodyAbortedError';
}

/**
 * Send a JSON-RPC 2.0 error response.
 *
 * Standardizes error response formatting across all transport implementations.
 * All JSON-RPC errors use the standard `{ jsonrpc, id, error }` shape.
 *
 * @param res - The server response to write to
 * @param statusCode - HTTP status code (e.g. 400, 403, 429, 500)
 * @param code - JSON-RPC error code (e.g. -32700, -32600, -32603)
 * @param message - Human-readable error message
 * @param id - Optional JSON-RPC request ID (defaults to null)
 * @param data - Optional additional error data
 */
export function sendJsonRpcError(
	res: ServerResponse,
	statusCode: number,
	code: number,
	message: string,
	id: string | number | null = null,
	data?: unknown
): void {
	const body: Record<string, unknown> = {
		jsonrpc: '2.0',
		id,
		error: { code, message },
	};
	if (data !== undefined) {
		(body.error as Record<string, unknown>).data = data;
	}
	res.writeHead(statusCode, { 'Content-Type': 'application/json' });
	res.end(JSON.stringify(body));
}

/**
 * Send a JSON-RPC 2.0 success response.
 *
 * @param res - The server response to write to
 * @param response - The JSON-RPC response object to send
 * @param statusCode - HTTP status code (default: 200)
 * @param headers - Optional additional response headers
 */
export function sendJsonRpcResponse(
	res: ServerResponse,
	response: unknown,
	statusCode: number = 200,
	headers: Record<string, string> = {}
): void {
	const defaultHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
	res.writeHead(statusCode, { ...defaultHeaders, ...headers });
	res.end(JSON.stringify(response));
}

/**
 * Send a CORS preflight (OPTIONS) response.
 *
 * @param res - The server response to write to
 * @param extraAllowHeaders - Optional extra Access-Control-Allow-Headers values
 */
export function sendCorsPreflight(res: ServerResponse, extraAllowHeaders?: string[]): void {
	if (extraAllowHeaders && extraAllowHeaders.length > 0) {
		res.setHeader('Access-Control-Allow-Headers', `Content-Type, ${extraAllowHeaders.join(', ')}`);
	}
	res.writeHead(204);
	res.end();
}

/**
 * Read the full request body with optional size limit enforcement.
 *
 * Streams the request body chunks, tracking total size.
 * If the body exceeds `maxBodySize`, reading stops and `null` is returned
 * to indicate the payload is too large.
 *
 * @param req - The incoming HTTP request
 * @param maxBodySize - Maximum allowed body size in bytes (0 = unlimited)
 * @returns The body string, or `null` if the body exceeded the size limit
 */
export async function readRequestBody(
	req: IncomingMessage,
	maxBodySize: number,
	signal?: AbortSignal
): Promise<string | null> {
	return new Promise((resolve, reject) => {
		let body = '';
		let bodySize = 0;
		let settled = false;
		const decoder = new StringDecoder('utf8');

		const cleanup = (): void => {
			req.off('data', onData);
			req.off('end', onEnd);
			req.off('aborted', onAborted);
			req.off('close', onAborted);
			req.off('error', onError);
			signal?.removeEventListener('abort', onAborted);
		};
		const onData = (chunk: Buffer | string): void => {
			if (settled) return;
			const chunkSize = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
			bodySize += chunkSize;
			if (maxBodySize > 0 && bodySize > maxBodySize) {
				settled = true;
				cleanup();
				req.resume();
				resolve(null);
				return;
			}
			body += typeof chunk === 'string' ? chunk : decoder.write(chunk);
		};
		const onEnd = (): void => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(body + decoder.end());
		};
		const onAborted = (): void => {
			if (settled) return;
			settled = true;
			cleanup();
			req.resume();
			reject(new RequestBodyAbortedError());
		};
		const onError = (error: Error): void => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};

		req.on('data', onData);
		req.once('end', onEnd);
		req.once('aborted', onAborted);
		req.once('close', onAborted);
		req.once('error', onError);
		signal?.addEventListener('abort', onAborted, { once: true });
		if (signal?.aborted) onAborted();
	});
}

/** Longest string id copied into an error answer. */
export const MAX_ECHOED_ID_LENGTH = 256;

/** One wrong field of an invalid request, described without quoting anything it contained. */
export type InvalidRequestProblem = {
	/** Envelope field name, or `''` when the whole body is wrong. */
	readonly path: string;
	readonly reason: string;
};

/** What a transport answers, with HTTP status 200, for a body that is no JSON-RPC request. */
export type JsonRpcBodyError = {
	readonly kind: 'parse_error' | 'validation';
	readonly code: number;
	readonly message: string;
	readonly id: string | number | null;
	readonly data?: readonly InvalidRequestProblem[];
};

/** A client message that names a method: a request, or a notification when it has no id. */
export type JsonRpcRequestMessage = Extract<
	Parameters<McpServer['receive']>[0],
	{ readonly method: string }
>;

export type JsonRpcBodyResult =
	| { readonly success: true; readonly request: JsonRpcRequestMessage }
	| { readonly success: false; readonly error: JsonRpcBodyError };

/**
 * The id an error answer may carry: the request's own number or short string, otherwise `null`.
 *
 * @param request - Parsed JSON body, valid or not
 */
export function echoableRequestId(request: unknown): string | number | null {
	if (typeof request !== 'object' || request === null || !('id' in request)) return null;
	const { id } = request;
	if (typeof id === 'number') return id;
	return typeof id === 'string' && id.length <= MAX_ECHOED_ID_LENGTH ? id : null;
}

function jsonTypeOf(value: unknown): string {
	if (value === null) return 'null';
	return Array.isArray(value) ? 'array' : typeof value;
}

/**
 * Describe an invalid request, whatever its size, in at most one problem per envelope field.
 *
 * Each field stops at its first issue, so issues never pile up with the size of the request. Paths
 * and expectations come from the schema: Valibot's own messages and paths would quote the request.
 */
function describeInvalidRequest(rawBody: unknown): readonly InvalidRequestProblem[] {
	if (typeof rawBody !== 'object' || rawBody === null) {
		return [{ path: '', reason: `Expected an object but received ${jsonTypeOf(rawBody)}` }];
	}
	const problems: InvalidRequestProblem[] = [];
	for (const [path, schema] of Object.entries(JsonRpcRequestSchema.entries)) {
		const value: unknown = Reflect.get(rawBody, path);
		const issue = safeParse(schema, value, { abortEarly: true }).issues?.[0];
		if (issue) {
			const reason = `Invalid ${issue.type}: Expected ${issue.expected} but received ${jsonTypeOf(value)}`;
			problems.push({ path, reason });
		}
	}
	return problems;
}

/**
 * Parse a request body as one JSON-RPC request.
 *
 * The error has a small fixed upper bound in size and contains nothing the client sent except a
 * valid id.
 *
 * @param body - Raw request body
 */
export function parseJsonRpcBody(body: string): JsonRpcBodyResult {
	let rawBody: unknown;
	try {
		rawBody = JSON.parse(body) as unknown;
	} catch {
		return {
			success: false,
			error: { kind: 'parse_error', code: -32700, message: 'Parse error', id: null },
		};
	}
	const parsed = safeParse(JsonRpcRequestSchema, rawBody, { abortEarly: true });
	if (parsed.success) {
		return { success: true, request: parsed.output as JsonRpcRequestMessage };
	}
	return {
		success: false,
		error: {
			kind: 'validation',
			code: -32600,
			message: 'Invalid Request',
			id: echoableRequestId(rawBody),
			data: describeInvalidRequest(rawBody),
		},
	};
}
