import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../context/RequestContext.js', () => ({
	getRequestId: vi.fn(() => undefined),
}));

import { ServerStopTimeoutError } from '../errors.js';
import { flushLogs, StructuredLogger } from '../logger/StructuredLogger.js';
import type { LogEntry, LogLevel } from '../logger/StructuredLogger.js';
import { NullLogger } from '../logger/NullLogger.js';
import { getRequestId } from '../context/RequestContext.js';
import { captureLogLines, type HeldWrite, holdLogLines } from './helpers/stderrLines.js';

const mockGetRequestId = vi.mocked(getRequestId);

describe('StructuredLogger', () => {
	let logger: StructuredLogger;
	let consoleSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		consoleSpy = captureLogLines();
		mockGetRequestId.mockReturnValue(undefined);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('defaults', () => {
		it('should default to info level', () => {
			logger = new StructuredLogger();
			expect(logger.getLevel()).toBe('info');
		});

		it('should accept custom level', () => {
			logger = new StructuredLogger({ level: 'debug' });
			expect(logger.getLevel()).toBe('debug');
		});

		it('should default context to SequentialThinking', () => {
			logger = new StructuredLogger();
			// Verify via output format
			logger.info('test');
			expect(consoleSpy.mock.calls[0][0]).toContain('[SequentialThinking]');
		});

		it('should accept custom context', () => {
			logger = new StructuredLogger({ context: 'MyApp' });
			logger.info('test');
			expect(consoleSpy.mock.calls[0][0]).toContain('[MyApp]');
		});

		it('should default pretty to true', () => {
			logger = new StructuredLogger();
			logger.info('test');
			// Pretty format starts with [, JSON would start with {
			expect(consoleSpy.mock.calls[0][0]).toMatch(/^\[/);
		});
	});

	describe('level filtering', () => {
		it('should only log error when level is error', () => {
			logger = new StructuredLogger({ level: 'error' });
			logger.debug('debug msg');
			logger.info('info msg');
			logger.warn('warn msg');
			logger.error('error msg');

			expect(consoleSpy).toHaveBeenCalledTimes(1);
			expect(consoleSpy.mock.calls[0][0]).toContain('error msg');
		});

		it('should log error and warn when level is warn', () => {
			logger = new StructuredLogger({ level: 'warn' });
			logger.debug('debug msg');
			logger.info('info msg');
			logger.warn('warn msg');
			logger.error('error msg');

			expect(consoleSpy).toHaveBeenCalledTimes(2);
			expect(consoleSpy.mock.calls[0][0]).toContain('warn msg');
			expect(consoleSpy.mock.calls[1][0]).toContain('error msg');
		});

		it('should log error, warn, info when level is info', () => {
			logger = new StructuredLogger({ level: 'info' });
			logger.debug('debug msg');
			logger.info('info msg');
			logger.warn('warn msg');
			logger.error('error msg');

			expect(consoleSpy).toHaveBeenCalledTimes(3);
			expect(consoleSpy.mock.calls[0][0]).toContain('info msg');
			expect(consoleSpy.mock.calls[1][0]).toContain('warn msg');
			expect(consoleSpy.mock.calls[2][0]).toContain('error msg');
		});

		it('should log all levels when level is debug', () => {
			logger = new StructuredLogger({ level: 'debug' });
			logger.debug('debug msg');
			logger.info('info msg');
			logger.warn('warn msg');
			logger.error('error msg');

			expect(consoleSpy).toHaveBeenCalledTimes(4);
		});
	});

	describe('pretty formatting', () => {
		it('should include timestamp, level, context, and message', () => {
			logger = new StructuredLogger({ level: 'debug', context: 'TestCtx' });
			logger.info('hello world');

			const output = consoleSpy.mock.calls[0][0] as string;
			expect(output).toMatch(/^\[\d{4}-\d{2}-\d{2}T/); // ISO timestamp
			expect(output).toContain('[INFO]');
			expect(output).toContain('[TestCtx]');
			expect(output).toContain('hello world');
		});

		it('should include meta as JSON when provided', () => {
			logger = new StructuredLogger({ level: 'debug' });
			logger.info('test', { key: 'value', count: 42 });

			const output = consoleSpy.mock.calls[0][0] as string;
			expect(output).toContain('"key":"value"');
			expect(output).toContain('"count":42');
		});

		it('should not include meta section when no meta', () => {
			logger = new StructuredLogger({ level: 'debug' });
			logger.info('test');

			const output = consoleSpy.mock.calls[0][0] as string;
			// Should not have trailing JSON object
			expect(output).toMatch(/test$/);
		});

		it('should include request ID when getRequestId returns value', () => {
			mockGetRequestId.mockReturnValue('req-123');
			logger = new StructuredLogger({ level: 'debug' });
			logger.info('test');

			const output = consoleSpy.mock.calls[0][0] as string;
			expect(output).toContain('[req-123]');
		});

		it('should not include request ID when getRequestId returns undefined', () => {
			mockGetRequestId.mockReturnValue(undefined);
			logger = new StructuredLogger({ level: 'debug' });
			logger.info('test');

			const output = consoleSpy.mock.calls[0][0] as string;
			expect(output).not.toContain('[undefined]');
		});
	});

	describe('JSON formatting', () => {
		it('should output valid JSON when pretty is false', () => {
			logger = new StructuredLogger({ level: 'debug', pretty: false, context: 'TestCtx' });
			logger.info('hello');

			const output = consoleSpy.mock.calls[0][0] as string;
			const parsed = JSON.parse(output);
			expect(parsed.level).toBe('info');
			expect(parsed.message).toBe('hello');
			expect(parsed.context).toBe('TestCtx');
			expect(parsed.timestamp).toBeDefined();
		});

		it('should include meta in JSON output', () => {
			logger = new StructuredLogger({ level: 'debug', pretty: false });
			logger.info('test', { foo: 'bar' });

			const output = consoleSpy.mock.calls[0][0] as string;
			const parsed = JSON.parse(output);
			expect(parsed.meta).toEqual({ foo: 'bar' });
		});

		it('should include requestId in JSON output', () => {
			mockGetRequestId.mockReturnValue('req-456');
			logger = new StructuredLogger({ level: 'debug', pretty: false });
			logger.info('test');

			const output = consoleSpy.mock.calls[0][0] as string;
			const parsed = JSON.parse(output);
			expect(parsed.requestId).toBe('req-456');
		});

		it('should omit requestId when undefined in JSON output', () => {
			mockGetRequestId.mockReturnValue(undefined);
			logger = new StructuredLogger({ level: 'debug', pretty: false });
			logger.info('test');

			const output = consoleSpy.mock.calls[0][0] as string;
			const parsed = JSON.parse(output);
			expect(parsed.requestId).toBeUndefined();
		});
	});

	describe('setLevel / getLevel', () => {
		it('should return current level with getLevel', () => {
			logger = new StructuredLogger({ level: 'warn' });
			expect(logger.getLevel()).toBe('warn');
		});

		it('should change filtering with setLevel', () => {
			logger = new StructuredLogger({ level: 'error' });
			logger.info('should not log');
			expect(consoleSpy).not.toHaveBeenCalled();

			logger.setLevel('debug');
			logger.info('should log');
			expect(consoleSpy).toHaveBeenCalledTimes(1);
		});
	});

	describe('createChild', () => {
		it('should create child with combined context', () => {
			logger = new StructuredLogger({ level: 'debug', context: 'App' });
			const child = logger.createChild('Database');

			child.info('connected');
			const output = consoleSpy.mock.calls[0][0] as string;
			expect(output).toContain('[App:Database]');
		});

		it('should inherit parent level', () => {
			logger = new StructuredLogger({ level: 'error' });
			const child = logger.createChild('Module');

			child.info('should not log');
			expect(consoleSpy).not.toHaveBeenCalled();
		});

		it('should inherit parent pretty setting', () => {
			logger = new StructuredLogger({ level: 'debug', pretty: false });
			const child = logger.createChild('Module');

			child.info('test');
			const output = consoleSpy.mock.calls[0][0] as string;
			expect(() => JSON.parse(output)).not.toThrow();
		});

		it('should support deeply nested contexts', () => {
			logger = new StructuredLogger({ level: 'debug', context: 'A' });
			const child1 = logger.createChild('B');
			const child2 = child1.createChild('C');

			child2.info('deep');
			const output = consoleSpy.mock.calls[0][0] as string;
			expect(output).toContain('[A:B:C]');
		});

		it('should not be affected by parent setLevel after creation', () => {
			logger = new StructuredLogger({ level: 'error' });
			const child = logger.createChild('Module');

			// Change parent level after child was created
			logger.setLevel('debug');

			// Child should still have error level (copied at creation)
			child.info('should not log');
			expect(consoleSpy).not.toHaveBeenCalled();
		});
	});

	describe('errors in metadata', () => {
		/** The metadata of the only line written so far, read back from either format. */
		function loggedMeta(pretty: boolean): unknown {
			expect(consoleSpy).toHaveBeenCalledTimes(1);
			const output = consoleSpy.mock.calls[0][0] as string;
			if (!pretty) return JSON.parse(output).meta;
			return JSON.parse(output.slice(output.indexOf('failed ') + 'failed '.length));
		}

		function logFailure(meta: unknown, options: { pretty?: boolean; level?: LogLevel } = {}) {
			logger = new StructuredLogger(options);
			logger.error('failed', meta as Record<string, unknown>);
			return loggedMeta(options.pretty ?? true);
		}

		it.each([true, false])('should write name, message, code and cause (pretty: %s)', (pretty) => {
			const cause = new TypeError('no space left');
			const error = Object.assign(new Error('disk full', { cause }), { code: 'ENOSPC' });

			expect(logFailure({ error }, { pretty })).toEqual({
				error: {
					name: 'Error',
					message: 'disk full',
					code: 'ENOSPC',
					cause: { name: 'TypeError', message: 'no space left' },
				},
			});
		});

		it('should leave out a code and a cause that the error does not have', () => {
			expect(logFailure({ error: new Error('disk full') })).toEqual({
				error: { name: 'Error', message: 'disk full' },
			});
		});

		it('should write errors at any depth, in arrays and as the metadata itself', () => {
			const plain = { name: 'Error', message: 'deep' };
			const deep = new Error('deep');

			expect(logFailure({ a: { b: [{ c: deep }, [deep]] }, d: deep })).toEqual({
				a: { b: [{ c: plain }, [plain]] },
				d: plain,
			});
			consoleSpy.mockClear();
			expect(logFailure(deep, { pretty: false })).toEqual(plain);
		});

		it('should write the inner errors of an AggregateError and the causes inside them', () => {
			const inner = new Error('second', { cause: { attempt: 2, reason: new Error('timeout') } });
			const error = new AggregateError([new RangeError('first'), inner], 'both failed');

			expect(logFailure({ error })).toEqual({
				error: {
					name: 'AggregateError',
					message: 'both failed',
					errors: [
						{ name: 'RangeError', message: 'first' },
						{
							name: 'Error',
							message: 'second',
							cause: { attempt: 2, reason: { name: 'Error', message: 'timeout' } },
						},
					],
				},
			});
		});

		it('should keep the other fields of an error, also when it has its own toJSON', () => {
			const error = Object.assign(new ServerStopTimeoutError('flush', 25, 3), {
				toJSON: () => 'hidden',
			});

			expect(logFailure({ error })).toMatchObject({
				error: {
					name: 'ServerStopTimeoutError',
					message: error.message,
					code: 'SERVER_STOP_TIMEOUT',
					phase: 'flush',
					timeoutMs: 25,
					pending: 3,
				},
			});
		});

		/** Every message on the way down the causes, and whatever ends the chain. */
		function causeChain(described: unknown): unknown[] {
			const chain: unknown[] = [];
			let current = described;
			while (typeof current === 'object' && current !== null) {
				chain.push(Reflect.get(current, 'message'));
				current = Reflect.get(current, 'cause');
			}
			return [...chain, current];
		}

		function linkedErrors(count: number): Error[] {
			const errors = Array.from({ length: count }, (_, index) => new Error(`cause ${index}`));
			for (const [index, error] of errors.entries()) error.cause = errors[index + 1];
			return errors;
		}

		it('should end a long chain of causes at the same depth whether or not it is a ring', () => {
			const straight = linkedErrors(50);
			const ring = linkedErrors(50);
			ring[49]!.cause = ring[0];

			const first = causeChain(Reflect.get(Object(logFailure({ error: straight[0] })), 'error'));
			consoleSpy.mockClear();
			const second = causeChain(Reflect.get(Object(logFailure({ error: ring[0] })), 'error'));

			expect(first).toEqual([...Array.from({ length: 8 }, (_, i) => `cause ${i}`), '[Truncated]']);
			expect(second).toEqual(first);
		});

		it('should end a chain of causes where an error comes back', () => {
			const [outer, inner] = linkedErrors(2);
			inner!.cause = outer;

			const described = Reflect.get(Object(logFailure({ error: outer })), 'error');

			expect(causeChain(described)).toEqual(['cause 0', 'cause 1', '[Circular]']);
		});

		it('should add stacks of errors and their causes only when the level is debug', () => {
			const error = new Error('outer', { cause: new Error('inner') });
			for (const level of ['info', 'warn', 'error'] as const) {
				expect(JSON.stringify(logFailure({ error }, { level }))).not.toContain('"stack"');
				consoleSpy.mockClear();
			}

			expect(logFailure({ error }, { level: 'debug' })).toEqual({
				error: {
					name: 'Error',
					message: 'outer',
					stack: expect.any(String),
					cause: { name: 'Error', message: 'inner', stack: expect.any(String) },
				},
			});
		});
	});

	describe('metadata that JSON cannot write', () => {
		const circular: Record<string, unknown> = { kept: 1 };
		circular.self = { list: [circular] };
		const throwingGetter = {
			kept: 1,
			get broken(): never {
				throw new Error('getter failed');
			},
		};
		const throwingToJson = {
			kept: 1,
			broken: {
				toJSON: () => {
					throw new Error('toJSON failed');
				},
			},
		};
		const unreadableError = Object.defineProperty(new Error('hidden'), 'message', {
			get: () => {
				throw new Error('message failed');
			},
		});
		const revoked = Proxy.revocable({}, {});
		revoked.revoke();

		const cases: ReadonlyArray<[string, Record<string, unknown>, Record<string, unknown>]> = [
			['circular metadata', circular, { self: { list: ['[Circular]'] } }],
			['a BigInt', { kept: 1, big: [12n] }, { big: ['[BigInt 12]'] }],
			['a throwing getter', throwingGetter, { broken: '[Unreadable]' }],
			['a throwing toJSON', throwingToJson, { broken: '[Unreadable]' }],
			[
				'an error with a throwing message',
				{ kept: 1, error: unreadableError },
				{ error: { name: 'Error', message: '[Unreadable]' } },
			],
			['a revoked proxy', { kept: 1, gone: revoked.proxy }, { gone: '[Unreadable]' }],
			[
				'a function and a symbol',
				{ kept: 1, run: () => {}, mark: Symbol('mark') },
				{ run: '[Function]', mark: '[Symbol]' },
			],
		];

		it.each(cases)(
			'should write a placeholder for %s and keep the rest',
			(_name, meta, written) => {
				for (const pretty of [true, false]) {
					consoleSpy.mockClear();
					logger = new StructuredLogger({ pretty });
					logger.warn('still logged', meta);

					const output = consoleSpy.mock.calls[0][0] as string;
					expect(output).toContain('still logged');
					expect(output).toContain(pretty ? '[WARN]' : '"level":"warn"');
					expect(output).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
					const json = pretty ? output.slice(output.indexOf('{')) : output;
					const parsed = JSON.parse(json);
					expect(pretty ? parsed : parsed.meta).toEqual({ kept: 1, ...written });
				}
			}
		);

		it('should give up on the metadata when an object graph has too many paths', () => {
			const nodes: Array<Record<string, unknown>> = Array.from({ length: 200 }, (_, id) => ({
				id,
			}));
			for (const node of nodes) node.links = [...nodes];

			logger = new StructuredLogger();
			logger.info('still logged', { nodes });

			expect(consoleSpy.mock.calls[0][0]).toMatch(/still logged$/);
		});

		it('should write the message without metadata when formatting still fails', () => {
			const meta = {
				count: Object.assign(new Number(1), {
					valueOf: () => {
						throw new Error('valueOf failed');
					},
				}),
			};

			logger = new StructuredLogger({ pretty: true });
			logger.error('pretty line', meta);
			logger = new StructuredLogger({ pretty: false });
			logger.error('json line', meta);

			expect(consoleSpy.mock.calls[0][0]).toMatch(
				/^\[[^\]]+Z\] \[ERROR\] \[SequentialThinking\] pretty line$/
			);
			expect(JSON.parse(consoleSpy.mock.calls[1][0] as string)).toEqual({
				level: 'error',
				message: 'json line',
				timestamp: expect.any(String),
				context: 'SequentialThinking',
			});
		});
	});

	describe('plain metadata', () => {
		type Pick = (limit: number) => number;

		function seededPick(seed: number): Pick {
			let state = seed;
			return (limit) => {
				state = (Math.imul(state, 1103515245) + 12345) >>> 0;
				return (state >>> 8) % limit;
			};
		}

		const KEYS = ['b', 'a', '10', '2', '', 'ключ', '"quoted"', 'toString', '__proto__'];
		const TEXTS = ['', 'plain', '"\\\n\t\u0000\u2028', '\ud800', '思考 🧠', '[Circular]'];
		const NUMBERS = [0, -0, 1, -17, 0.1, 1e21, 5e-324, Number.NaN, Number.POSITIVE_INFINITY];

		function plainScalar(pick: Pick): unknown {
			const scalars = [
				null,
				undefined,
				pick(2) === 0,
				NUMBERS[pick(NUMBERS.length)],
				TEXTS[pick(TEXTS.length)],
				new Date(pick(2 ** 24) * 1000),
				new Date(Number.NaN),
			];
			return scalars[pick(scalars.length)];
		}

		/** `seen` holds finished values, so one object can appear in several places without a cycle. */
		function plainValue(pick: Pick, depth: number, seen: unknown[]): unknown {
			const kind = depth === 0 ? 0 : pick(5);
			if (kind === 0) return plainScalar(pick);
			if (kind === 1 && seen.length > 0) return seen[pick(seen.length)];
			const size = pick(5);
			const items = Array.from({ length: size }, () => plainValue(pick, depth - 1, seen));
			let value: unknown;
			if (kind === 2) value = items;
			else if (kind === 3) value = { toJSON: (key: string) => ({ key, items }) };
			else value = Object.fromEntries(items.map((item) => [KEYS[pick(KEYS.length)], item]));
			seen.push(value);
			return value;
		}

		/** The formatter as it was before errors were written in full. */
		function formatBefore(entry: LogEntry, pretty: boolean): string {
			if (!pretty) return JSON.stringify(entry);
			const meta = entry.meta ? ` ${JSON.stringify(entry.meta)}` : '';
			const request = entry.requestId ? ` [${entry.requestId}]` : '';
			return `[${entry.timestamp}] [${entry.level.toUpperCase()}] [${entry.context}]${request} ${entry.message}${meta}`;
		}

		it.each([1, 2, 3, 4])('should be written byte for byte as before (seed %i)', (seed) => {
			vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 18) });
			try {
				const pick = seededPick(seed);
				for (let round = 0; round < 500; round += 1) {
					const meta = plainValue(pick, 5, []) as Record<string, unknown>;
					const requestId = pick(2) === 0 ? 'req-1' : undefined;
					mockGetRequestId.mockReturnValue(requestId);
					for (const pretty of [true, false]) {
						consoleSpy.mockClear();
						new StructuredLogger({ context: 'Plain', pretty }).info('message', meta);
						const entry: LogEntry = {
							level: 'info',
							message: 'message',
							timestamp: new Date().toISOString(),
							context: 'Plain',
							meta,
							...(requestId ? { requestId } : {}),
						};
						expect(consoleSpy.mock.calls).toEqual([[formatBefore(entry, pretty)]]);
					}
				}
			} finally {
				vi.useRealTimers();
			}
		});

		it.each([
			['deeper', () => Array.from({ length: 1000 }).reduce((inner) => ({ inner }), 'end')],
			['larger', () => Array.from({ length: 100_001 }, (_, index) => index)],
		])('should be written as before when it is %s than the logger copies', (_name, build) => {
			const meta = { value: build() };

			logger = new StructuredLogger({ pretty: false });
			logger.info('message', meta);

			const output = consoleSpy.mock.calls[0][0] as string;
			expect(output.slice(output.indexOf(',"meta":'))).toBe(`,"meta":${JSON.stringify(meta)}}`);
		});
	});
});

describe('a stderr that nobody reads', () => {
	const LIMIT_BYTES = 1024 * 1024;
	let held: HeldWrite[];
	let logger: StructuredLogger;

	beforeEach(() => {
		mockGetRequestId.mockReturnValue(undefined);
		held = holdLogLines();
		logger = new StructuredLogger({ level: 'debug', pretty: false });
	});

	afterEach(() => {
		readEverything();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	/** Reads one line after the other, including the ones that reading itself sets free. */
	function readEverything(): string[] {
		const lines: string[] = [];
		for (let next = held.shift(); next; next = held.shift()) {
			lines.push(next.text);
			next.written();
		}
		return lines;
	}

	const heldBytes = () => held.reduce((sum, { text }) => sum + Buffer.byteLength(text), 0);
	const messagesOf = (lines: string[]) => lines.map((line) => JSON.parse(line).message);

	it('should drop lines over the limit, then log how many before the next line', () => {
		const stdout = vi.spyOn(process.stdout, 'write');
		const filler = 'x'.repeat(1000);
		for (let index = 0; index < 3000; index++) logger.info(`line ${index}`, { filler });
		const kept = held.length;

		expect(kept).toBeGreaterThan(500);
		expect(kept).toBeLessThan(3000);
		expect(heldBytes()).toBeLessThanOrEqual(LIMIT_BYTES);
		expect(heldBytes()).toBeGreaterThan(LIMIT_BYTES - 2000);

		const drained = readEverything();
		logger.info('after the gap');
		const lines = [...drained, ...readEverything()].map((line) => JSON.parse(line));

		expect(lines.map(({ message }) => message)).toEqual([
			...Array.from({ length: kept }, (_, index) => `line ${index}`),
			'Log lines were dropped because they did not fit in the stderr buffer',
			'after the gap',
		]);
		expect(lines[kept]).toMatchObject({ level: 'warn', meta: { dropped: 3000 - kept } });
		expect(stdout).not.toHaveBeenCalled();
	});

	it('should measure the limit in bytes, not in characters', () => {
		const filler = '\u20ac'.repeat(10_000);
		for (let index = 0; index < 200; index++) logger.debug(`line ${index}`, { filler });

		expect(heldBytes()).toBeLessThanOrEqual(LIMIT_BYTES);
		expect(held.length).toBeLessThan(36);
	});

	it('should drop every line inside a gap, also one that would fit', () => {
		const filler = 'x'.repeat(100_000);
		for (let index = 0; index < 20; index++) logger.info(`long ${index}`, { filler });
		const kept = held.length;
		logger.info('short');

		const messages = messagesOf(readEverything());

		expect(messages).not.toContain('short');
		expect(messages).toHaveLength(kept + 1);
	});

	it('should count the lines of every gap from zero', () => {
		const filler = 'x'.repeat(100_000);
		const droppedIn = (count: number): number => {
			for (let index = 0; index < count; index++) logger.info('long', { filler });
			const lines = readEverything().map((line) => JSON.parse(line));
			return lines.at(-1).meta.dropped;
		};

		expect(droppedIn(20)).toBe(10);
		expect(droppedIn(13)).toBe(3);
	});

	it('should drop a line that is larger than the limit and say so at once', () => {
		logger.info('huge', { filler: 'x'.repeat(LIMIT_BYTES) });
		logger.info('next');

		expect(messagesOf(readEverything())).toEqual([
			'Log lines were dropped because they did not fit in the stderr buffer',
			'next',
		]);
	});

	it('should write the count in the format and at the level of the logger that lost lines', () => {
		const pretty = new StructuredLogger({ level: 'error', context: 'Quiet' });
		pretty.error('huge', { filler: 'x'.repeat(LIMIT_BYTES) });

		expect(readEverything()).toEqual([
			expect.stringMatching(
				/^\[\S+\] \[ERROR\] \[Quiet\] Log lines were dropped because they did not fit in the stderr buffer \{"dropped":1\}\n$/
			),
		]);
	});

	it('should go on after the reader closed its end', () => {
		const closed = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
		const filler = 'x'.repeat(100_000);
		for (let round = 0; round < 3; round++) {
			for (let index = 0; index < 10; index++) logger.info('lost', { filler });
			expect(held).toHaveLength(10);
			for (const { written } of held.splice(0)) written(closed);
			expect(process.stderr.emit('error', closed)).toBe(true);
		}
	});

	it('should resolve a flush when the last line went out', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		let flushed = false;
		logger.info('first');
		logger.info('second');
		const flush = flushLogs(1000).then(() => (flushed = true));

		held.shift()?.written();
		await vi.advanceTimersByTimeAsync(999);
		expect(flushed).toBe(false);

		held.shift()?.written();
		await flush;
		expect(vi.getTimerCount()).toBe(0);
	});

	it('should end a flush after its timeout when nobody reads', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		let flushed = false;
		logger.info('unread');
		void flushLogs(1000).then(() => (flushed = true));

		await vi.advanceTimersByTimeAsync(999);
		expect(flushed).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(flushed).toBe(true);
	});

	it('should not wait when no line is held', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		await flushLogs(1000);
		expect(vi.getTimerCount()).toBe(0);
	});
});
describe('NullLogger', () => {
	let nullLogger: NullLogger;
	let consoleSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		consoleSpy = captureLogLines();
		nullLogger = new NullLogger();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('should not output for debug', () => {
		nullLogger.debug('msg');
		expect(consoleSpy).not.toHaveBeenCalled();
	});

	it('should not output for info', () => {
		nullLogger.info('msg');
		expect(consoleSpy).not.toHaveBeenCalled();
	});

	it('should not output for warn', () => {
		nullLogger.warn('msg');
		expect(consoleSpy).not.toHaveBeenCalled();
	});

	it('should not output for error', () => {
		nullLogger.error('msg');
		expect(consoleSpy).not.toHaveBeenCalled();
	});

	it('should not output with meta', () => {
		nullLogger.info('msg', { key: 'value' });
		expect(consoleSpy).not.toHaveBeenCalled();
	});

	it('should default to error level', () => {
		expect(nullLogger.getLevel()).toBe('error');
	});

	it('should support setLevel and getLevel', () => {
		nullLogger.setLevel('debug');
		expect(nullLogger.getLevel()).toBe('debug');
		nullLogger.setLevel('warn');
		expect(nullLogger.getLevel()).toBe('warn');
	});

	it('should return NullLogger from createChild', () => {
		const child = nullLogger.createChild('Module');
		expect(child).toBeInstanceOf(NullLogger);
	});

	it('should not output from child logger', () => {
		const child = nullLogger.createChild('Module');
		child.info('msg');
		expect(consoleSpy).not.toHaveBeenCalled();
	});
});
