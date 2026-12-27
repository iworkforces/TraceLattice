import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Lets a plain Node process run this repository's TypeScript source without a build:
// `node --import <this file> <script>`. Bun does the same by itself. With TRANSPILED_SOURCE_DIR set
// to an existing directory, one process transpiles and the ones started after it reuse the result.

const SOURCE_ROOT = new URL('../../', import.meta.url).href;
const cacheDirectory = process.env.TRANSPILED_SOURCE_DIR;
const require = createRequire(import.meta.url);

function transpile(url) {
	const ts = require('typescript');
	const compilerOptions = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext };
	const source = readFileSync(fileURLToPath(url), 'utf8');
	return ts.transpileModule(source, { compilerOptions }).outputText;
}

function transpiled(url) {
	if (cacheDirectory === undefined) return transpile(url);
	const cached = join(cacheDirectory, `${encodeURIComponent(url.slice(SOURCE_ROOT.length))}.js`);
	try {
		return readFileSync(cached, 'utf8');
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
	}
	const output = transpile(url);
	writeFileSync(cached, output);
	return output;
}

registerHooks({
	resolve(specifier, context, nextResolve) {
		const fromSource = context.parentURL?.startsWith(SOURCE_ROOT) && specifier.startsWith('.');
		return nextResolve(fromSource ? specifier.replace(/\.js$/, '.ts') : specifier, context);
	},
	load(url, context, nextLoad) {
		if (!url.startsWith(SOURCE_ROOT) || !url.endsWith('.ts')) return nextLoad(url, context);
		return { format: 'module', source: transpiled(url), shortCircuit: true };
	},
});
