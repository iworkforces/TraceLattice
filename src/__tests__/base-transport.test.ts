import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { BaseTransport, type TransportOptions } from '../transport/BaseTransport.js';
import { useFakeTimers, useRealTimers, advanceTime } from './helpers/timers.js';

/**
 * Concrete subclass exposing protected methods for testing.
 */
class TestableTransport extends BaseTransport {
	private _clientCount = 0;

	constructor(options?: TransportOptions) {
		super(options);
	}

	// Expose protected methods
	override validateSessionId(sessionId: string): boolean {
		return super.validateSessionId(sessionId);
	}

	override validateCorsOrigin(req: IncomingMessage): boolean {
		return super.validateCorsOrigin(req);
	}

	override checkRateLimit(ip: string): boolean {
		return super.checkRateLimit(ip);
	}

	override validateHostHeader(req: IncomingMessage): boolean {
		return super.validateHostHeader(req);
	}

	override getClientIp(req: IncomingMessage): string {
		return super.getClientIp(req);
	}

	async connect(): Promise<void> {}
	async stop(): Promise<void> {
		this._stopRateLimitCleanup();
	}
	get clientCount(): number {
		return this._clientCount;
	}
}

function createMockRequest(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
	return Object.assign(new EventEmitter(), {
		headers: {},
		method: 'GET',
		url: '/',
		...overrides,
	}) as unknown as IncomingMessage;
}

describe('BaseTransport', () => {
	let transport: TestableTransport;

	afterEach(() => {
		useRealTimers();
	});

	describe('validateSessionId', () => {
		beforeEach(() => {
			transport = new TestableTransport();
		});

		it('should accept valid alphanumeric session IDs', () => {
			expect(transport.validateSessionId('abc123')).toBe(true);
			expect(transport.validateSessionId('session-1')).toBe(true);
			expect(transport.validateSessionId('my_session')).toBe(true);
		});

		it('should reject session IDs exceeding max length (100)', () => {
			const longId = 'a'.repeat(101);
			expect(transport.validateSessionId(longId)).toBe(false);
		});

		it('should accept session IDs at exactly max length (100)', () => {
			const maxId = 'a'.repeat(100);
			expect(transport.validateSessionId(maxId)).toBe(true);
		});

		it('should reject session IDs with special characters', () => {
			expect(transport.validateSessionId('session.id')).toBe(false);
			expect(transport.validateSessionId('session id')).toBe(false);
			expect(transport.validateSessionId('session/id')).toBe(false);
			expect(transport.validateSessionId('session@id')).toBe(false);
		});

		it('should reject empty session IDs', () => {
			expect(transport.validateSessionId('')).toBe(false);
		});
	});

	describe('validateCorsOrigin', () => {
		it('should accept any origin when corsOrigin is wildcard', () => {
			transport = new TestableTransport({ corsOrigin: '*' });
			const req = createMockRequest({ headers: { origin: 'https://evil.com' } });
			expect(transport.validateCorsOrigin(req)).toBe(true);
		});

		it('should return true when no origin header is present', () => {
			transport = new TestableTransport({ corsOrigin: 'https://example.com' });
			const req = createMockRequest({ headers: {} });
			expect(transport.validateCorsOrigin(req)).toBe(true);
		});

		it('should accept exact origin match', () => {
			transport = new TestableTransport({ corsOrigin: 'https://example.com' });
			const req = createMockRequest({ headers: { origin: 'https://example.com' } });
			expect(transport.validateCorsOrigin(req)).toBe(true);
		});

		it('should reject non-matching origin', () => {
			transport = new TestableTransport({ corsOrigin: 'https://example.com' });
			const req = createMockRequest({ headers: { origin: 'https://evil.com' } });
			expect(transport.validateCorsOrigin(req)).toBe(false);
		});

		it('should match wildcard subdomain pattern correctly', () => {
			transport = new TestableTransport({ corsOrigin: 'https://*.example.com' });

			const goodReq = createMockRequest({ headers: { origin: 'https://sub.example.com' } });
			expect(transport.validateCorsOrigin(goodReq)).toBe(true);

			const badReq = createMockRequest({
				headers: { origin: 'https://evil.example.com.attacker.com' },
			});
			expect(transport.validateCorsOrigin(badReq)).toBe(false);
		});

		it('should be case-sensitive for origin matching', () => {
			transport = new TestableTransport({ corsOrigin: 'https://Example.com' });
			const req = createMockRequest({ headers: { origin: 'https://example.com' } });
			expect(transport.validateCorsOrigin(req)).toBe(false);
		});

		it('should handle wildcard at start of origin', () => {
			transport = new TestableTransport({ corsOrigin: '*.example.com' });

			const goodReq = createMockRequest({ headers: { origin: 'sub.example.com' } });
			expect(transport.validateCorsOrigin(goodReq)).toBe(true);

			const badReq = createMockRequest({ headers: { origin: 'evil.com' } });
			expect(transport.validateCorsOrigin(badReq)).toBe(false);
		});
	});

	describe('checkRateLimit', () => {
		it('should allow requests under the limit', () => {
			transport = new TestableTransport({ maxRequestsPerMinute: 5, enableRateLimit: true });

			for (let i = 0; i < 5; i++) {
				expect(transport.checkRateLimit('1.2.3.4')).toBe(false);
			}
			expect(transport.checkRateLimit('1.2.3.4')).toBe(true);
		});

		it('should isolate rate limits between different IPs', () => {
			transport = new TestableTransport({ maxRequestsPerMinute: 1, enableRateLimit: true });

			expect(transport.checkRateLimit('1.1.1.1')).toBe(false);
			expect(transport.checkRateLimit('1.1.1.1')).toBe(true);

			expect(transport.checkRateLimit('2.2.2.2')).toBe(false);
		});

		it('should reset rate limit after window expires', () => {
			useFakeTimers();

			transport = new TestableTransport({ maxRequestsPerMinute: 1, enableRateLimit: true });

			expect(transport.checkRateLimit('1.1.1.1')).toBe(false);
			expect(transport.checkRateLimit('1.1.1.1')).toBe(true);

			advanceTime(61_000);

			expect(transport.checkRateLimit('1.1.1.1')).toBe(false);
		});

		it('should not rate limit when disabled', () => {
			transport = new TestableTransport({ enableRateLimit: false });

			for (let i = 0; i < 200; i++) {
				expect(transport.checkRateLimit('1.1.1.1')).toBe(false);
			}
		});
	});

	describe('checkRateLimit cost', () => {
		/** A map that counts every entry a caller looks up, changes, removes or iterates over. */
		class CountingMap<K, V> extends Map<K, V> {
			touched = 0;

			override get(key: K): V | undefined {
				this.touched++;
				return super.get(key);
			}
			override has(key: K): boolean {
				this.touched++;
				return super.has(key);
			}
			override set(key: K, value: V): this {
				this.touched++;
				return super.set(key, value);
			}
			override delete(key: K): boolean {
				this.touched++;
				return super.delete(key);
			}
			override *entries(): MapIterator<[K, V]> {
				for (const entry of super.entries()) {
					this.touched++;
					yield entry;
				}
			}
			override *keys(): MapIterator<K> {
				for (const [key] of this.entries()) yield key;
			}
			override *values(): MapIterator<V> {
				for (const [, value] of this.entries()) yield value;
			}
			override [Symbol.iterator](): MapIterator<[K, V]> {
				return this.entries();
			}
		}

		/** Counts in every map the transport keeps; all of them belong to the rate limiter. */
		class CountingTransport extends TestableTransport {
			private readonly _tables: CountingMap<unknown, unknown>[] = [];

			constructor(options: TransportOptions) {
				super(options);
				for (const [name, value] of Object.entries(this)) {
					if (!(value instanceof Map)) continue;
					const table = new CountingMap();
					this._tables.push(table);
					Reflect.set(this, name, table);
				}
			}

			/** Entries inspected by one check. */
			costOf(ip: string): number {
				for (const table of this._tables) table.touched = 0;
				this.checkRateLimit(ip);
				return this._tables.reduce((touched, table) => touched + table.touched, 0);
			}
		}

		function costsWithClients(clients: number): Record<string, number> {
			const counting = new CountingTransport({ maxRequestsPerMinute: 2 });
			transport = counting;
			counting.checkRateLimit('blocked');
			counting.checkRateLimit('blocked');
			for (let client = 0; client < clients; client++) counting.checkRateLimit(`client-${client}`);
			return {
				blocked: counting.costOf('blocked'),
				known: counting.costOf(`client-${clients - 1}`),
				unseen: counting.costOf('unseen'),
				unseenAgain: counting.costOf('unseen-2'),
			};
		}

		afterEach(async () => {
			await transport.stop();
		});

		it('inspects as many entries with 9,000 stored clients as with 10', () => {
			useFakeTimers();
			const few = costsWithClients(10);

			expect(costsWithClients(9_000)).toEqual(few);
			expect(Math.min(...Object.values(few))).toBeGreaterThan(0);
			expect(Math.max(...Object.values(few))).toBeLessThanOrEqual(8);
		});

		it('inspects a constant number of entries while the table is full', () => {
			useFakeTimers();
			const full = costsWithClients(10_000);

			expect(costsWithClients(30_000)).toEqual(full);
			expect(Math.max(...Object.values(full))).toBeLessThanOrEqual(8);
		});
	});

	describe('validateHostHeader', () => {
		it('should return true when no host header is present', () => {
			transport = new TestableTransport();
			const req = createMockRequest({ headers: {} });
			expect(transport.validateHostHeader(req)).toBe(true);
		});

		it('should allow localhost by default', () => {
			transport = new TestableTransport({ host: '127.0.0.1' });
			const req = createMockRequest({ headers: { host: 'localhost' } });
			expect(transport.validateHostHeader(req)).toBe(true);
		});

		it('should reject non-allowed hosts', () => {
			transport = new TestableTransport({ allowedHosts: ['myapp.com'] });
			const req = createMockRequest({ headers: { host: 'evil.com' } });
			expect(transport.validateHostHeader(req)).toBe(false);
		});

		it('should allow explicitly configured hosts', () => {
			transport = new TestableTransport({ allowedHosts: ['myapp.com'] });
			const req = createMockRequest({ headers: { host: 'myapp.com' } });
			expect(transport.validateHostHeader(req)).toBe(true);
		});

		it('should strip port from host header before validation', () => {
			transport = new TestableTransport({ allowedHosts: ['myapp.com'] });
			const req = createMockRequest({ headers: { host: 'myapp.com:8080' } });
			expect(transport.validateHostHeader(req)).toBe(true);
		});
	});

	describe('getClientIp', () => {
		const SOCKET_ADDRESS = '10.0.0.1';

		function requestFrom(remoteAddress: string | undefined, forwardedFor?: string) {
			return createMockRequest({
				headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor },
				socket: { remoteAddress } as unknown as IncomingMessage['socket'],
			});
		}

		afterEach(() => transport.stop());

		it('should use the address of the connection and ignore X-Forwarded-For by default', () => {
			transport = new TestableTransport();
			expect(transport.getClientIp(requestFrom(SOCKET_ADDRESS))).toBe(SOCKET_ADDRESS);
			expect(transport.getClientIp(requestFrom(SOCKET_ADDRESS, '1.2.3.4'))).toBe(SOCKET_ADDRESS);
		});

		it('should return "unknown" when no IP is available', () => {
			transport = new TestableTransport();
			expect(transport.getClientIp(requestFrom(undefined))).toBe('unknown');
		});

		it.each([
			{ trustProxyHops: 1, forwardedFor: '1.2.3.4', client: '1.2.3.4' },
			{ trustProxyHops: 1, forwardedFor: '6.6.6.6, 1.2.3.4', client: '1.2.3.4' },
			{ trustProxyHops: 2, forwardedFor: '6.6.6.6, 1.2.3.4 ,5.6.7.8', client: '1.2.3.4' },
			{ trustProxyHops: 1, forwardedFor: '2001:db8::7', client: '2001:db8::7' },
		])(
			'should trust $trustProxyHops hops of "$forwardedFor"',
			({ trustProxyHops, forwardedFor, client }) => {
				transport = new TestableTransport({ trustProxyHops });
				expect(transport.getClientIp(requestFrom(SOCKET_ADDRESS, forwardedFor))).toBe(client);
			}
		);

		it.each([
			{ why: 'missing', forwardedFor: undefined },
			{ why: 'empty', forwardedFor: '' },
			{ why: 'shorter than the trusted hops', forwardedFor: '1.2.3.4' },
			{ why: 'empty at the trusted entry', forwardedFor: '1.2.3.4, , 5.6.7.8' },
			{ why: 'no address at the trusted entry', forwardedFor: 'unknown, 5.6.7.8' },
			{ why: 'an address with a port at the trusted entry', forwardedFor: '1.2.3.4:80, 5.6.7.8' },
		])('should use the address of the connection when the header is $why', ({ forwardedFor }) => {
			transport = new TestableTransport({ trustProxyHops: 2 });
			expect(transport.getClientIp(requestFrom(SOCKET_ADDRESS, forwardedFor))).toBe(SOCKET_ADDRESS);
		});

		it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
			'should refuse %s trusted hops',
			(trustProxyHops) => {
				expect(() => new TestableTransport({ trustProxyHops })).toThrow(RangeError);
			}
		);

		it.each([
			{ name: 'once about an ignored header', options: {}, forwardedFor: '6.6.6.6', warnings: 1 },
			{ name: 'nothing without the header', options: {}, forwardedFor: undefined, warnings: 0 },
			{
				name: 'nothing about a header it uses',
				options: { trustProxyHops: 1 },
				forwardedFor: '6.6.6.6',
				warnings: 0,
			},
			{
				name: 'nothing when it does not limit requests',
				options: { enableRateLimit: false },
				forwardedFor: '6.6.6.6',
				warnings: 0,
			},
		])('should log $name', ({ options, forwardedFor, warnings }) => {
			const logger = {
				info: vi.fn(),
				warn: vi.fn(),
				error: vi.fn(),
				debug: vi.fn(),
				setLevel: vi.fn(),
				getLevel: () => 'info' as const,
			};
			transport = new TestableTransport({ ...options, logger });
			for (let count = 0; count < 3; count++) {
				transport.getClientIp(requestFrom(SOCKET_ADDRESS, forwardedFor));
			}
			expect(logger.warn).toHaveBeenCalledTimes(warnings);
			expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('6.6.6.6');
		});
	});
});
