import type { ThoughtData } from './thought.js';

const LIST_FIELDS = ['available_mcp_tools', 'available_skills'] as const;

type ListField = (typeof LIST_FIELDS)[number];

interface CurrentList {
	readonly names: readonly string[];
	/** Thoughts in the main history after the last one that carries the list. */
	laterThoughts: number;
}

/**
 * The current tool and skill lists of one session. A thought carries a list when the client sent
 * it, or when the last thought that carries it is about to leave the history. The main history
 * therefore always holds the current lists, which is where a restart finds them.
 */
export class InheritedLists {
	private readonly _current = new Map<ListField, CurrentList>();

	/** Takes each list from the newest stored thought that carries it. */
	public static fromHistory(history: readonly ThoughtData[]): InheritedLists {
		const lists = new InheritedLists();
		for (const field of LIST_FIELDS) {
			const position = history.findLastIndex((thought) => thought[field] !== undefined);
			const names = history[position]?.[field];
			if (names === undefined) continue;
			const laterThoughts = history.length - 1 - position;
			lists._current.set(field, { names: [...names], laterThoughts });
		}
		return lists;
	}

	/** A copy of the current list, or `undefined` if the session never had one. */
	public get(field: ListField): string[] | undefined {
		const names = this._current.get(field)?.names;
		return names === undefined ? undefined : [...names];
	}

	/** The lists that `next` omits and whose last carrier it pushes out of `historySize` thoughts. */
	public dueOn(next: ThoughtData, historySize: number): Pick<ThoughtData, ListField> {
		const due: Pick<ThoughtData, ListField> = {};
		for (const [field, { names, laterThoughts }] of this._current) {
			if (next[field] === undefined && laterThoughts + 1 >= historySize) due[field] = [...names];
		}
		return due;
	}

	/** Records a thought that joined the main history, with the lists it carries. */
	public record(thought: ThoughtData): void {
		for (const field of LIST_FIELDS) {
			const names = thought[field];
			const current = this._current.get(field);
			if (names !== undefined) this._current.set(field, { names: [...names], laterThoughts: 0 });
			else if (current !== undefined) current.laterThoughts += 1;
		}
	}
}
