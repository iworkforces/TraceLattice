/**
 * Shared utility helpers.
 *
 * @module utils
 */

/**
 * Asserts that a value is `never`. Use in switch default cases to enforce
 * exhaustiveness over discriminated unions. TypeScript will error at compile
 * time if any variant of the union is unhandled.
 *
 * @param value - The value that should be statically `never`.
 * @param message - Optional error message override.
 * @returns Never returns; always throws.
 *
 * @example
 * ```ts
 * function handle(t: ThoughtType): string {
 *   switch (t) {
 *     case 'regular': return 'r';
 *     // ... all other cases ...
 *     default: assertNever(t);
 *   }
 * }
 * ```
 */
export function assertNever(value: never, message?: string): never {
	throw new Error(message ?? `Unexpected value: ${String(value)}`);
}

/** Longest delay Node and Bun timers hold; they turn anything above it into 1 ms. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** @returns The directories without empty entries, which would mean the working directory. */
export function withoutEmptyEntries(directories: readonly string[]): string[] {
	return directories.filter((directory) => directory !== '');
}
