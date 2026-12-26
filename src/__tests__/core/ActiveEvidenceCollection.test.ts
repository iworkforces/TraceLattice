import { describe, expect, it } from 'vitest';
import { asSessionId } from '../../contracts/ids.js';
import { collectActiveEvidence } from '../../core/evaluator/ActiveEvidence.js';
import { resolveVerificationLinks } from '../../core/evaluator/VerificationLinks.js';
import { buildActiveEvidenceProjection } from '../../core/reasoning/ActiveEvidenceProjection.js';
import { createTestThought } from '../helpers/factories.js';

describe('active evidence collection', () => {
	it.each([10, 50, 200])('visits each of %i retained records once', (size) => {
		let visits = 0;
		const history = Array.from({ length: size }, (_, index) =>
			Object.defineProperty(createTestThought({ id: `h${index}` }), 'retracted', {
				get: () => {
					visits++;
					return false;
				},
			})
		);

		const active = collectActiveEvidence(history, { duplicate: history });

		expect(visits).toBe(size * 2);
		expect(active.mainCount).toBe(size);
		expect(active.thoughts).toEqual(history);
	});

	it.each([10, 50, 200])(
		'gives the projection and the verification links one collection of %i records',
		(size) => {
			// Given: a collection that has read every record
			let visits = 0;
			const history = Array.from({ length: size }, (_, index) =>
				Object.defineProperty(
					createTestThought({
						id: `h${index}`,
						thought_type: index % 2 === 0 ? 'hypothesis' : 'verification',
						hypothesis_id: `label-${index - (index % 2)}`,
					}),
					'retracted',
					{
						get: () => {
							visits++;
							return false;
						},
					}
				)
			);
			const active = collectActiveEvidence(history, {});
			visits = 0;

			// When
			const projection = buildActiveEvidenceProjection({
				sessionId: asSessionId('shared-collection'),
				history,
				branches: {},
				active,
				edgeStore: undefined,
			});
			const links = resolveVerificationLinks(history, {}, new Map(), active);

			// Then: nothing is read again, the projection has copies and the links the live objects
			expect(visits).toBe(0);
			expect(projection.activeThoughts).toHaveLength(size);
			expect(links.verifiedHypothesisCount).toBe(size / 2);
			for (const [index, live] of history.entries()) {
				expect(links.thoughts[index]).toBe(live);
				expect(projection.activeThoughts[index]).not.toBe(live);
				if (index % 2 === 0) {
					expect(links.isVerified(live)).toBe(true);
					expect(links.isVerified(projection.activeThoughts[index]!)).toBe(false);
				}
			}
		}
	);

	it('preserves first live objects and id-less main entries while any retracted copy wins', () => {
		const first = createTestThought({ id: 'first', thought: 'main original' });
		const idless = createTestThought();
		const lateRetraction = createTestThought({ id: 'late' });
		const branchOnly = createTestThought({ id: 'branch-only' });
		const lastBranch = createTestThought({ id: 'last-branch' });

		const active = collectActiveEvidence(
			[
				first,
				idless,
				idless,
				lateRetraction,
				createTestThought({ id: 'early', retracted: true }),
				createTestThought({ id: 'early' }),
				createTestThought({ id: 'first', thought: 'duplicate' }),
			],
			{
				z: [
					createTestThought(),
					createTestThought({ id: 'first', thought: 'branch duplicate' }),
					branchOnly,
					createTestThought({ id: 'late', retracted: true }),
				],
				a: [createTestThought({ id: 'early' }), lastBranch],
			}
		);

		expect(active.mainCount).toBe(3);
		expect(active.thoughts).toEqual([first, idless, idless, branchOnly, lastBranch]);
		expect(active.thoughts[0]).toBe(first);
		expect(active.thoughts[3]).toBe(branchOnly);
	});
});
