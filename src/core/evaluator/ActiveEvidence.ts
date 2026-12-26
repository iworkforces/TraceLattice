import type { ThoughtId } from '../../contracts/ids.js';
import type { ThoughtData } from '../thought.js';

export type ActiveThoughtBranches = Readonly<Record<string, readonly ThoughtData[]>>;

/** The live thoughts of a session that still count: retained and not retracted. */
export interface ActiveEvidence {
	/** Main history first, in retained order, then thoughts that only a branch retains. */
	readonly thoughts: readonly ThoughtData[];
	/** How many of the thoughts, from the start, are main history. */
	readonly mainCount: number;
}

/** Visit each retained record once; later retractions delete earlier copies without reordering. */
export function collectActiveEvidence(
	history: readonly ThoughtData[],
	branches: ActiveThoughtBranches
): ActiveEvidence {
	const retained = new Map<ThoughtId | symbol, { thought: ThoughtData; main: boolean }>();
	const retractedIds = new Set<ThoughtId>();
	const lists = [history, ...Object.values(branches)];
	for (const [index, list] of lists.entries()) {
		for (const thought of list) {
			const id = thought.id;
			if (thought.retracted === true) {
				if (id) {
					retractedIds.add(id);
					retained.delete(id);
				}
				continue;
			}
			if (!id) {
				if (index === 0) retained.set(Symbol(), { thought, main: true });
				continue;
			}
			if (retractedIds.has(id) || retained.has(id)) continue;
			retained.set(id, { thought, main: index === 0 });
		}
	}
	const thoughts: ThoughtData[] = [];
	let mainCount = 0;
	for (const entry of retained.values()) {
		thoughts.push(entry.thought);
		if (entry.main) mainCount++;
	}
	return { thoughts: Object.freeze(thoughts), mainCount };
}
