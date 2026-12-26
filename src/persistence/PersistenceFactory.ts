import type { PersistenceBackend, PersistenceConfig } from '../contracts/PersistenceBackend.js';
import type { Logger } from '../logger/StructuredLogger.js';

/** What the server lends a backend. Configuration cannot set or replace any of it. */
export interface PersistenceBackendServices {
	readonly logger?: Logger;
}

/**
 * Create a persistence backend based on the provided configuration.
 *
 * Uses dynamic imports to avoid loading unused backends,
 * keeping the factory decoupled from concrete implementations.
 *
 * @param config - Persistence configuration
 * @param services - Server services the backend reports to
 * @returns A configured persistence backend, or null if disabled
 *
 * @example
 * ```typescript
 * const backend = createPersistenceBackend({
 *   enabled: true,
 *   backend: 'file',
 *   options: { dataDir: './data' }
 * });
 * ```
 */
export async function createPersistenceBackend(
	config: PersistenceConfig,
	services: PersistenceBackendServices = {}
): Promise<PersistenceBackend | null> {
	if (!config.enabled) {
		return null;
	}

	switch (config.backend) {
		case 'file': {
			const { FilePersistence } = await import('./FilePersistence.js');
			return await FilePersistence.create({ ...config.options, logger: services.logger });
		}

		case 'sqlite': {
			const { SqlitePersistence } = await import('./SqlitePersistence.js');
			return await SqlitePersistence.create(config.options);
		}

		case 'memory': {
			const { MemoryPersistence } = await import('./MemoryPersistence.js');
			return new MemoryPersistence({
				maxHistorySize: config.options?.maxHistorySize,
				persistBranches: config.options?.persistBranches,
			});
		}

		default:
			throw new Error(`Unknown persistence backend: ${config.backend}`);
	}
}
