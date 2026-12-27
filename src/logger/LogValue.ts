/**
 * Prepares log metadata for `JSON.stringify`: errors are written in full, and nothing in the
 * metadata can make a log call throw.
 *
 * @module logger
 */

/** How many errors inside each other are written; the next one becomes a placeholder. */
const MAX_ERROR_DEPTH = 8;

/** Metadata beyond these limits is not copied. They keep a cyclic object graph from costing much. */
const MAX_NESTING = 500;
const MAX_VALUES = 100_000;

const CIRCULAR = '[Circular]';
const TRUNCATED = '[Truncated]';
const UNREADABLE = '[Unreadable]';

/** Calls `toJSON` for the values `JSON.stringify` calls it for. */
function applyToJson(value: unknown, key: string): unknown {
	const mayHaveToJson = typeof value === 'object' || typeof value === 'function';
	if (value === null || !(mayHaveToJson || typeof value === 'bigint')) return value;
	const toJson: unknown = Reflect.get(Object(value), 'toJSON');
	return typeof toJson === 'function' ? toJson.call(value, key) : value;
}

/** `JSON.stringify` writes these wrapper objects as the primitive they hold. */
function isBoxedPrimitive(value: object): boolean {
	return value instanceof String || value instanceof Number || value instanceof Boolean;
}

/** One copy of one value, in the order and with the rules of `JSON.stringify`. */
class LogValueCopy {
	private readonly _ancestors = new Set<object>();
	private readonly _includeStacks: boolean;
	private _errorDepth = 0;
	private _values = 0;
	private _exceeded = false;

	constructor(includeStacks: boolean) {
		this._includeStacks = includeStacks;
	}

	/** Whether the value went beyond the limits, so that the copy is incomplete. */
	get exceeded(): boolean {
		return this._exceeded;
	}

	property(holder: object, key: string): unknown {
		this._values += 1;
		if (this._values > MAX_VALUES || this._ancestors.size > MAX_NESTING) this._exceeded = true;
		if (this._exceeded) return undefined;
		try {
			return this._convert(Reflect.get(holder, key), key);
		} catch {
			// A getter, a `toJSON` or a proxy threw. Only this property is lost.
			return UNREADABLE;
		}
	}

	private _convert(source: unknown, key: string): unknown {
		const value = source instanceof Error ? source : applyToJson(source, key);
		switch (typeof value) {
			case 'bigint':
				return `[BigInt ${value}]`;
			case 'function':
				return '[Function]';
			case 'symbol':
				return '[Symbol]';
			case 'object':
				return value === null || isBoxedPrimitive(value) ? value : this._container(value);
			default:
				return value;
		}
	}

	private _container(value: object): unknown {
		if (this._ancestors.has(value)) return CIRCULAR;
		this._ancestors.add(value);
		try {
			if (value instanceof Error) return this._error(value);
			if (Array.isArray(value)) {
				return Array.from({ length: value.length }, (_, index) =>
					this.property(value, String(index))
				);
			}
			return this._properties(value, Object.keys(value));
		} finally {
			this._ancestors.delete(value);
		}
	}

	/** Properties the error does not have are undefined here, and `JSON.stringify` omits those. */
	private _error(error: Error): unknown {
		if (this._errorDepth === MAX_ERROR_DEPTH) return TRUNCATED;
		const keys = new Set(['name', 'message', 'code', ...Object.keys(error)]);
		for (const key of ['stack', 'cause', 'errors']) keys.add(key);
		if (!this._includeStacks) keys.delete('stack');
		this._errorDepth += 1;
		try {
			return this._properties(error, [...keys]);
		} finally {
			this._errorDepth -= 1;
		}
	}

	private _properties(holder: object, keys: readonly string[]): Record<string, unknown> {
		return Object.fromEntries(keys.map((key) => [key, this.property(holder, key)]));
	}
}

/**
 * Copies a value so that `JSON.stringify` writes its errors with name, message, code, cause, inner
 * errors and their other own fields, and short placeholders for what JSON cannot represent.
 * `JSON.stringify` writes the copy of a plain value exactly like the value itself.
 *
 * @param value - The value to log
 * @param includeStacks - Whether errors keep their stack trace
 * @returns The copy, or `value` itself when it is too deep or too large to copy
 */
export function toLogValue(value: unknown, includeStacks: boolean): unknown {
	const copy = new LogValueCopy(includeStacks);
	const result = copy.property({ '': value }, '');
	return copy.exceeded ? value : result;
}
