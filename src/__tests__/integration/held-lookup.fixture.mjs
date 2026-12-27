// Preloaded into the built CLI with `node --import`: the HTTP listener cannot open until SIGUSR2,
// because the lookup of its host waits.
import dns from 'node:dns';

const { lookup } = dns;
dns.lookup = (...request) => {
	process.once('SIGUSR2', () => lookup(...request));
	process.stderr.write('lookup held\n');
};
