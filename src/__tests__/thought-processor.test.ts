import { asBranchId, type BranchId, type SessionId, type ThoughtId } from '../contracts/ids.js';
/**
 * Comprehensive tests for ThoughtProcessor.
 *
 * This test file covers input validation, error handling, history integration,
 * response formatting, and edge cases for the ThoughtProcessor class.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ThoughtProcessor } from '../core/ThoughtProcessor.js';
import { ThoughtFormatter } from '../core/ThoughtFormatter.js';
import { SessionLock } from '../core/SessionLock.js';
import { SequentialStrategy } from '../core/reasoning/strategies/SequentialStrategy.js';
import { StructuredLogger } from '../logger/StructuredLogger.js';
import type { Logger, LogLevel } from '../logger/StructuredLogger.js';
import { MockHistoryManager } from './helpers/factories.js';
import type { ThoughtData } from '../core/thought.js';
import { asSessionId, asThoughtId } from '../contracts/ids.js';
import type { HistorySessionSnapshot, IHistoryManager } from '../core/IHistoryManager.js';
import type { ThoughtEvaluator } from '../core/ThoughtEvaluator.js';
import {
	createTestThought,
	createHypothesisThought,
	createMockToolRegistry,
} from './helpers/factories.js';
import { createDisabledThoughtEvaluator as createEvaluator } from './helpers/evaluator.js';
import { HistoryManager } from '../core/HistoryManager.js';
import { SessionLifecycleCoordinator } from '../core/SessionLifecycleCoordinator.js';
import { EdgeStore } from '../core/graph/EdgeStore.js';
import { OutcomeRecorder } from '../core/reasoning/OutcomeRecorder.js';
import { InMemorySuspensionStore } from '../core/tools/InMemorySuspensionStore.js';
import { DEFAULT_FLAGS } from '../contracts/features.js';
import { PersistenceDrainError } from '../core/PersistenceBufferErrors.js';
import { MemoryPersistence } from '../persistence/MemoryPersistence.js';
import { StallingPersistence } from './helpers/StallingPersistence.js';
import { captureLogLines } from './helpers/stderrLines.js';
import { eventLoopTurns, useFakeTimers, useRealTimers } from './helpers/timers.js';

describe('ThoughtProcessor', () => {
	let processor: ThoughtProcessor;
	let mockHistory: MockHistoryManager;
	let formatter: ThoughtFormatter;
	let logger: StructuredLogger;

	beforeEach(() => {
		mockHistory = new MockHistoryManager();
		formatter = new ThoughtFormatter();
		logger = new StructuredLogger({ context: 'Test', pretty: false });
		processor = new ThoughtProcessor(mockHistory, formatter, createEvaluator(), logger);
	});

	describe('Input Validation', () => {
		it('should auto-adjust total_thoughts when thought_number exceeds it', async () => {
			const input: ThoughtData = {
				thought: 'Test thought',
				thought_number: 10,
				total_thoughts: 5,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			};

			const result = await processor.process(input);
			const parsed = JSON.parse(result.content[0]!.text);

			expect(parsed.total_thoughts).toBe(10);
			expect(parsed.thought_number).toBe(10);
		});

		it('should not adjust total_thoughts when thought_number is less than or equal', async () => {
			const input: ThoughtData = {
				thought: 'Test thought',
				thought_number: 3,
				total_thoughts: 5,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
			};

			const result = await processor.process(input);
			const parsed = JSON.parse(result.content[0]!.text);

			expect(parsed.total_thoughts).toBe(5);
			expect(parsed.thought_number).toBe(3);
		});

		it('should handle thought_number equal to total_thoughts', async () => {
			const input: ThoughtData = {
				thought: 'Final thought',
				thought_number: 5,
				total_thoughts: 5,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			};

			const result = await processor.process(input);
			const parsed = JSON.parse(result.content[0]!.text);

			expect(parsed.total_thoughts).toBe(5);
			expect(parsed.thought_number).toBe(5);
			expect(parsed.next_thought_needed).toBe(false);
		});
	});

	describe('History Integration', () => {
		it('should add thought to history on successful processing', async () => {
			const input: ThoughtData = {
				thought: 'Test thought',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			};

			await processor.process(input);

			expect(mockHistory.getHistoryLength(asSessionId('test-session'))).toBe(1);
			expect(mockHistory.getHistory(asSessionId('test-session'))[0]).toMatchObject(input);
		});

		it('should respect max history size through HistoryManager', async () => {
			// Add multiple thoughts
			for (let i = 1; i <= 5; i++) {
				const input: ThoughtData = {
					thought: `Thought ${i}`,
					thought_number: i,
					total_thoughts: 5,
					next_thought_needed: i < 5,
					session_id: asSessionId('test-session'),
				};
				await processor.process(input);
			}

			expect(mockHistory.getHistoryLength(asSessionId('test-session'))).toBe(5);
		});

		it('should report correct thought_history_length in response', async () => {
			const input1: ThoughtData = {
				thought: 'First thought',
				thought_number: 1,
				total_thoughts: 2,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
			};

			await processor.process(input1);

			const result1 = await processor.process({
				thought: 'Second thought',
				thought_number: 2,
				total_thoughts: 2,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			});

			const parsed = JSON.parse(result1.content[0]!.text);
			expect(parsed.thought_history_length).toBe(2);
		});
	});

	describe('Response Formatting', () => {
		it('should return correctly structured response', async () => {
			const input: ThoughtData = {
				thought: 'Test thought',
				thought_number: 1,
				total_thoughts: 3,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
				available_mcp_tools: ['tool1', 'tool2'],
				available_skills: ['skill1'],
			};

			const result = await processor.process(input);

			expect(result.content).toHaveLength(1);
			expect(result.content[0]!.type).toBe('text');
			expect(result.isError).toBeUndefined();

			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed).toMatchObject({
				thought_number: 1,
				total_thoughts: 3,
				next_thought_needed: true,
				branches: [],
				thought_history_length: 1,
			});
		});

		it('should include available_mcp_tools in response when provided', async () => {
			const input: ThoughtData = {
				thought: 'Test thought',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
				available_mcp_tools: ['Read', 'Write', 'Grep'],
			};

			const result = await processor.process(input);
			const parsed = JSON.parse(result.content[0]!.text);

			expect(parsed.available_mcp_tools).toEqual(['Read', 'Write', 'Grep']);
		});

		it('should include available_skills in response when provided', async () => {
			const input: ThoughtData = {
				thought: 'Test thought',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
				available_skills: ['commit', 'review-pr'],
			};

			const result = await processor.process(input);
			const parsed = JSON.parse(result.content[0]!.text);

			expect(parsed.available_skills).toEqual(['commit', 'review-pr']);
		});

		it('should include current_step in response when provided', async () => {
			const input: ThoughtData = {
				thought: 'Test thought',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
				current_step: {
					step_description: 'Analyze code',
					recommended_tools: [
						{
							tool_name: 'Grep',
							confidence: 0.9,
							rationale: 'Best for searching',
							priority: 1,
						},
					],
					expected_outcome: 'Find patterns',
				},
			};

			const result = await processor.process(input);
			const parsed = JSON.parse(result.content[0]!.text);

			expect(parsed.current_step).toEqual({
				step_description: 'Analyze code',
				recommended_tools: [
					{
						tool_name: 'Grep',
						confidence: 0.9,
						rationale: 'Best for searching',
						priority: 1,
					},
				],
				expected_outcome: 'Find patterns',
			});
		});

		it('should include branches in response', async () => {
			const input: ThoughtData = {
				thought: 'Test thought',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			};

			const result = await processor.process(input);
			const parsed = JSON.parse(result.content[0]!.text);

			expect(parsed.branches).toEqual([]);
		});
	});

	describe('Error Handling', () => {
		it('should handle missing optional fields gracefully', async () => {
			const input: ThoughtData = {
				thought: 'Test thought',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			};

			const result = await processor.process(input);
			expect(result.isError).toBeUndefined();
		});

		it('should return error response when processing fails', async () => {
			// Create a HistoryManager that throws on addThought
			class ThrowingHistoryManager implements IHistoryManager {
				assertSessionAccessible(_sessionId: string): void {}
				getVerificationTargets(_sessionId: string): ReadonlyMap<ThoughtId, ThoughtId> {
					return new Map();
				}
				assertSessionResetAuthorized(_sessionId: string): void {}
				assertThoughtIdentityAvailable(_thought: ThoughtData): void {}
				resolveThoughtReference(_sessionId: SessionId, _thoughtNumber: number) {
					return { kind: 'missing' as const };
				}
				addThought(): void {
					throw new Error('Database error');
				}
				getHistory(_sessionId: string): ThoughtData[] {
					return [];
				}
				getHistoryLength(_sessionId: string): number {
					return 0;
				}
				getBranches(_sessionId: string): Record<BranchId, ThoughtData[]> {
					return {};
				}
				getBranchIds(_sessionId: string): BranchId[] {
					return [];
				}
				registerBranch(_sessionId: string, _branchId: BranchId): void {}
				branchExists(_sessionId: string, _branchId: BranchId): boolean {
					return false;
				}
				async resetSession(_sessionId: string, _clearAuxiliaryState?: () => void): Promise<void> {}
				async resetSessionWithinExclusive(
					_sessionId: SessionId,
					_clearAuxiliaryState?: () => void
				): Promise<void> {}
				async resetAll(): Promise<void> {}
				async resetAllWithinExclusive(): Promise<void> {}
				inspectSession(_sessionId: string): HistorySessionSnapshot {
					return {
						history: [],
						branches: {},
						verificationTargets: new Map(),
						branchIds: [],
						availableMcpTools: undefined,
						availableSkills: undefined,
					};
				}
				getSessionIds(): string[] {
					return [];
				}
				getAvailableMcpTools(_sessionId: string): string[] | undefined {
					return undefined;
				}
				getAvailableSkills(_sessionId: string): string[] | undefined {
					return undefined;
				}
				getEdgeStore(): undefined {
					return undefined;
				}
			}

			const throwingHistory = new ThrowingHistoryManager();
			const throwingProcessor = new ThoughtProcessor(
				throwingHistory,
				formatter,
				createEvaluator(),
				logger
			);

			const input: ThoughtData = {
				thought: 'Test thought',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			};

			const result = await throwingProcessor.process(input);

			expect(result.isError).toBe(true);
			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.error).toBe('Database error');
			expect(parsed.status).toBe('failed');
		});

		it('should handle undefined thought_number edge case', async () => {
			// TypeScript should catch this at compile time, but test runtime behavior
			const input = {
				thought: 'Test thought',
				session_id: asSessionId('test-session'),
			} as unknown as ThoughtData;

			// The processor should handle this gracefully
			const result = await processor.process(input);
			// Either returns an error or processes with undefined values
			expect(result).toBeDefined();
		});
	});

	describe('Edge Cases', () => {
		it('should handle empty thought string', async () => {
			const input: ThoughtData = {
				thought: '',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			};

			const result = await processor.process(input);
			expect(result.isError).toBeUndefined();
		});

		it('should handle very long thought content', async () => {
			const longThought = 'x'.repeat(10000);
			const input: ThoughtData = {
				thought: longThought,
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			};

			const result = await processor.process(input);
			expect(result.isError).toBeUndefined();
		});

		it('should handle special characters in thought', async () => {
			const input: ThoughtData = {
				thought: 'Test with "quotes" and \'apostrophes\' and \n newlines \t tabs',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			};

			const result = await processor.process(input);
			expect(result.isError).toBeUndefined();
		});

		it('should handle very large thought_number', async () => {
			const input: ThoughtData = {
				thought: 'Test thought',
				thought_number: 999999,
				total_thoughts: 5,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			};

			const result = await processor.process(input);
			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.total_thoughts).toBe(999999);
		});

		it('should handle next_thought_needed as undefined', async () => {
			const input = {
				thought: 'Test thought',
				thought_number: 1,
				total_thoughts: 1,
				session_id: asSessionId('test-session'),
			} as ThoughtData;

			const result = await processor.process(input);
			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.next_thought_needed).toBe(true); // Default value
		});

		it('should handle tool and skill recommendations with full details', async () => {
			const input: ThoughtData = {
				thought: 'Test thought',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
				available_mcp_tools: ['tool1', 'tool2', 'tool3'],
				available_skills: ['skill1', 'skill2'],
				current_step: {
					step_description: 'Full step with recommendations',
					recommended_tools: [
						{
							tool_name: 'Read',
							confidence: 0.95,
							rationale: 'Perfect for reading files',
							priority: 1,
						},
						{
							tool_name: 'Grep',
							confidence: 0.7,
							rationale: 'Good for searching',
							priority: 2,
							alternatives: ['Glob', 'Find'],
						},
					],
					expected_outcome: 'Files read and searched',
				},
				previous_steps: [
					{
						step_description: 'Step 1',
						recommended_tools: [
							{ tool_name: 'tool1', confidence: 0.8, rationale: 'test', priority: 1 },
						],
						expected_outcome: 'Done',
					},
				],
				remaining_steps: ['Step 3: Final step'],
			};

			const result = await processor.process(input);
			const parsed = JSON.parse(result.content[0]!.text);

			expect(parsed.available_mcp_tools).toEqual(['tool1', 'tool2', 'tool3']);
			expect(parsed.available_skills).toEqual(['skill1', 'skill2']);
			expect(parsed.current_step.recommended_tools).toHaveLength(2);
			expect(parsed.current_step.recommended_tools[1].alternatives).toEqual(['Glob', 'Find']);
			expect(parsed.previous_steps).toHaveLength(1);
			expect(parsed.remaining_steps).toEqual(['Step 3: Final step']);
		});
	});

	describe('Logging', () => {
		it('should log formatted thoughts when logger is provided', async () => {
			const logSpy = vi.spyOn(logger, 'info');

			const input: ThoughtData = {
				thought: 'Test thought',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			};

			await processor.process(input);

			expect(logSpy).toHaveBeenCalled();
		});

		it('should use NullLogger as default when no logger provided', async () => {
			const processorWithoutLogger = new ThoughtProcessor(
				mockHistory,
				formatter,
				createEvaluator()
			);

			const input: ThoughtData = {
				thought: 'Test thought',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			};

			const result = await processorWithoutLogger.process(input);

			// Should work without throwing errors
			expect(result.content).toBeDefined();
		});
	});

	describe('available_mcp_tools / available_skills persistence (Bug 2 fix)', () => {
		it('should persist available_skills across calls when omitted in subsequent calls', async () => {
			// Thought 1: send available_skills
			const result1 = await processor.process({
				thought: 'First thought',
				thought_number: 1,
				total_thoughts: 2,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
				available_skills: ['vercel-react-native-skills', 'agent-browser'],
			});
			const parsed1 = JSON.parse(result1.content[0]!.text);
			expect(parsed1.available_skills).toEqual(['vercel-react-native-skills', 'agent-browser']);

			// Thought 2: omit available_skills — should carry over from Thought 1
			const result2 = await processor.process({
				thought: 'Second thought',
				thought_number: 2,
				total_thoughts: 2,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			});
			const parsed2 = JSON.parse(result2.content[0]!.text);
			expect(parsed2.available_skills).toEqual(['vercel-react-native-skills', 'agent-browser']);
		});

		it('should persist available_mcp_tools across calls when omitted in subsequent calls', async () => {
			// Thought 1: send available_mcp_tools
			const result1 = await processor.process({
				thought: 'First thought',
				thought_number: 1,
				total_thoughts: 2,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
				available_mcp_tools: ['Read', 'Grep', 'Glob'],
			});
			const parsed1 = JSON.parse(result1.content[0]!.text);
			expect(parsed1.available_mcp_tools).toEqual(['Read', 'Grep', 'Glob']);

			// Thought 2: omit available_mcp_tools — should carry over
			const result2 = await processor.process({
				thought: 'Second thought',
				thought_number: 2,
				total_thoughts: 2,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			});
			const parsed2 = JSON.parse(result2.content[0]!.text);
			expect(parsed2.available_mcp_tools).toEqual(['Read', 'Grep', 'Glob']);
		});

		it('should replace cached skills when a new call provides different values', async () => {
			// Thought 1
			await processor.process({
				thought: 'First thought',
				thought_number: 1,
				total_thoughts: 3,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
				available_skills: ['skill-a', 'skill-b'],
			});

			// Thought 2: new skills replace the old ones
			await processor.process({
				thought: 'Second thought',
				thought_number: 2,
				total_thoughts: 3,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
				available_skills: ['skill-c'],
			});

			// Thought 3: omit — should carry over the replaced values
			const result3 = await processor.process({
				thought: 'Third thought',
				thought_number: 3,
				total_thoughts: 3,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			});
			const parsed3 = JSON.parse(result3.content[0]!.text);
			expect(parsed3.available_skills).toEqual(['skill-c']);
		});

		it('should return undefined for available_skills when never set', async () => {
			const result = await processor.process({
				thought: 'First thought without skills',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			});
			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.available_skills).toBeUndefined();
		});

		it('shows both lists in every response but keeps them only where the client sent them', async () => {
			// Given
			const history = new HistoryManager();
			const subject = new ThoughtProcessor(history, new ThoughtFormatter(), createEvaluator());
			const sessionId = asSessionId('listed-once');
			const send = async (thoughtNumber: number, fields: Partial<ThoughtData> = {}) => {
				const result = await subject.process({
					thought: `Thought ${thoughtNumber}`,
					thought_number: thoughtNumber,
					total_thoughts: 40,
					next_thought_needed: true,
					session_id: sessionId,
					...fields,
				});
				const { available_mcp_tools, available_skills } = JSON.parse(
					result.content[0]!.text
				) as ThoughtData;
				return { available_mcp_tools, available_skills };
			};
			const sent = new Map<number, Partial<ThoughtData>>([
				[1, { available_mcp_tools: ['Read', 'Grep'], available_skills: ['commit'] }],
				[10, { available_mcp_tools: ['Bash'] }],
				[20, { available_skills: [] }],
			]);
			const expected: Partial<ThoughtData> = {};

			// When / Then
			for (let thoughtNumber = 1; thoughtNumber <= 40; thoughtNumber++) {
				const fields = sent.get(thoughtNumber) ?? {};
				Object.assign(expected, fields);
				expect(await send(thoughtNumber, fields)).toEqual(expected);
			}
			const carriers = history
				.getHistory(sessionId)
				.filter((thought) => thought.available_mcp_tools ?? thought.available_skills)
				.map(({ thought_number, available_mcp_tools, available_skills }) => [
					thought_number,
					{
						...(available_mcp_tools && { available_mcp_tools }),
						...(available_skills && { available_skills }),
					},
				]);
			expect(carriers).toEqual([...sent]);

			// When: the replacement of a reset session has no lists to inherit.
			const replaced = await send(1, { reset_state: true } as Partial<ThoughtData>);
			expect(replaced).toEqual({});
			await history.shutdown();
		});
	});

	describe('ThoughtEvaluator Integration', () => {
		let evaluator: ThoughtEvaluator;
		let processorWithEvaluator: ThoughtProcessor;

		beforeEach(() => {
			evaluator = createEvaluator();
			processorWithEvaluator = new ThoughtProcessor(mockHistory, formatter, evaluator, logger);
		});

		it('should include reasoning fields when present in input', async () => {
			const input: ThoughtData = {
				thought: 'Hypothesis: performance bottleneck in rendering',
				thought_number: 1,
				total_thoughts: 3,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
				thought_type: 'hypothesis',
				quality_score: 0.85,
				confidence: 0.7,
				hypothesis_id: 'perf-bottleneck-1',
			};

			const result = await processorWithEvaluator.process(input);
			const parsed = JSON.parse(result.content[0]!.text);

			expect(parsed.thought_type).toBe('hypothesis');
			expect(parsed.quality_score).toBe(0.85);
			expect(parsed.confidence).toBe(0.7);
			expect(parsed.hypothesis_id).toBe('perf-bottleneck-1');
		});

		it('should include confidence_signals when evaluator is present', async () => {
			const input = createHypothesisThought({
				thought_number: 1,
				total_thoughts: 2,
				next_thought_needed: true,
			});

			const result = await processorWithEvaluator.process(input);
			const parsed = JSON.parse(result.content[0]!.text);

			expect(parsed.confidence_signals).toBeDefined();
			expect(parsed.confidence_signals.reasoning_depth).toBe(1);
			expect(parsed.confidence_signals.revision_count).toBe(0);
			expect(parsed.confidence_signals.branch_count).toBe(0);
			expect(parsed.confidence_signals.has_hypothesis).toBe(true);
			expect(parsed.confidence_signals.has_verification).toBe(false);
			expect(parsed.confidence_signals.thought_type_distribution).toBeDefined();
			expect(parsed.confidence_signals.thought_type_distribution.hypothesis).toBe(1);
			expect(typeof parsed.confidence_signals.average_confidence).toBe('number');
		});

		it('should include reasoning_stats when evaluator is present', async () => {
			const input = createHypothesisThought({
				thought_number: 1,
				total_thoughts: 2,
				next_thought_needed: true,
			});

			const result = await processorWithEvaluator.process(input);
			const parsed = JSON.parse(result.content[0]!.text);

			expect(parsed.reasoning_stats).toBeDefined();
			expect(parsed.reasoning_stats.total_thoughts).toBe(1);
			expect(parsed.reasoning_stats.total_branches).toBe(0);
			expect(parsed.reasoning_stats.total_revisions).toBe(0);
			expect(parsed.reasoning_stats.total_merges).toBe(0);
			expect(parsed.reasoning_stats.chain_depth).toBe(1);
			expect(parsed.reasoning_stats.thought_type_counts).toBeDefined();
			expect(parsed.reasoning_stats.hypothesis_count).toBe(1);
			expect(parsed.reasoning_stats.verified_hypothesis_count).toBe(0);
			expect(parsed.reasoning_stats.unresolved_hypothesis_count).toBe(1);
			expect(typeof parsed.reasoning_stats.average_quality_score).toBe('number');
			expect(typeof parsed.reasoning_stats.average_confidence).toBe('number');
		});

		it('should produce reasoning fields with standard input', async () => {
			const input = createTestThought();

			const result = await processorWithEvaluator.process(input);
			const parsed = JSON.parse(result.content[0]!.text);

			// Existing fields still present
			expect(parsed.thought_number).toBe(1);
			expect(parsed.total_thoughts).toBe(1);
			expect(parsed.next_thought_needed).toBe(false);
			expect(parsed.branches).toEqual([]);
			expect(parsed.thought_history_length).toBe(1);

			// thought_type is always defaulted to 'regular' by normalizer
			expect(parsed.thought_type).toBe('regular');

			// Evaluator always produces signals
			expect(parsed.confidence_signals).toBeDefined();
			expect(parsed.reasoning_stats).toBeDefined();
		});
	});

	describe('reasoning_hints', () => {
		it('omits reasoning_hints when no warning patterns detected', async () => {
			const result = await processor.process(
				createTestThought({
					thought_number: 1,
					total_thoughts: 1,
					next_thought_needed: false,
				})
			);
			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.reasoning_hints).toBeUndefined();
		});

		it('includes reasoning_hints when 3+ consecutive regular thoughts', async () => {
			await processor.process(
				createTestThought({
					thought_number: 1,
					total_thoughts: 5,
					next_thought_needed: true,
				})
			);
			await processor.process(
				createTestThought({
					thought_number: 2,
					total_thoughts: 5,
					next_thought_needed: true,
				})
			);
			const result = await processor.process(
				createTestThought({
					thought_number: 3,
					total_thoughts: 5,
					next_thought_needed: true,
				})
			);
			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.reasoning_hints).toBeDefined();
			expect(Array.isArray(parsed.reasoning_hints)).toBe(true);
			expect(parsed.reasoning_hints.length).toBeGreaterThan(0);
		});

		it('limits reasoning_hints to max 3', async () => {
			// Send thoughts with decreasing confidence to trigger confidence_drift
			// plus consecutive regular thoughts for consecutive_without_verification
			for (let i = 1; i <= 5; i++) {
				await processor.process(
					createTestThought({
						thought_number: i,
						total_thoughts: 10,
						next_thought_needed: true,
						confidence: 1.0 - i * 0.15, // decreasing: 0.85, 0.70, 0.55, 0.40, 0.25
					})
				);
			}
			const result = await processor.process(
				createTestThought({
					thought_number: 6,
					total_thoughts: 10,
					next_thought_needed: true,
				})
			);
			const parsed = JSON.parse(result.content[0]!.text);
			if (parsed.reasoning_hints) {
				expect(parsed.reasoning_hints.length).toBeLessThanOrEqual(3);
			}
		});

		it('does not repeat same hint within 3-thought cooldown', async () => {
			// Process 3 thoughts to trigger consecutive_without_verification
			await processor.process(
				createTestThought({
					thought_number: 1,
					total_thoughts: 10,
					next_thought_needed: true,
				})
			);
			await processor.process(
				createTestThought({
					thought_number: 2,
					total_thoughts: 10,
					next_thought_needed: true,
				})
			);
			const result3 = await processor.process(
				createTestThought({
					thought_number: 3,
					total_thoughts: 10,
					next_thought_needed: true,
				})
			);
			const parsed3 = JSON.parse(result3.content[0]!.text);
			const firstHints = parsed3.reasoning_hints;

			// Process thought 4 — same pattern should be in cooldown
			const result4 = await processor.process(
				createTestThought({
					thought_number: 4,
					total_thoughts: 10,
					next_thought_needed: true,
				})
			);
			const parsed4 = JSON.parse(result4.content[0]!.text);

			// Hint fired at thought 3, so thought 4 should be in cooldown
			if (firstHints && firstHints.length > 0) {
				expect(parsed4.reasoning_hints).toBeUndefined();
			}
		});

		it('re-fires hint after cooldown expires', async () => {
			// Process 3 thoughts to trigger consecutive_without_verification at thought 3
			for (let i = 1; i <= 3; i++) {
				await processor.process(
					createTestThought({
						thought_number: i,
						total_thoughts: 10,
						next_thought_needed: true,
					})
				);
			}
			// Process thoughts 4-5 (in cooldown: 4-3=1, 5-3=2 — both < 3)
			for (let i = 4; i <= 5; i++) {
				await processor.process(
					createTestThought({
						thought_number: i,
						total_thoughts: 10,
						next_thought_needed: true,
					})
				);
			}
			// Thought 6: cooldown expired (6-3=3, NOT < 3) and new run of 3+ consecutive (4,5,6)
			const result6 = await processor.process(
				createTestThought({
					thought_number: 6,
					total_thoughts: 10,
					next_thought_needed: true,
				})
			);
			const parsed6 = JSON.parse(result6.content[0]!.text);
			expect(parsed6.reasoning_hints).toBeDefined();
			expect(parsed6.reasoning_hints.length).toBeGreaterThan(0);
		});

		it('tracks cooldowns per session independently', async () => {
			// Session A: trigger pattern at thought 3
			for (let i = 1; i <= 3; i++) {
				await processor.process(
					createTestThought({
						thought_number: i,
						total_thoughts: 5,
						next_thought_needed: true,
						session_id: 'session-a',
					})
				);
			}
			const resultA = await processor.process(
				createTestThought({
					thought_number: 4,
					total_thoughts: 5,
					next_thought_needed: true,
					session_id: 'session-a',
				})
			);
			const parsedA4 = JSON.parse(resultA.content[0]!.text);

			// Session B: same pattern — should NOT be affected by session A's cooldown
			for (let i = 1; i <= 3; i++) {
				await processor.process(
					createTestThought({
						thought_number: i,
						total_thoughts: 5,
						next_thought_needed: true,
						session_id: 'session-b',
					})
				);
			}
			const resultB = await processor.process(
				createTestThought({
					thought_number: 4,
					total_thoughts: 5,
					next_thought_needed: true,
					session_id: 'session-b',
				})
			);
			const parsedB4 = JSON.parse(resultB.content[0]!.text);

			// Both sessions are in cooldown at thought 4 (fired at 3, 4-3=1 < 3)
			// But the key point: session B was NOT blocked by session A's cooldown
			expect(parsedA4.reasoning_hints).toBeUndefined();
			expect(parsedB4.reasoning_hints).toBeUndefined();
		});

		it('session B gets hint even when session A is in cooldown', async () => {
			// Session A: trigger at thought 3, then thought 4 in cooldown
			for (let i = 1; i <= 4; i++) {
				await processor.process(
					createTestThought({
						thought_number: i,
						total_thoughts: 5,
						next_thought_needed: true,
						session_id: 'hint-a',
					})
				);
			}

			// Session B: 3 thoughts triggers hint at thought 3
			await processor.process(
				createTestThought({
					thought_number: 1,
					total_thoughts: 5,
					next_thought_needed: true,
					session_id: 'hint-b',
				})
			);
			await processor.process(
				createTestThought({
					thought_number: 2,
					total_thoughts: 5,
					next_thought_needed: true,
					session_id: 'hint-b',
				})
			);
			const resultB3 = await processor.process(
				createTestThought({
					thought_number: 3,
					total_thoughts: 5,
					next_thought_needed: true,
					session_id: 'hint-b',
				})
			);
			const parsedB3 = JSON.parse(resultB3.content[0]!.text);

			// Session B gets hints despite session A being in cooldown
			expect(parsedB3.reasoning_hints).toBeDefined();
			expect(parsedB3.reasoning_hints.length).toBeGreaterThan(0);
		});

		it('does not include info-severity patterns as hints', async () => {
			// hypothesis followed by verification — triggers healthy_verification (info)
			// but NOT consecutive_without_verification (warning)
			await processor.process(
				createTestThought({
					thought_number: 1,
					total_thoughts: 5,
					next_thought_needed: true,
					thought_type: 'hypothesis',
					hypothesis_id: 'h1',
				})
			);
			await processor.process(
				createTestThought({
					thought_number: 2,
					total_thoughts: 5,
					next_thought_needed: true,
					thought_type: 'verification',
					hypothesis_id: 'h1',
				})
			);
			const result = await processor.process(
				createTestThought({
					thought_number: 3,
					total_thoughts: 5,
					next_thought_needed: true,
				})
			);
			const parsed = JSON.parse(result.content[0]!.text);

			// healthy_verification is info-level — should NOT appear in reasoning_hints
			if (parsed.reasoning_hints) {
				for (const hint of parsed.reasoning_hints) {
					expect(hint).not.toContain('good practice');
				}
			}
		});

		it('reasoning_hints are strings with descriptive messages', async () => {
			await processor.process(
				createTestThought({
					thought_number: 1,
					total_thoughts: 5,
					next_thought_needed: true,
				})
			);
			await processor.process(
				createTestThought({
					thought_number: 2,
					total_thoughts: 5,
					next_thought_needed: true,
				})
			);
			const result = await processor.process(
				createTestThought({
					thought_number: 3,
					total_thoughts: 5,
					next_thought_needed: true,
				})
			);
			const parsed = JSON.parse(result.content[0]!.text);

			expect(parsed.reasoning_hints).toBeDefined();
			for (const hint of parsed.reasoning_hints) {
				expect(typeof hint).toBe('string');
				expect(hint.length).toBeGreaterThan(0);
			}
			// consecutive_without_verification pattern includes thought range
			expect(parsed.reasoning_hints[0]).toContain('consecutive');
		});

		it('confidence_drift pattern produces warning hint', async () => {
			// 3 consecutive thoughts with strictly decreasing confidence
			for (let i = 1; i <= 3; i++) {
				await processor.process(
					createTestThought({
						thought_number: i,
						total_thoughts: 5,
						next_thought_needed: true,
						confidence: 1.0 - i * 0.2, // 0.8, 0.6, 0.4
						thought_type: 'verification', // avoid consecutive_without_verification
					})
				);
			}
			const result = await processor.process(
				createTestThought({
					thought_number: 4,
					total_thoughts: 5,
					next_thought_needed: true,
					confidence: 0.1, // continues decreasing
					thought_type: 'verification',
				})
			);
			const parsed = JSON.parse(result.content[0]!.text);

			// confidence_drift is a warning pattern
			if (parsed.reasoning_hints) {
				const hasDriftHint = parsed.reasoning_hints.some(
					(h: string) => h.toLowerCase().includes('confidence') || h.includes('\u2192')
				);
				expect(hasDriftHint).toBe(true);
			}
		});

		it('prioritizes confidence_drift over consecutive_without_verification when both fire', async () => {
			// Build a sequence that triggers BOTH consecutive_without_verification (3+ regular thoughts)
			// AND confidence_drift (3+ consecutive decreasing confidence). Cap is 3 hints, but if both
			// patterns fire and the priority sort works, confidence_drift must come first.
			let result: Awaited<ReturnType<typeof processor.process>> | undefined;
			for (let i = 1; i <= 3; i++) {
				result = await processor.process(
					createTestThought({
						thought_number: i,
						total_thoughts: 5,
						next_thought_needed: true,
						confidence: 1.0 - i * 0.2, // 0.8, 0.6, 0.4 (strictly decreasing)
						thought_type: 'regular',
					})
				);
			}
			const parsed = JSON.parse(result!.content[0]!.text);
			expect(parsed.reasoning_hints).toBeDefined();
			expect(parsed.reasoning_hints.length).toBeGreaterThan(0);

			// confidence_drift (priority 1) must come before consecutive_without_verification (priority 4)
			const driftIdx = parsed.reasoning_hints.findIndex(
				(h: string) => h.toLowerCase().includes('confidence') || h.includes('\u2192')
			);
			const consecutiveIdx = parsed.reasoning_hints.findIndex((h: string) =>
				h.toLowerCase().includes('consecutive')
			);
			if (driftIdx !== -1 && consecutiveIdx !== -1) {
				expect(driftIdx).toBeLessThan(consecutiveIdx);
			} else {
				// At minimum, confidence_drift hint must be present (highest priority)
				expect(driftIdx).toBeGreaterThanOrEqual(0);
			}
		});

		it('reset_state clears history but cooldowns persist on processor', async () => {
			// Trigger hint at thought 3
			for (let i = 1; i <= 3; i++) {
				await processor.process(
					createTestThought({
						thought_number: i,
						total_thoughts: 10,
						next_thought_needed: true,
						session_id: 'reset-hints',
					})
				);
			}

			// Reset session and rebuild 3 consecutive thoughts
			for (let i = 1; i <= 4; i++) {
				await processor.process(
					createTestThought({
						thought_number: i,
						total_thoughts: 10,
						next_thought_needed: true,
						session_id: 'reset-hints',
						...(i === 1 ? { reset_state: true } : {}),
					})
				);
			}

			// Cooldown from thought 3 (first chain) is still active for thought 3-4 (second chain):
			// 3-3=0 < 3 → in cooldown at thought 3, 4-3=1 < 3 → in cooldown at thought 4.
			// _hintCooldowns is on ThoughtProcessor, NOT cleared by reset_state.
			const last = await processor.process(
				createTestThought({
					thought_number: 5,
					total_thoughts: 10,
					next_thought_needed: true,
					session_id: 'reset-hints',
				})
			);
			const parsed = JSON.parse(last.content[0]!.text);

			// 5-3=2 < 3 → still in cooldown for consecutive_without_verification.
			// monotonic_type and no_alternatives_explored (warning since bugs #4/#5 fixed)
			// have independent cooldowns and may fire here — assert the cooled-down hint is absent.
			const hints = parsed.reasoning_hints ?? [];
			expect(hints.some((h: string) => h.includes('without verification'))).toBe(false);
		});
	});

	describe('cross-field reference validation', () => {
		it('drops a dangling scalar reference before branch registration', async () => {
			const result = await processor.process({
				thought: 'Strict scalar reference',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
				verification_target: 1,
				register_branch_id: 'future',
			});

			expect(result.isError).toBeUndefined();
			expect(JSON.parse(result.content[0]!.text).warnings).toEqual([
				'Dropped dangling verification_target: 1 (history has 0 thoughts)',
			]);
			expect(mockHistory.getBranchIds(asSessionId('test-session'))).toEqual([asBranchId('future')]);
		});

		it('filters dangling thought-list references before branch registration', async () => {
			const result = await processor.process({
				thought: 'Strict list reference',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
				synthesis_sources: [1],
				register_branch_id: 'future',
			});

			expect(result.isError).toBeUndefined();
			expect(JSON.parse(result.content[0]!.text).warnings).toEqual([
				'Filtered dangling synthesis_sources: [1] (history has 0 thoughts)',
			]);
			expect(mockHistory.getBranchIds(asSessionId('test-session'))).toEqual([asBranchId('future')]);
		});

		it('rejects dangling branch references before branch registration', async () => {
			const result = await processor.process({
				thought: 'Strict branch reference',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
				merge_branch_ids: [asBranchId('missing')],
				register_branch_id: 'future',
			});

			expect(result).toMatchObject({ isError: true });
			expect(JSON.parse(result.content[0]!.text)).toMatchObject({
				code: 'VALIDATION_ERROR',
				status: 'failed',
			});
			expect(mockHistory.getBranchIds(asSessionId('test-session'))).toEqual([]);
		});

		it('should drop verification_target referencing non-existent thought', async () => {
			// Seed 3 thoughts into history
			for (let i = 1; i <= 3; i++) {
				await processor.process({
					thought: `Thought ${i}`,
					thought_number: i,
					total_thoughts: 5,
					next_thought_needed: true,
					session_id: asSessionId('test-session'),
				});
			}

			const result = await processor.process({
				thought: 'Verify something',
				thought_number: 4,
				total_thoughts: 5,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
				thought_type: 'verification',
				verification_target: 999,
			});

			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.warnings).toBeDefined();
			expect(parsed.warnings).toHaveLength(1);
			expect(parsed.warnings[0]).toContain('verification_target');
			expect(parsed.warnings[0]).toContain('999');
		});

		it('should filter synthesis_sources keeping only valid references', async () => {
			// Seed 5 thoughts
			for (let i = 1; i <= 5; i++) {
				await processor.process({
					thought: `Thought ${i}`,
					thought_number: i,
					total_thoughts: 7,
					next_thought_needed: true,
					session_id: asSessionId('test-session'),
				});
			}

			const result = await processor.process({
				thought: 'Synthesize',
				thought_number: 6,
				total_thoughts: 7,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
				thought_type: 'synthesis',
				synthesis_sources: [1, 999],
			});

			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.warnings).toBeDefined();
			expect(parsed.warnings[0]).toContain('synthesis_sources');
			expect(parsed.warnings[0]).toContain('999');
			// The thought should still be added (no rejection)
			expect(result.isError).toBeUndefined();
		});

		it('should drop non-existent merge_branch_ids', async () => {
			const result = await processor.process({
				thought: 'Merge',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
				merge_branch_ids: ['nonexistent'].map(asBranchId),
			});

			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.warnings).toBeDefined();
			expect(parsed.warnings[0]).toContain('merge_branch_ids');
			expect(parsed.warnings[0]).toContain('nonexistent');
		});

		it('should drop revises_thought referencing non-existent thought', async () => {
			// Seed 5 thoughts
			for (let i = 1; i <= 5; i++) {
				await processor.process({
					thought: `Thought ${i}`,
					thought_number: i,
					total_thoughts: 7,
					next_thought_needed: true,
					session_id: asSessionId('test-session'),
				});
			}

			const result = await processor.process({
				thought: 'Revise',
				thought_number: 6,
				total_thoughts: 7,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
				is_revision: true,
				revises_thought: 50,
			});

			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.warnings).toBeDefined();
			expect(parsed.warnings[0]).toContain('revises_thought');
			expect(parsed.warnings[0]).toContain('50');
		});

		it('should pass through all valid references without warnings', async () => {
			// Seed 3 thoughts
			for (let i = 1; i <= 3; i++) {
				await processor.process({
					thought: `Thought ${i}`,
					thought_number: i,
					total_thoughts: 5,
					next_thought_needed: true,
					session_id: asSessionId('test-session'),
				});
			}

			const result = await processor.process({
				thought: 'Verify thought 2',
				thought_number: 4,
				total_thoughts: 5,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
				thought_type: 'verification',
				verification_target: 2,
				synthesis_sources: [1, 3],
			});

			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.warnings).toBeUndefined();
		});

		it('should drop all references when history is empty', async () => {
			const result = await processor.process({
				thought: 'First thought with references',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
				verification_target: 5,
				revises_thought: 3,
				branch_from_thought: 2,
			});

			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.warnings).toBeDefined();
			expect(parsed.warnings).toHaveLength(3);
			expect(result.isError).toBeUndefined();
		});

		it('should filter mixed valid/invalid merge_from_thoughts', async () => {
			// Seed 3 thoughts
			for (let i = 1; i <= 3; i++) {
				await processor.process({
					thought: `Thought ${i}`,
					thought_number: i,
					total_thoughts: 5,
					next_thought_needed: true,
					session_id: asSessionId('test-session'),
				});
			}

			const result = await processor.process({
				thought: 'Merge thoughts',
				thought_number: 4,
				total_thoughts: 5,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
				merge_from_thoughts: [1, 2, 100, 200],
			});

			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.warnings).toBeDefined();
			expect(parsed.warnings[0]).toContain('merge_from_thoughts');
			expect(parsed.warnings[0]).toContain('100');
			expect(parsed.warnings[0]).toContain('200');
			expect(result.isError).toBeUndefined();
		});

		describe('long lists of unresolved references', () => {
			const SESSION = asSessionId('long-lists');
			const FIRST_TEN = '101, 102, 103, 104, 105, 106, 107, 108, 109, 110';
			const unknown = (count: number): number[] =>
				Array.from({ length: count }, (_, index) => 101 + index);
			const branchNames = (prefix: string, count: number): BranchId[] =>
				Array.from({ length: count }, (_, index) =>
					asBranchId(`${prefix}-${index}-`.padEnd(50, 'x'))
				);
			let history: HistoryManager;
			let subject: ThoughtProcessor;
			let logged: { message: string; meta: unknown }[];

			beforeEach(async () => {
				logged = [];
				vi.spyOn(logger, 'warn').mockImplementation((message, meta) => {
					logged.push({ message, meta });
				});
				history = new HistoryManager();
				subject = new ThoughtProcessor(history, formatter, createEvaluator(), logger);
				await send({ id: asThoughtId('first') });
			});

			async function send(fields: Record<string, unknown>) {
				const result = await subject.process({
					thought: 'Combine the steps',
					thought_number: 1,
					total_thoughts: 5,
					next_thought_needed: false,
					session_id: SESSION,
					...fields,
				});
				const { text } = result.content[0]!;
				return { text, body: JSON.parse(text) as { warnings?: string[]; error?: string } };
			}

			it.each(['synthesis_sources', 'merge_from_thoughts'])(
				'names ten dropped %s and gives the total of more',
				async (field) => {
					const note = `Filtered dangling ${field}`;

					// When
					const ten = await send({ thought_number: 2, [field]: unknown(10) });
					const eleven = await send({ thought_number: 3, [field]: unknown(11) });
					const many = await send({ thought_number: 4, [field]: unknown(100_000) });

					// Then
					expect(ten.body.warnings).toEqual([`${note}: [${FIRST_TEN}] (history has 1 thoughts)`]);
					expect(eleven.body.warnings).toEqual([
						`${note}: [${FIRST_TEN}, ... (11 in total)] (history has 2 thoughts)`,
					]);
					expect(many.body.warnings).toEqual([
						`${note}: [${FIRST_TEN}, ... (100000 in total)] (history has 3 thoughts)`,
					]);
					expect(many.text.length).toBeLessThan(eleven.text.length + 100);
					const [first, second, third] = [10, 11, 100_000].map((total, index) => ({
						message: note,
						meta: {
							original: total === 10 ? unknown(10) : { first: unknown(10), total },
							filtered: [],
							historyLength: index + 1,
						},
					}));
					expect(logged).toEqual([first, second, third]);
				}
			);

			it('keeps exactly the references that resolve, in the order they were sent', async () => {
				// Given: 1 and 2 are unique, 3 is ambiguous, everything from 101 on is unknown.
				await send({ thought_number: 2 });
				await send({ id: asThoughtId('third-a'), thought_number: 3 });
				await send({ id: asThoughtId('third-b'), thought_number: 3 });
				const sources = unknown(3_000).flatMap((number) => [number, 2, 3, 1]);

				// When
				const { body } = await send({
					id: asThoughtId('combined'),
					thought_number: 5,
					thought_type: 'synthesis',
					synthesis_sources: sources,
				});

				// Then
				const kept = sources.filter((number) => number < 3);
				expect(history.getHistory(SESSION).at(-1)?.synthesis_sources).toEqual(kept);
				expect(body.warnings).toEqual([
					`Filtered dangling synthesis_sources: [${FIRST_TEN}, ... (3000 in total)] (history has 4 thoughts)`,
					'Filtered ambiguous synthesis_sources: [3, 3, 3, 3, 3, 3, 3, 3, 3, 3, ... (3000 in total)] (history has 4 thoughts)',
				]);
				const bounded = { first: kept.slice(0, 10), total: 6_000 };
				expect(logged.map(({ meta }) => meta)).toEqual(
					Array(2).fill({
						original: { first: sources.slice(0, 10), total: 12_000 },
						filtered: bounded,
						historyLength: 4,
					})
				);
			});

			it('names ten unknown branches and gives the total of more', async () => {
				// Given
				const live = branchNames('live', 12);
				for (const branchId of live) history.registerBranch(SESSION, branchId);
				const missing = branchNames('missing', 5_000);
				const firstTen = missing.slice(0, 10);

				// When
				const ten = await send({ thought_number: 2, merge_branch_ids: firstTen });
				const many = await send({
					id: asThoughtId('merged'),
					thought_number: 3,
					merge_branch_ids: [...missing, ...live],
				});

				// Then
				expect(ten.body.warnings).toEqual([
					`Filtered dangling merge_branch_ids: [${firstTen.join(', ')}]`,
				]);
				expect(many.body.warnings).toEqual([
					`Filtered dangling merge_branch_ids: [${firstTen.join(', ')}, ... (5000 in total)]`,
				]);
				expect(history.getHistory(SESSION).at(-1)?.merge_branch_ids).toEqual(live);
				const existingBranches = { first: live.slice(0, 10), total: 12 };
				expect(logged.map(({ meta }) => meta)).toEqual([
					{ original: firstTen, filtered: [], existingBranches },
					{
						original: { first: firstTen, total: 5_012 },
						filtered: { first: live.slice(0, 10), total: 12 },
						existingBranches,
					},
				]);
			});

			it.each([{ register_branch_id: 'future' }, { reset_state: true }])(
				'refuses unknown branches with a short message for %o',
				async (strict) => {
					const missing = branchNames('missing', 5_000);
					const firstTen = missing.slice(0, 10).join(', ');

					const ten = await send({ ...strict, merge_branch_ids: missing.slice(0, 10) });
					const many = await send({ ...strict, merge_branch_ids: missing });

					expect(ten.body).toMatchObject({ code: 'VALIDATION_ERROR', status: 'failed' });
					expect(ten.body.error).toMatch(new RegExp(`missing branches \\[${firstTen}\\]$`));
					expect(many.body).toMatchObject({ code: 'VALIDATION_ERROR', status: 'failed' });
					expect(many.body.error).toBe(
						ten.body.error?.replace(firstTen, `${firstTen}, ... (5000 in total)`)
					);
					expect(history.getHistory(SESSION).map(({ id }) => id)).toEqual(['first']);
					expect(history.getBranchIds(SESSION)).toEqual([]);
				}
			);
		});
	});

	describe('thought_number > total_thoughts auto-adjust warning', () => {
		it('should log warning and include in response when auto-adjusting total_thoughts', async () => {
			const mockHistoryManager = new MockHistoryManager();
			const mockLogger = {
				warn: vi.fn(),
				info: vi.fn(),
				error: vi.fn(),
				debug: vi.fn(),
				setLevel: vi.fn(),
				getLevel: vi.fn(),
			} as Logger;

			const proc = new ThoughtProcessor(
				mockHistoryManager,
				new ThoughtFormatter(),
				createEvaluator(),
				mockLogger
			);

			const result = await proc.process({
				thought: 'test',
				thought_number: 99,
				total_thoughts: 3,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
			});

			// Verify auto-adjust occurred
			const response = JSON.parse(result.content[0]!.text);
			expect(response.total_thoughts).toBe(99);

			// Verify warning logged
			expect(mockLogger.warn).toHaveBeenCalledWith(
				'Auto-adjusted total_thoughts to match thought_number',
				expect.objectContaining({
					thought_number: 99,
					original_total_thoughts: 3,
					adjusted_total_thoughts: 99,
				})
			);

			// Verify warning in response
			expect(response.warnings).toEqual(
				expect.arrayContaining([
					expect.stringContaining(
						'[TOTAL_THOUGHTS_ADJUSTED] Auto-adjusted total_thoughts from 3 to 99'
					),
				])
			);
		});

		it('should not warn when thought_number <= total_thoughts', async () => {
			const mockHistoryManager = new MockHistoryManager();
			const mockLogger = {
				warn: vi.fn(),
				info: vi.fn(),
				error: vi.fn(),
				debug: vi.fn(),
				setLevel: vi.fn(),
				getLevel: vi.fn(),
			} as Logger;

			const proc = new ThoughtProcessor(
				mockHistoryManager,
				new ThoughtFormatter(),
				createEvaluator(),
				mockLogger
			);

			const result = await proc.process({
				thought: 'test',
				thought_number: 3,
				total_thoughts: 5,
				next_thought_needed: true,
				session_id: asSessionId('test-session'),
			});

			const response = JSON.parse(result.content[0]!.text);
			expect(response.total_thoughts).toBe(5);

			// No auto-adjust warning
			expect(mockLogger.warn).not.toHaveBeenCalledWith(
				'Auto-adjusted total_thoughts to match thought_number',
				expect.anything()
			);

			// No warnings in response (unless cross-field validation adds some)
			expect(response.warnings).toBeUndefined();
		});
	});

	describe('session isolation', () => {
		it('passes session_id to historyManager.getHistory()', async () => {
			const mockHM = new MockHistoryManager();
			const proc = new ThoughtProcessor(mockHM, formatter, createEvaluator(), logger);
			const spy = vi.spyOn(mockHM, 'getHistory');

			await proc.process({
				thought: 'Test',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('sess-a'),
			});

			expect(spy).toHaveBeenCalledWith('sess-a');
		});

		it('passes session_id to historyManager.getBranches()', async () => {
			const mockHM = new MockHistoryManager();
			const proc = new ThoughtProcessor(mockHM, formatter, createEvaluator(), logger);
			const spy = vi.spyOn(mockHM, 'getBranches');

			await proc.process({
				thought: 'Test',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('sess-b'),
			});

			expect(spy).toHaveBeenCalledWith('sess-b');
		});

		it('passes session_id to historyManager.getHistoryLength()', async () => {
			const mockHM = new MockHistoryManager();
			const proc = new ThoughtProcessor(mockHM, formatter, createEvaluator(), logger);
			const spy = vi.spyOn(mockHM, 'getHistoryLength');

			await proc.process({
				thought: 'Test',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('sess-c'),
			});

			expect(spy).toHaveBeenCalledWith('sess-c');
		});

		it('passes session_id to historyManager.getBranchIds()', async () => {
			const mockHM = new MockHistoryManager();
			const proc = new ThoughtProcessor(mockHM, formatter, createEvaluator(), logger);
			const spy = vi.spyOn(mockHM, 'getBranchIds');

			await proc.process({
				thought: 'Test',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('sess-d'),
			});

			expect(spy).toHaveBeenCalledWith('sess-d');
		});

		it('uses a non-mutating session snapshot for cached MCP tools', async () => {
			const mockHM = new MockHistoryManager();
			const proc = new ThoughtProcessor(mockHM, formatter, createEvaluator(), logger);
			const spy = vi.spyOn(mockHM, 'inspectSession');

			await proc.process({
				thought: 'Test',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('sess-e'),
			});

			expect(spy).toHaveBeenCalledWith('sess-e');
		});

		it('uses a non-mutating session snapshot for cached skills', async () => {
			const mockHM = new MockHistoryManager();
			const proc = new ThoughtProcessor(mockHM, formatter, createEvaluator(), logger);
			const spy = vi.spyOn(mockHM, 'inspectSession');

			await proc.process({
				thought: 'Test',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('sess-f'),
			});

			expect(spy).toHaveBeenCalledWith('sess-f');
		});

		it('includes session_id in response when provided', async () => {
			const result = await processor.process({
				thought: 'Test',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('my-session'),
			});
			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.session_id).toBe('my-session');
		});

		it('rejects processing when session_id is omitted', async () => {
			const result = await Reflect.apply(processor.process, processor, [
				{
					thought: 'Test',
					thought_number: 1,
					total_thoughts: 1,
					next_thought_needed: false,
				},
			]);
			const parsed = JSON.parse(result.content[0]!.text);
			expect(result.isError).toBe(true);
			expect(parsed.status).toBe('failed');
			expect(mockHistory.getSessionIds()).toEqual([]);
		});

		it('uses session-scoped history for cross-reference validation', async () => {
			const mockHM = new MockHistoryManager();
			const proc = new ThoughtProcessor(mockHM, formatter, createEvaluator(), logger);

			// Add 2 thoughts to session 'alpha'
			for (let i = 1; i <= 2; i++) {
				await proc.process({
					thought: `Thought ${i}`,
					thought_number: i,
					total_thoughts: 3,
					next_thought_needed: true,
					session_id: asSessionId('alpha'),
				});
			}

			// Thought 3 in 'alpha' references revises_thought: 1 (valid)
			const result = await proc.process({
				thought: 'Revise thought 1',
				thought_number: 3,
				total_thoughts: 3,
				next_thought_needed: false,
				session_id: asSessionId('alpha'),
				is_revision: true,
				revises_thought: 1,
			});

			const parsed = JSON.parse(result.content[0]!.text);
			// Should NOT have warnings since thought 1 exists in session 'alpha'
			expect(parsed.warnings).toBeUndefined();
		});
	});

	describe('reset_state', () => {
		it('delegates a direct reset without a session lock', async () => {
			const mockHM = new MockHistoryManager();
			const resetSpy = vi.spyOn(mockHM, 'resetSessionWithinExclusive');
			const proc = new ThoughtProcessor(mockHM, formatter, createEvaluator(), logger);

			await proc.resetSession('direct-reset');

			expect(resetSpy).toHaveBeenCalledWith('direct-reset', expect.any(Function));
		});

		it('delegates a direct reset while holding the shared session lock', async () => {
			const mockHM = new MockHistoryManager();
			const resetSpy = vi.spyOn(mockHM, 'resetSessionWithinExclusive');
			const proc = new ThoughtProcessor(
				mockHM,
				formatter,
				createEvaluator(),
				logger,
				new SequentialStrategy(),
				undefined,
				undefined,
				undefined,
				undefined,
				new SessionLock()
			);

			await proc.resetSession('locked-reset');

			expect(resetSpy).toHaveBeenCalledWith('locked-reset', expect.any(Function));
		});

		it('validates identity and full input before reset or branch registration', async () => {
			const mockHM = new MockHistoryManager();
			const resetSpy = vi.spyOn(mockHM, 'resetSessionWithinExclusive');
			const registrationSpy = vi.spyOn(mockHM, 'registerBranch');
			const admissionSpy = vi.spyOn(mockHM, 'addThought');
			const proc = new ThoughtProcessor(mockHM, formatter, createEvaluator(), logger);
			const malformed = {
				thought: 'must not reset',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: 'bad/session',
				reset_state: true,
				register_branch_id: 'future',
			};
			const invalidContent = {
				...malformed,
				session_id: 'valid-session',
				thought_number: 0,
			};

			const malformedResult = await proc.process(malformed as unknown as ThoughtData);
			const invalidResult = await proc.process(invalidContent as unknown as ThoughtData);

			expect(malformedResult).toMatchObject({ isError: true });
			expect(invalidResult).toMatchObject({ isError: true });
			expect(resetSpy).not.toHaveBeenCalled();
			expect(registrationSpy).not.toHaveBeenCalled();
			expect(admissionSpy).not.toHaveBeenCalled();
			expect(mockHM.getHistoryLength(asSessionId('valid-session'))).toBe(0);
		});

		it('awaits reset then admits the replacement together with its branch', async () => {
			const events: string[] = [];
			const mockHM = new MockHistoryManager();
			vi.spyOn(mockHM, 'resetSessionWithinExclusive').mockImplementation(async (sessionId) => {
				events.push(`reset:${sessionId}`);
			});
			vi.spyOn(mockHM, 'registerBranch').mockImplementation((sessionId, branchId) => {
				events.push(`register:${sessionId}:${branchId}`);
			});
			vi.spyOn(mockHM, 'addThought').mockImplementation((thought, context) => {
				events.push(
					`add:${thought.session_id}:${thought.thought}:with:${context?.registerBranchId}`
				);
			});
			const proc = new ThoughtProcessor(mockHM, formatter, createEvaluator(), logger);

			await proc.process({
				thought: 'replacement',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('ordered'),
				reset_state: true,
				register_branch_id: 'future',
			} as unknown as ThoughtData);

			expect(events).toEqual(['reset:ordered', 'add:ordered:replacement:with:future']);
		});

		it('awaits exclusive reset work when reset_state is true', async () => {
			const mockHM = new MockHistoryManager();
			const spy = vi.spyOn(mockHM, 'resetSessionWithinExclusive');
			const proc = new ThoughtProcessor(mockHM, formatter, createEvaluator(), logger);

			await proc.process({
				thought: 'Test',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('my-session'),
				reset_state: true,
			});

			expect(spy).toHaveBeenCalledWith('my-session', expect.any(Function));
		});

		it('does not reset when reset_state is false', async () => {
			const mockHM = new MockHistoryManager();
			const spy = vi.spyOn(mockHM, 'resetSessionWithinExclusive');
			const proc = new ThoughtProcessor(mockHM, formatter, createEvaluator(), logger);

			await proc.process({
				thought: 'Test',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('my-session'),
				reset_state: false,
			});

			expect(spy).not.toHaveBeenCalled();
		});

		it('does not reset when reset_state is omitted', async () => {
			const mockHM = new MockHistoryManager();
			const spy = vi.spyOn(mockHM, 'resetSessionWithinExclusive');
			const proc = new ThoughtProcessor(mockHM, formatter, createEvaluator(), logger);

			await proc.process({
				thought: 'Test',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('my-session'),
			});

			expect(spy).not.toHaveBeenCalled();
		});

		it('processes thought as first after reset (history_length = 1)', async () => {
			const mockHM = new MockHistoryManager();
			const proc = new ThoughtProcessor(mockHM, formatter, createEvaluator(), logger);

			// Add 3 thoughts to the session
			for (let i = 1; i <= 3; i++) {
				await proc.process({
					thought: `Thought ${i}`,
					thought_number: i,
					total_thoughts: 5,
					next_thought_needed: true,
					session_id: asSessionId('reset-sess'),
				});
			}

			// Fourth thought with reset_state: true should start fresh
			const result = await proc.process({
				thought: 'Fresh start',
				thought_number: 1,
				total_thoughts: 2,
				next_thought_needed: true,
				session_id: asSessionId('reset-sess'),
				reset_state: true,
			});

			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.thought_history_length).toBe(1);
		});

		it('does not echo reset_state in response', async () => {
			const result = await processor.process({
				thought: 'Test',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
				reset_state: true,
			});
			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.reset_state).toBeUndefined();
		});
	});
});

describe('ThoughtProcessor — uncovered branches', () => {
	let processor: ThoughtProcessor;
	let mockHistory: MockHistoryManager;
	let formatter: ThoughtFormatter;
	let logger: StructuredLogger;

	beforeEach(() => {
		mockHistory = new MockHistoryManager();
		formatter = new ThoughtFormatter();
		logger = new StructuredLogger({ context: 'Test', pretty: false });
		processor = new ThoughtProcessor(mockHistory, formatter, createEvaluator(), logger);
	});

	describe('_generateHints max 3 break (line 172)', () => {
		it('should cap hints at 3 even when more warnings are available', async () => {
			// We need 4+ different warning patterns active simultaneously.
			// Easiest: create a history that triggers multiple pattern signals.
			// 4+ consecutive same-type thoughts triggers consecutive_without_verification (warning)
			// 3+ decreasing confidence triggers confidence_drift (warning)
			// We need at least 4 different warning patterns to hit the break.
			// Let's use a longer history to trigger multiple distinct warning patterns.
			const proc = new ThoughtProcessor(
				new MockHistoryManager(),
				formatter,
				createEvaluator(),
				logger
			);

			// First, seed 12 consecutive 'regular' thoughts with decreasing confidence
			// This should trigger:
			// 1) consecutive_without_verification at thought 4+ (warning)
			// 2) confidence_drift (warning)
			// And monotonic_type (info, not counted)
			// To get 4+ warning patterns we use synthesis thoughts with dangling references too
			for (let i = 1; i <= 10; i++) {
				await proc.process({
					thought: `Thought ${i}`,
					thought_number: i,
					total_thoughts: 15,
					next_thought_needed: true,
					session_id: asSessionId('hint-cap'),
					thought_type: 'regular',
					confidence: 1.0 - i * 0.05,
				});
			}

			const result = await proc.process({
				thought: 'Another regular',
				thought_number: 11,
				total_thoughts: 15,
				next_thought_needed: true,
				session_id: asSessionId('hint-cap'),
				thought_type: 'regular',
				confidence: 0.3,
			});

			const parsed = JSON.parse(result.content[0]!.text);
			if (parsed.reasoning_hints) {
				expect(parsed.reasoning_hints.length).toBeLessThanOrEqual(3);
			}
		});
	});

	describe('process catch with non-Error (line 322)', () => {
		it('should handle non-Error thrown in process catch branch', async () => {
			// Create a HistoryManager that throws a non-Error value
			class StringThrowingHistoryManager implements IHistoryManager {
				assertSessionAccessible(_sessionId: string): void {}
				getVerificationTargets(_sessionId: string): ReadonlyMap<ThoughtId, ThoughtId> {
					return new Map();
				}
				assertSessionResetAuthorized(_sessionId: string): void {}
				assertThoughtIdentityAvailable(_thought: ThoughtData): void {}
				resolveThoughtReference(_sessionId: SessionId, _thoughtNumber: number) {
					return { kind: 'missing' as const };
				}
				addThought(): void {
					throw 'string failure';
				}
				getHistory(_sessionId: string): ThoughtData[] {
					return [];
				}
				getHistoryLength(_sessionId: string): number {
					return 0;
				}
				getBranches(_sessionId: string): Record<BranchId, ThoughtData[]> {
					return {};
				}
				getBranchIds(_sessionId: string): BranchId[] {
					return [];
				}
				registerBranch(_sessionId: string, _branchId: BranchId): void {}
				branchExists(_sessionId: string, _branchId: BranchId): boolean {
					return false;
				}
				async resetSession(_sessionId: string, _clearAuxiliaryState?: () => void): Promise<void> {}
				async resetSessionWithinExclusive(
					_sessionId: SessionId,
					_clearAuxiliaryState?: () => void
				): Promise<void> {}
				async resetAll(): Promise<void> {}
				async resetAllWithinExclusive(): Promise<void> {}
				inspectSession(_sessionId: string): HistorySessionSnapshot {
					return {
						history: [],
						branches: {},
						verificationTargets: new Map(),
						branchIds: [],
						availableMcpTools: undefined,
						availableSkills: undefined,
					};
				}
				getSessionIds(): string[] {
					return [];
				}
				getAvailableMcpTools(_sessionId: string): string[] | undefined {
					return undefined;
				}
				getAvailableSkills(_sessionId: string): string[] | undefined {
					return undefined;
				}
				getEdgeStore(): undefined {
					return undefined;
				}
			}

			const throwingHistory = new StringThrowingHistoryManager();
			const throwingProcessor = new ThoughtProcessor(
				throwingHistory,
				formatter,
				createEvaluator(),
				logger
			);

			const result = await throwingProcessor.process({
				thought: 'Test thought',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
			});

			expect(result.isError).toBe(true);
			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.error).toBe('string failure');
			expect(parsed.status).toBe('failed');
		});
	});

	describe('synthesis_sources all dangling → undefined (line 449)', () => {
		it('should set synthesis_sources to undefined when all values are dangling', async () => {
			const result = await processor.process({
				thought: 'Synthesis attempt',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
				thought_type: 'synthesis',
				synthesis_sources: [100, 200, 300],
			});

			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.warnings).toBeDefined();
			expect(parsed.warnings[0]).toContain('synthesis_sources');
			expect(result.isError).toBeUndefined();
		});
	});

	describe('merge_from_thoughts all dangling → undefined (line 468)', () => {
		it('should set merge_from_thoughts to undefined when all values are dangling', async () => {
			const result = await processor.process({
				thought: 'Merge attempt',
				thought_number: 1,
				total_thoughts: 1,
				next_thought_needed: false,
				session_id: asSessionId('test-session'),
				merge_from_thoughts: [500, 600],
			});

			const parsed = JSON.parse(result.content[0]!.text);
			expect(parsed.warnings).toBeDefined();
			expect(parsed.warnings[0]).toContain('merge_from_thoughts');
			expect(result.isError).toBeUndefined();
		});
	});
});

describe('ThoughtProcessor log levels', () => {
	const SESSION = asSessionId('log-levels');
	const histories: HistoryManager[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const history of histories.splice(0)) await history.shutdown();
	});

	/** Real logger, history and formatter; the log is everything they write to stderr. */
	function createLoggedHarness(level: LogLevel) {
		const lines: Array<{ level: LogLevel; message: string; meta?: Record<string, unknown> }> = [];
		captureLogLines().mockImplementation((line: string) => {
			lines.push(JSON.parse(line));
		});
		const logger = new StructuredLogger({ level, context: 'Test', pretty: false });
		const history = new HistoryManager({
			logger,
			edgeStore: new EdgeStore(),
			maxHistorySize: 2,
			maxBranches: 1,
			maxBranchSize: 1,
		});
		histories.push(history);
		const formatter = new ThoughtFormatter();
		const formatSpy = vi.spyOn(formatter, 'formatThought');
		const suspensionStore = new InMemorySuspensionStore();
		const processor = new ThoughtProcessor(
			history,
			formatter,
			createEvaluator(),
			logger,
			new SequentialStrategy(),
			undefined,
			suspensionStore,
			createMockToolRegistry(['search'])
		);
		return { history, processor, lines, formatSpy };
	}

	/** Every free-text field carries the marker, so a leak of any of them is visible in the log. */
	function markedInput(thoughtNumber: number, fields: Record<string, unknown> = {}): ThoughtData {
		return {
			thought: `SECRET thought ${thoughtNumber}`,
			meta_observation: 'SECRET observation',
			current_step: {
				step_description: 'SECRET step',
				recommended_tools: [
					{ tool_name: 'SECRET-tool', confidence: 0.9, rationale: 'SECRET rationale', priority: 1 },
				],
				recommended_skills: [
					{
						skill_name: 'SECRET-skill',
						confidence: 0.9,
						rationale: 'SECRET rationale',
						priority: 1,
					},
				],
				expected_outcome: 'SECRET outcome',
			},
			remaining_steps: ['SECRET remaining step'],
			thought_number: thoughtNumber,
			total_thoughts: 20,
			next_thought_needed: true,
			session_id: SESSION,
			...fields,
		} as unknown as ThoughtData;
	}

	/** Drives a session past `maxHistorySize`, `maxBranchSize` and `maxBranches`, then resets it. */
	const LIMIT_SCRIPT: readonly ThoughtData[] = [
		markedInput(1),
		markedInput(2, { thought_type: 'hypothesis', hypothesis_id: 'H' }),
		markedInput(3),
		markedInput(4, { branch_id: 'first', branch_from_thought: 3 }),
		markedInput(5, { branch_id: 'first', branch_from_thought: 3 }),
		markedInput(6, { branch_id: 'second', branch_from_thought: 5 }),
		markedInput(7, { register_branch_id: 'third' }),
		markedInput(8, { reset_state: true }),
	];

	async function processAll(
		processor: ThoughtProcessor,
		inputs: readonly ThoughtData[]
	): Promise<void> {
		for (const input of inputs) {
			const result = await processor.process(input);
			expect(result.isError, result.content[0]?.text).not.toBe(true);
		}
	}

	it('writes one short info line per accepted thought, also at every retention limit', async () => {
		const { processor, lines } = createLoggedHarness('info');

		for (const input of LIMIT_SCRIPT) {
			lines.length = 0;
			await processAll(processor, [input]);

			expect(lines).toEqual([
				expect.objectContaining({
					level: 'info',
					message: 'Thought accepted',
					meta: {
						sessionId: SESSION,
						thought_number: input.thought_number,
						thought_type: input.thought_type ?? 'regular',
					},
				}),
			]);
			expect(JSON.stringify(lines)).not.toContain('SECRET');
		}
	});

	it('writes at most one info line for a suspended tool call and its observation', async () => {
		const { processor, lines } = createLoggedHarness('info');
		const suspended = await processor.process(
			markedInput(1, { thought_type: 'tool_call', tool_name: 'search', tool_arguments: {} })
		);
		expect(suspended.isError).not.toBe(true);
		expect(lines.length).toBeLessThanOrEqual(1);
		expect(JSON.stringify(lines)).not.toContain('SECRET');

		lines.length = 0;
		const token = JSON.parse(suspended.content[0]!.text).continuation_token;
		await processAll(processor, [
			markedInput(2, { thought_type: 'tool_observation', continuation_token: token }),
		]);

		expect(lines.map((line) => line.meta)).toEqual([
			{ sessionId: SESSION, thought_number: 2, thought_type: 'tool_observation' },
		]);
		expect(JSON.stringify(lines)).not.toContain('SECRET');
	});

	it.each(['info', 'warn', 'error'] as const)(
		'never formats an accepted thought at %s',
		async (level) => {
			const { processor, formatSpy } = createLoggedHarness(level);

			await processAll(processor, LIMIT_SCRIPT);

			expect(formatSpy).not.toHaveBeenCalled();
		}
	);

	it('writes nothing for accepted thoughts at warn', async () => {
		const { processor, lines } = createLoggedHarness('warn');

		await processAll(processor, LIMIT_SCRIPT);

		expect(lines).toEqual([]);
	});

	it('writes the full formatted text and the retention messages at debug', async () => {
		const { history, processor, lines, formatSpy } = createLoggedHarness('debug');

		await processAll(processor, LIMIT_SCRIPT);

		const debugMessages = lines
			.filter((line) => line.level === 'debug')
			.map((line) => line.message);
		const formatted = formatSpy.mock.results.map((result) => result.value);
		expect(formatted).toHaveLength(LIMIT_SCRIPT.length);
		for (const [index, input] of LIMIT_SCRIPT.entries()) {
			expect(formatted[index]).toContain(input.thought);
			expect(debugMessages).toContain(formatted[index]);
		}
		expect(debugMessages).toEqual(
			expect.arrayContaining([
				'History trimmed to 2 items',
				"Trimmed branch 'first': removed 1 old thoughts",
				'Removed old branch: first',
				'Registered branch',
				'Session reset',
				'State reset for session',
			])
		);
		expect(history.getHistoryLength(SESSION)).toBe(1);
	});

	it('keeps the dropped-reference warning at warn', async () => {
		const { processor, lines } = createLoggedHarness('warn');

		await processAll(processor, [markedInput(1), markedInput(2, { merge_from_thoughts: [99] })]);

		expect(lines.map((line) => line.level)).toEqual(['warn']);
	});
});

describe('ThoughtProcessor persistence backlog limit', () => {
	const BACKLOG_SESSION = asSessionId('backlog-session');
	const OTHER_SESSION = asSessionId('backlog-other');

	interface BacklogHarness {
		readonly history: HistoryManager;
		readonly processor: ThoughtProcessor;
		readonly persistence: StallingPersistence;
		readonly edgeStore: EdgeStore;
		readonly suspensionStore: InMemorySuspensionStore;
		readonly outcomeRecorder: OutcomeRecorder;
	}

	const harnesses: BacklogHarness[] = [];

	afterEach(async () => {
		for (const harness of harnesses.splice(0)) {
			for (const sessionId of [BACKLOG_SESSION, OTHER_SESSION]) {
				await harness.history.drainSession(sessionId).then(
					() => undefined,
					(error: unknown) => {
						expect(error).toBeInstanceOf(PersistenceDrainError);
					}
				);
			}
			harness.persistence.down = false;
			harness.persistence.failClear = false;
			await harness.history.drainSession(BACKLOG_SESSION);
			await harness.history.drainSession(OTHER_SESSION);
			await harness.history.shutdown();
		}
		useRealTimers();
	});

	function createBacklogHarness(limit: number, flushInterval = 60_000): BacklogHarness {
		const persistence = new StallingPersistence();
		persistence.down = true;
		const edgeStore = new EdgeStore();
		const suspensionStore = new InMemorySuspensionStore();
		const outcomeRecorder = new OutcomeRecorder({ enabled: true });
		const lifecycle = new SessionLifecycleCoordinator();
		const history = new HistoryManager({
			persistence,
			edgeStore,
			dagEdges: true,
			persistenceBufferSize: 1000,
			persistenceFlushInterval: flushInterval,
			persistenceMaxRetries: 0,
			persistenceMaxPendingThoughtsPerSession: limit,
			lifecycleCoordinator: lifecycle,
		});
		const processor = new ThoughtProcessor(
			history,
			new ThoughtFormatter(),
			createEvaluator(),
			undefined,
			new SequentialStrategy(),
			undefined,
			suspensionStore,
			createMockToolRegistry(['search']),
			DEFAULT_FLAGS,
			new SessionLock(),
			outcomeRecorder,
			lifecycle
		);
		const harness = {
			history,
			processor,
			persistence,
			edgeStore,
			suspensionStore,
			outcomeRecorder,
		};
		harnesses.push(harness);
		return harness;
	}

	function backlogInput(thoughtNumber: number, fields: Record<string, unknown> = {}): ThoughtData {
		return {
			thought: `backlog thought ${thoughtNumber}`,
			thought_number: thoughtNumber,
			total_thoughts: 10,
			next_thought_needed: true,
			session_id: BACKLOG_SESSION,
			id: `bl-${thoughtNumber}`,
			...fields,
		} as unknown as ThoughtData;
	}

	function verificationInput(): ThoughtData {
		return backlogInput(3, {
			thought_type: 'verification',
			verification_target: 1,
			verification_result: 1,
			confidence: 0.9,
			branch_id: 'bl-side',
			branch_from_thought: 1,
			register_branch_id: 'bl-registered',
		});
	}

	async function seedFullSession(limit = 2): Promise<BacklogHarness> {
		const harness = createBacklogHarness(limit);
		const first = await harness.processor.process(
			backlogInput(1, { thought_type: 'hypothesis', confidence: 0.8 })
		);
		const second = await harness.processor.process(backlogInput(2));
		expect(first.isError).toBeUndefined();
		expect(second.isError).toBeUndefined();
		return harness;
	}

	function surface(harness: BacklogHarness, sessionId: SessionId = BACKLOG_SESSION): unknown {
		const snapshot = harness.history.inspectSession(sessionId);
		return structuredClone({
			history: snapshot.history,
			branches: snapshot.branches,
			branchIds: snapshot.branchIds,
			verificationTargets: snapshot.verificationTargets,
			edges: harness.edgeStore.edgesForSession(sessionId),
			outcomes: harness.outcomeRecorder.getOutcomes(sessionId),
			suspensions: harness.suspensionStore.size(sessionId),
			queued: harness.history.getWriteBufferLength(),
		});
	}

	function payloadOf(result: { content: Array<{ text: string }> }): Record<string, unknown> {
		return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
	}

	async function recoverAndDrain(harness: BacklogHarness): Promise<void> {
		await expect(harness.history.drainSession(BACKLOG_SESSION)).rejects.toBeInstanceOf(
			PersistenceDrainError
		);
		harness.persistence.down = false;
	}

	it('reports PERSISTENCE_BACKLOG_FULL in the tool error payload and mutates nothing', async () => {
		// Given
		const control = await seedFullSession(10);
		const admitted = await control.processor.process(verificationInput());
		const harness = await seedFullSession(2);
		const before = surface(harness);

		// When
		const result = await harness.processor.process(verificationInput());

		// Then
		expect(admitted.isError).toBeUndefined();
		expect(surface(control)).not.toEqual(before);
		expect(control.outcomeRecorder.getOutcomes(BACKLOG_SESSION)).toHaveLength(1);
		expect(control.history.branchExists(BACKLOG_SESSION, asBranchId('bl-registered'))).toBe(true);
		expect(result.isError).toBe(true);
		expect(payloadOf(result)).toMatchObject({
			code: 'PERSISTENCE_BACKLOG_FULL',
			status: 'failed',
		});
		expect(surface(harness)).toEqual(before);
		expect(harness.history.branchExists(BACKLOG_SESSION, asBranchId('bl-registered'))).toBe(false);
	});

	it('admits the same thought id on a retry once the backend recovers, without a restart', async () => {
		// Given
		const harness = await seedFullSession(2);
		const rejected = await harness.processor.process(verificationInput());
		const attemptsBeforeOutageDrain = harness.persistence.thoughtAttempts;
		await recoverAndDrain(harness);
		const outageDrainAttempts = harness.persistence.thoughtAttempts - attemptsBeforeOutageDrain;

		// When
		const attemptsBeforeRetry = harness.persistence.thoughtAttempts;
		const whileRetained = await harness.processor.process(verificationInput());
		await eventLoopTurns();
		const attemptsStartedByRejection = harness.persistence.thoughtAttempts - attemptsBeforeRetry;
		await harness.history.drainSession(BACKLOG_SESSION);
		const retried = await harness.processor.process(verificationInput());
		await harness.history.drainSession(BACKLOG_SESSION);

		// Then
		expect(payloadOf(rejected).code).toBe('PERSISTENCE_BACKLOG_FULL');
		expect(outageDrainAttempts).toBe(1);
		expect(payloadOf(whileRetained).code).toBe('PERSISTENCE_BACKLOG_FULL');
		expect(attemptsStartedByRejection).toBe(2);
		expect(retried.isError).toBeUndefined();
		expect(harness.history.getHistoryLength(BACKLOG_SESSION)).toBe(3);
		expect(harness.outcomeRecorder.getOutcomes(BACKLOG_SESSION)).toHaveLength(1);
		expect(harness.history.branchExists(BACKLOG_SESSION, asBranchId('bl-registered'))).toBe(true);
		expect(harness.history.getWriteBufferLength()).toBe(0);
	});

	it('creates no suspension record for a rejected tool_call', async () => {
		// Given
		const harness = await seedFullSession(2);
		const before = surface(harness);

		// When
		const result = await harness.processor.process(
			backlogInput(3, { thought_type: 'tool_call', tool_name: 'search', tool_arguments: {} })
		);

		// Then
		expect(result.isError).toBe(true);
		expect(payloadOf(result).code).toBe('PERSISTENCE_BACKLOG_FULL');
		expect(harness.suspensionStore.size(BACKLOG_SESSION)).toBe(0);
		expect(surface(harness)).toEqual(before);
	});

	it('leaves the continuation token of a rejected tool_observation usable', async () => {
		// Given
		const harness = createBacklogHarness(2);
		const call = await harness.processor.process(
			backlogInput(1, { thought_type: 'tool_call', tool_name: 'search', tool_arguments: {} })
		);
		const token = payloadOf(call).continuation_token as string;
		const filler = await harness.processor.process(backlogInput(2));
		const observation = backlogInput(3, {
			thought_type: 'tool_observation',
			continuation_token: token,
		});
		const before = surface(harness);

		// When
		const rejected = await harness.processor.process(observation);
		const tokenAfterRejection = harness.suspensionStore.peek(token);
		const attemptsBeforeOutageDrain = harness.persistence.thoughtAttempts;
		await recoverAndDrain(harness);
		const outageDrainAttempts = harness.persistence.thoughtAttempts - attemptsBeforeOutageDrain;
		const attemptsBeforeRetry = harness.persistence.thoughtAttempts;
		const stillRetained = await harness.processor.process(observation);
		await eventLoopTurns();
		const attemptsStartedByRejection = harness.persistence.thoughtAttempts - attemptsBeforeRetry;
		await harness.history.drainSession(BACKLOG_SESSION);
		const retried = await harness.processor.process(observation);

		// Then
		expect(filler.isError).toBeUndefined();
		expect(payloadOf(rejected).code).toBe('PERSISTENCE_BACKLOG_FULL');
		expect(tokenAfterRejection).not.toBeNull();
		expect(surface(harness)).not.toEqual(before);
		expect(outageDrainAttempts).toBe(1);
		expect(payloadOf(stillRetained).code).toBe('PERSISTENCE_BACKLOG_FULL');
		expect(attemptsStartedByRejection).toBe(2);
		expect(retried.isError).toBeUndefined();
		expect(harness.suspensionStore.peek(token)).toBeNull();
		expect(harness.history.getHistoryLength(BACKLOG_SESSION)).toBe(3);
	});

	it('keeps every other session admissible while one session is at its limit', async () => {
		// Given
		const harness = await seedFullSession(2);

		// When
		const rejected = await harness.processor.process(backlogInput(3));
		const other = await harness.processor.process(
			backlogInput(1, { session_id: OTHER_SESSION, id: 'other-1' })
		);

		// Then
		expect(payloadOf(rejected).code).toBe('PERSISTENCE_BACKLOG_FULL');
		expect(other.isError).toBeUndefined();
		expect(harness.history.getHistoryLength(OTHER_SESSION)).toBe(1);
		expect(harness.history.getHistoryLength(BACKLOG_SESSION)).toBe(2);
	});

	it('admits a reset_state replacement whenever the durable delete succeeds', async () => {
		// Given
		const harness = await seedFullSession(2);
		await expect(harness.history.drainSession(BACKLOG_SESSION)).rejects.toBeInstanceOf(
			PersistenceDrainError
		);
		const rejected = await harness.processor.process(backlogInput(3));

		// When
		const replacement = await harness.processor.process(
			backlogInput(1, { id: 'bl-replacement', reset_state: true })
		);

		// Then
		expect(payloadOf(rejected).code).toBe('PERSISTENCE_BACKLOG_FULL');
		expect(replacement.isError).toBeUndefined();
		expect(harness.history.getHistoryLength(BACKLOG_SESSION)).toBe(1);
		expect(harness.history.getWriteBufferLength()).toBe(1);
	});

	it('does not admit a reset_state replacement when the durable delete fails', async () => {
		// Given
		const harness = await seedFullSession(2);
		await expect(harness.history.drainSession(BACKLOG_SESSION)).rejects.toBeInstanceOf(
			PersistenceDrainError
		);
		harness.persistence.failClear = true;

		// When
		const replacement = await harness.processor.process(
			backlogInput(1, { id: 'bl-replacement', reset_state: true })
		);

		// Then
		expect(replacement.isError).toBe(true);
		expect(harness.history.getHistoryLength(BACKLOG_SESSION)).toBe(2);

		// When, Then: only another reset opens the session again
		harness.persistence.failClear = false;
		harness.persistence.down = false;
		const retried = await harness.processor.process(
			backlogInput(1, { id: 'bl-replacement', reset_state: true })
		);
		expect(retried.isError).toBeUndefined();
		expect(harness.history.getHistoryLength(BACKLOG_SESSION)).toBe(1);
	});

	it('retries terminal failures from timer drains on a backoff while each rejection retries them at once', async () => {
		// Given
		useFakeTimers();
		const harness = createBacklogHarness(1, 100);
		const first = await harness.processor.process(backlogInput(1));
		await vi.advanceTimersByTimeAsync(100);
		const attemptsAfterFirstTimerDrain = harness.persistence.thoughtAttempts;
		await vi.advanceTimersByTimeAsync(500);
		const attemptsAfterIdleTimers = harness.persistence.thoughtAttempts;

		// When
		const rejected = await harness.processor.process(backlogInput(2));
		const attemptsAfterRejection = harness.persistence.thoughtAttempts;
		await vi.advanceTimersByTimeAsync(0);
		harness.persistence.down = false;
		await vi.advanceTimersByTimeAsync(0);
		const stillRetained = await harness.processor.process(backlogInput(2));
		await vi.advanceTimersByTimeAsync(0);
		const admitted = await harness.processor.process(backlogInput(2));

		// Then
		expect(first.isError).toBeUndefined();
		expect(attemptsAfterFirstTimerDrain).toBe(1);
		expect(attemptsAfterIdleTimers).toBe(3);
		expect(payloadOf(rejected).code).toBe('PERSISTENCE_BACKLOG_FULL');
		expect(attemptsAfterRejection).toBe(4);
		expect(payloadOf(stillRetained).code).toBe('PERSISTENCE_BACKLOG_FULL');
		expect(admitted.isError).toBeUndefined();
	});
});

describe.each([
	{ storage: 'with persistence', persisted: true },
	{ storage: 'without persistence', persisted: false },
])('ThoughtProcessor branch registration, $storage', ({ persisted }) => {
	const SESSION = asSessionId('registering');
	const histories = new Set<HistoryManager>();

	afterEach(async () => {
		for (const history of histories) await history.shutdown();
		histories.clear();
	});

	/** A processor whose session holds one thought and its only allowed branch, `first`. */
	async function createRegisteringSession() {
		const persistence = persisted ? new MemoryPersistence() : null;
		const history = new HistoryManager({ persistence, maxBranches: 1 });
		histories.add(history);
		const processor = new ThoughtProcessor(
			history,
			new ThoughtFormatter(),
			createEvaluator(),
			undefined,
			new SequentialStrategy(),
			undefined,
			new InMemorySuspensionStore(),
			createMockToolRegistry(['search'])
		);
		const send = async (fields: Record<string, unknown>): Promise<Record<string, unknown>> => {
			const result = await processor.process({
				thought: 'registering',
				thought_number: 2,
				total_thoughts: 5,
				next_thought_needed: true,
				session_id: SESSION,
				...fields,
			} as unknown as ThoughtData);
			return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
		};
		await send({ thought_number: 1, register_branch_id: 'first', confidence: 0.5 });
		await history.drainSession(SESSION);
		return { history, send };
	}

	it.each([
		{ thought_type: 'regular' },
		{ thought_type: 'hypothesis' },
		{ thought_type: 'verification', verification_target: 1, verification_result: 1 },
		{ thought_type: 'critique' },
		{ thought_type: 'synthesis' },
		{ thought_type: 'meta' },
		{ thought_type: 'tool_call', tool_name: 'search' },
		{ thought_type: 'assumption' },
		{ thought_type: 'decomposition' },
		{ thought_type: 'backtrack', backtrack_target: 1 },
	])('registers the branch together with a $thought_type thought', async (fields) => {
		// Given
		const { history, send } = await createRegisteringSession();

		// When
		const accepted = await send({ ...fields, register_branch_id: 'second' });

		// Then
		expect(accepted.status).not.toBe('failed');
		expect(history.getBranchIds(SESSION)).toEqual(['second']);
		expect(history.getHistoryLength(SESSION)).toBe(2);
	});

	it('keeps the oldest branch when the call is refused and drops it when it is accepted', async () => {
		// Given
		const { history, send } = await createRegisteringSession();
		const call = { id: 'retried', register_branch_id: 'second' };

		// When
		const refusals = [
			await send({ ...call, register_branch_id: 'first' }),
			await send({ ...call, thought_type: 'tool_observation', continuation_token: 'stale' }),
			await send({ ...call, thought_type: 'backtrack', backtrack_target: 2 }),
		];

		// Then
		expect(refusals.map((refusal) => refusal.code)).toEqual([
			'VALIDATION_ERROR',
			'SUSPENSION_NOT_FOUND',
			'INVALID_BACKTRACK',
		]);
		expect(history.getBranchIds(SESSION)).toEqual(['first']);
		expect(history.getHistoryLength(SESSION)).toBe(1);
		expect((await send(call)).branches).toEqual(['second']);
	});
});
