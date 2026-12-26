// Preloaded into the built CLI with `node --import`: writes to stdout on SIGUSR2, as a dependency of a
// server in HTTP mode could do at any time.
process.on('SIGUSR2', () => process.stdout.write('written by a dependency\n'));
