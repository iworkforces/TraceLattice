import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
	cleanupShutdownFixtures,
	createTemporaryDirectory,
	type RunningProcess,
	sendThought,
	spawnCli,
	withDeadline,
} from './ShutdownContractHarness.js';

/** Far more than a pipe or a socket pair holds, so its end has to wait for the reader. */
const LONG_ERROR = /<begin>x{400000}<end>/;

afterEach(async () => {
	await cleanupShutdownFixtures();
}, 30_000);

/** A CLI that refuses its config file with an error as long as `LONG_ERROR`. */
async function spawnRefusedCli(settings: NodeJS.ProcessEnv = {}): Promise<RunningProcess> {
	const directory = await createTemporaryDirectory('tracelattice-cli-stderr-');
	const configPath = join(directory, 'config.json');
	const dagEdges = `<begin>${'x'.repeat(400_000)}<end>`;
	await writeFile(configPath, JSON.stringify({ features: { dagEdges } }));
	return spawnCli({ TRACELATTICE_CONFIG: configPath, ...settings });
}

async function spawnStdioCli(settings: NodeJS.ProcessEnv = {}): Promise<RunningProcess> {
	const directory = await createTemporaryDirectory('tracelattice-cli-stderr-');
	const running = spawnCli({ TRACELATTICE_CONFIG: join(directory, 'absent.json'), ...settings });
	await withDeadline(running.waitForStderr('running on stdio'), 20_000, 'stdio readiness');
	return running;
}

/** A stdio CLI whose transport cannot stop and fails with an error as long as `LONG_ERROR`. */
async function spawnCliWithFailingStop(settings: NodeJS.ProcessEnv = {}): Promise<RunningProcess> {
	const preload = new URL('./failing-stdio-stop.fixture.mjs', import.meta.url).href;
	const running = await spawnStdioCli({ NODE_OPTIONS: `--import=${preload}`, ...settings });
	await sendThought(running, 'ready', {
		session_id: 'failing-stop',
		thought: 'answered before the stop',
		thought_number: 1,
		total_thoughts: 1,
	});
	return running;
}

/** The exit of the process alone: its stderr stays open while the parent does not read it. */
async function exitOf({ child }: RunningProcess): Promise<unknown[]> {
	return withDeadline(once(child, 'exit'), 20_000, 'CLI exit with an unread stderr');
}

describe('built CLI with a reader on stderr', () => {
	it('writes a fatal startup error completely before it exits with code 1', async () => {
		const running = await spawnRefusedCli();

		expect(await withDeadline(running.exited, 20_000, 'refused start')).toEqual({
			code: 1,
			signal: null,
		});
		expect(running.stderr()).toContain('Fatal error running server');
		expect(running.stderr()).toMatch(LONG_ERROR);
		expect(running.stdout()).toBe('');
	});

	it('writes a shutdown failure completely before it exits with code 1', async () => {
		const running = await spawnCliWithFailingStop();

		running.child.kill('SIGTERM');

		expect(await withDeadline(running.exited, 20_000, 'failed shutdown')).toEqual({
			code: 1,
			signal: null,
		});
		const report = running.stderr().trimEnd().split('\n').at(-1) ?? '';
		expect(JSON.parse(report)).toMatchObject({ level: 'error', message: 'CLI shutdown failed' });
		expect(report).toMatch(LONG_ERROR);
	});

	it('writes the held lines of a reader that comes back at shutdown', async () => {
		const running = await spawnStdioCli({ TRACELATTICE_LOG_LEVEL: 'debug' });
		running.child.stderr.pause();
		for (let call = 1; call <= 40; call++) {
			await sendThought(running, `held-${call}`, {
				session_id: 'held-lines',
				thought: `${'x'.repeat(10_000)}<thought ${call}>`,
				thought_number: call,
				total_thoughts: 40,
			});
		}
		expect(running.stderr()).not.toContain('<thought 40>');

		running.child.kill('SIGTERM');
		running.child.stderr.resume();

		expect(await withDeadline(running.exited, 20_000, 'clean shutdown')).toEqual({
			code: 0,
			signal: null,
		});
		const lines = running.stderr().trimEnd().split('\n');
		const thoughts = lines.flatMap((line) => line.match(/(?<=<thought )\d+(?=>)/) ?? []);
		expect([...new Set(thoughts)]).toEqual(
			Array.from({ length: 40 }, (_, index) => `${index + 1}`)
		);
		expect(JSON.parse(lines.at(-1) ?? '')).toMatchObject({
			message: 'Server stopped, watchers cleaned up',
		});
	});
});

describe('built CLI with nobody reading a full stderr', () => {
	it('exits with code 1 after a fatal startup error', async () => {
		const running = await spawnRefusedCli();
		running.child.stderr.pause();

		expect(await exitOf(running)).toEqual([1, null]);
	});

	it('exits with code 1 after a shutdown failure', async () => {
		const running = await spawnCliWithFailingStop({ TRACELATTICE_SHUTDOWN_DEADLINE_MS: '500' });
		running.child.stderr.pause();

		running.child.kill('SIGTERM');

		expect(await exitOf(running)).toEqual([1, null]);
	});
});
