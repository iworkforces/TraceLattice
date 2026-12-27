import { HttpTransport } from '../../transport/HttpTransport.js';
import { StreamableHttpTransport } from '../../transport/StreamableHttpTransport.js';

// Connects one transport to a port that is taken, reports the error and does nothing else. The
// process ends only if the failed transport leaves nothing behind that keeps it alive.

const transports = { HTTP: HttpTransport, 'Streamable HTTP': StreamableHttpTransport };
const [name, port] = process.argv.slice(2);
const transport = new transports[name]({ host: '127.0.0.1', port: Number(port) });

await transport.connect({}).catch((error) => process.stdout.write(error.code));
