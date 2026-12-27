import { defineConfig } from '@rsbuild/core';

/**
 * Rsbuild config for bundling the CLI entry point (src/cli.ts) into a single file.
 *
 * Build order:
 * 1. rslib build → produces all library files in dist/ (bundleless)
 * 2. rsbuild build -c rsbuild.config.ts → bundles CLI, overwrites dist/cli.js
 * 3. postbuild script → injects shebang + chmod
 *
 * Externalization strategy:
 * - npm dependencies → externalized (resolved from node_modules at runtime)
 * - Node.js builtins → externalized
 * - lib, the HTTP transport and the logger → externalized (resolve to rslib output in dist/). They
 *   share the request context of src/context/RequestContext.ts: the transport sets the owner and the
 *   core reads it. A copy inside cli.js would be a second context that the core never sees.
 *   The logger also owns the one bounded writer for stderr, which has to know the lines of both.
 * - Other local files → bundled into cli.js, so they must not hold state that dist/lib.js shares
 *
 * A local external is matched by the specifier in the source and emitted unchanged, so it must be
 * imported from a file directly in src/ to resolve next to dist/cli.js.
 */
export default defineConfig({
	source: {
		entry: {
			cli: './src/cli.ts',
		},
	},
	output: {
		target: 'node',
		cleanDistPath: false,
		distPath: {
			root: './dist',
		},
		filename: {
			js: '[name].js',
		},
		sourceMap: false,
	},
	tools: {
		rspack: (config) => {
			// ESM output
			config.output = {
				...config.output,
				module: true,
				chunkFormat: 'module',
				chunkLoading: 'import',
				library: { type: 'module' },
				asyncChunks: false,
			};

			config.experiments = {
				...config.experiments,
				outputModule: true,
			};

			// Preserve import.meta.url — don't replace with build-time paths
			config.node = {
				__filename: false,
				__dirname: false,
			};

			// Don't evaluate import.meta expressions at build time
			const existingParser = config.module?.parser ?? {};
			config.module = {
				...config.module,
				parser: {
					...existingParser,
					javascript: {
						// eslint-disable-next-line @typescript-eslint/no-explicit-any
						...(existingParser as any).javascript,
						importMeta: false,
					},
				},
			};

			config.externals = [
				// npm dependencies
				/^(@tmcp|tmcp|chalk|valibot|chokidar|yaml|better-sqlite3)/,
				// Node.js builtins
				/^node:/,
				// Local files that share the request context — one copy each, from the rslib build
				'./lib.js',
				'./logger/StructuredLogger.js',
				'./transport/StreamableHttpTransport.js',
			];

			// Single output file — no code splitting
			config.optimization = {
				...config.optimization,
				splitChunks: false,
			};

			return config;
		},
	},
});
