import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createApp, type App, type AppOptions } from '../src/app.ts';
import type { LogEntry } from '../src/observability.ts';
import { ids } from '../src/seed.ts';

/** 08:00 on Monday 14 December 2026 in Ho Chi Minh City, where the test clock starts. */
export const NOW = Date.parse('2026-12-14T01:00:00Z');

/** A local time at the Saigon dealership in December 2026, formatted the way the API returns it. */
export function saigon(day: number, hour: number, minute = 0): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `2026-12-${pad(day)}T${pad(hour)}:${pad(minute)}:00+07:00`;
}

export function booking(
  serviceTypeId: string,
  startTime: string,
  vehicleId: string = ids.huyVinFastVf8,
  customerId: string = ids.customerHuy,
  dealershipId: string = ids.saigon,
) {
  return { dealershipId, customerId, vehicleId, serviceTypeId, startTime };
}

export interface TestApi extends AsyncDisposable {
  readonly app: App;
  readonly url: string;
  readonly dbPath: string;
  readonly logs: LogEntry[];
  advance(minutes: number): void;
  book(body: unknown, idempotencyKey?: string): Promise<Response>;
  get(path: string, headers?: Record<string, string>): Promise<Response>;
  post(path: string): Promise<Response>;
}

/** Starts the API on a free port with a fresh, seeded database, a fixed clock and captured logs. */
export async function startApi(options: Partial<AppOptions> = {}): Promise<TestApi> {
  const directory = mkdtempSync(join(tmpdir(), 'scheduler-test-'));
  const dbPath = join(directory, 'scheduler.db');
  const logs: LogEntry[] = [];
  let now = NOW;
  const app = createApp({ dbPath, now: () => now, log: (entry) => logs.push(entry), ...options });
  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  return {
    app,
    url,
    dbPath,
    logs,
    advance: (minutes) => {
      now += minutes * 60_000;
    },
    book: (body, idempotencyKey) => bookAt(url, body, idempotencyKey),
    get: (path, headers) => fetch(url + path, { headers }),
    post: (path) => fetch(url + path, { method: 'POST' }),
    async [Symbol.asyncDispose]() {
      await app.close();
      rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

export function bookAt(url: string, body: unknown, idempotencyKey?: string): Promise<Response> {
  return fetch(`${url}/api/v1/appointments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(idempotencyKey === undefined ? {} : { 'Idempotency-Key': idempotencyKey }) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/** The JSON body. Tests read it loosely and let the assertions pin down the shape. */
export async function read(response: Response): Promise<any> {
  return response.json();
}

export function countAppointments(api: TestApi): number {
  return Number(api.app.store.db.prepare('SELECT COUNT(*) AS n FROM appointments').get()?.['n']);
}

/** Adds a customer with many vehicles, for races that need many requests that are each valid on their own. */
export function addFleet(api: TestApi, count: number): { customerId: string; vehicleIds: string[] } {
  const customerId = randomUUID();
  const { db } = api.app.store;
  db.prepare('INSERT INTO customers (id, full_name, email) VALUES (?, ?, ?)').run(customerId, 'Fleet Customer', 'fleet@example.com');
  const insert = db.prepare('INSERT INTO vehicles (id, customer_id, vin, make, model, year) VALUES (?, ?, ?, ?, ?, ?)');
  const vehicleIds = Array.from({ length: count }, (_, i) => {
    const vehicleId = randomUUID();
    insert.run(vehicleId, customerId, `FLEET${String(i).padStart(12, '0')}`, 'Toyota', 'Hiace', 2024);
    return vehicleId;
  });
  return { customerId, vehicleIds };
}

export interface ServerProcess extends AsyncDisposable {
  readonly url: string;
  readonly logs: LogEntry[];
}

/** Runs the API in a second process on the same database file, like a second instance behind a load balancer. */
export async function startServerProcess(dbPath: string): Promise<ServerProcess> {
  const child = spawn(process.execPath, [join(import.meta.dirname, 'fixtures', 'serve.ts'), dbPath, String(NOW)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const logs: LogEntry[] = [];
  const port = await new Promise<number>((resolve, reject) => {
    void exited.then(() => reject(new Error('The server process exited before it started listening.')));
    createInterface({ input: child.stdout }).on('line', (line) => {
      const message = JSON.parse(line) as LogEntry;
      if (typeof message['listening'] === 'number') {
        resolve(message['listening']);
      } else {
        logs.push(message);
      }
    });
  });

  return {
    url: `http://127.0.0.1:${port}`,
    logs,
    async [Symbol.asyncDispose]() {
      child.kill();
      await exited;
    },
  };
}
