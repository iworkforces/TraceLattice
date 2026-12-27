// Preloaded into the built CLI with `node --import`: its stdio transport fails to stop with an error
// that is longer than a pipe holds.
import { StdioTransport } from '@tmcp/transport-stdio';

StdioTransport.prototype.close = async () => {
	throw new Error(`<begin>${'x'.repeat(400_000)}<end>`);
};
