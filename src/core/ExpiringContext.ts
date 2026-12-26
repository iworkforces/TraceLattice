/**
 * Contexts for an `AsyncLocalStorage` that stop counting once their work has ended.
 *
 * Timers, promises and drains keep the store of the call that started them, however long they
 * outlive it. A guard that only asks whether a store is present would refuse them for good.
 *
 * @module ExpiringContext
 */

/** `C` is the context type itself, so that `outer` has the same shape. */
export interface ExpiringContext<C> {
	/** The context this one was opened in, which can go on after this one has ended. */
	outer: C | undefined;
	finished: boolean;
}

/** @returns The innermost context that has not finished, from `context` outwards. */
export function runningContext<C extends ExpiringContext<C>>(
	context: C | undefined
): C | undefined {
	let current = context;
	while (current?.finished === true) current = current.outer;
	return current;
}

/** Ends a context, and lets go of outer contexts that ended before it. */
export function finishContext<C extends ExpiringContext<C>>(context: C): void {
	context.finished = true;
	context.outer = runningContext(context.outer);
}
