import type { AddressInfo } from 'node:net';
import { createApp } from '../../src/app.ts';

// The second API process for the cross-process race test. Arguments: the database path and the fixed clock.
const [dbPath = '', now = ''] = process.argv.slice(2);
const write = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

const app = createApp({ dbPath, now: () => Number(now), log: write });
app.server.listen(0, '127.0.0.1', () => write({ listening: (app.server.address() as AddressInfo).port }));
