import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { test } from 'node:test';
import { ids } from '../src/seed.ts';
import { booking, read, saigon, startApi } from './helpers.ts';

test('the liveness probe reports healthy', async () => {
  await using api = await startApi();

  const response = await api.get('/health/live');

  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'Healthy');
});

test('error responses are problem details carrying the trace id from the response header', async () => {
  await using api = await startApi();

  const response = await api.book(booking(ids.oilChange, saigon(20, 9)));

  assert.equal(response.status, 422);
  assert.equal(response.headers.get('content-type'), 'application/problem+json');
  const traceId = response.headers.get('x-trace-id');
  assert.match(traceId ?? '', /^[0-9a-f]{32}$/);
  const problem = await read(response);
  assert.equal(problem.traceId, traceId);
  assert.equal(problem.status, 422);
  assert.equal(problem.code, 'outside_opening_hours');
});

test('continues the caller\'s W3C trace, and every log entry of the request carries it, without personal data', async () => {
  await using api = await startApi();
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

  const response = await fetch(`${api.url}/api/v1/appointments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
    body: JSON.stringify(booking(ids.oilChange, saigon(15, 9))),
  });

  assert.equal(response.status, 201);
  assert.equal(response.headers.get('x-trace-id'), traceId);
  assert.deepEqual(
    api.logs.map((entry) => [entry.event ?? entry.message, entry.traceId]),
    [
      [1001, traceId],
      ['HTTP request', traceId],
    ],
  );
  assert.doesNotMatch(JSON.stringify(api.logs), /Pham Quoc Huy|huy\.pham@example\.com|RLLVF8AE5RH000101/);
});

test('a request target that is not a valid URL gets a 400, and the server keeps serving', async () => {
  await using api = await startApi();
  const { port } = new URL(api.url);

  const reply = await new Promise<string>((resolve, reject) => {
    let received = '';
    const socket = connect(Number(port), '127.0.0.1', () => {
      socket.end('GET //host:99999/x HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    });
    socket.on('data', (chunk) => (received += chunk.toString())).on('end', () => resolve(received)).on('error', reject);
  });

  assert.match(reply, /^HTTP\/1\.1 400 /);
  assert.equal((await api.get('/health/live')).status, 200);
});

test('the metrics endpoint exposes booking outcomes', async () => {
  await using api = await startApi();
  await api.book(booking(ids.oilChange, saigon(15, 9)));
  await api.book(booking(ids.oilChange, saigon(20, 9)));

  const metrics = await (await api.get('/metrics')).text();

  assert.match(metrics, /scheduler_bookings_total\{outcome="confirmed",reason="none"\} 1/);
  assert.match(metrics, /scheduler_bookings_total\{outcome="rejected",reason="outside_opening_hours"\} 1/);
  assert.match(metrics, /scheduler_booking_duration_seconds_count 2/);
});

test('reference data endpoints expose the sample data', async () => {
  await using api = await startApi();

  const dealerships = await read(await api.get('/api/v1/dealerships'));
  const serviceTypes = await read(await api.get('/api/v1/service-types'));
  const technicians = await read(await api.get(`/api/v1/dealerships/${ids.saigon}/technicians`));
  const bays = await read(await api.get(`/api/v1/dealerships/${ids.saigon}/service-bays`));
  const customers: { vehicles: unknown[] }[] = await read(await api.get('/api/v1/customers'));

  assert.equal(dealerships.length, 2);
  assert.equal(serviceTypes.length, 5);
  assert.equal(technicians.length, 3);
  assert.equal(bays.length, 4);
  assert.equal(customers.reduce((total, customer) => total + customer.vehicles.length, 0), 5);
  assert.equal((await api.get('/api/v1/dealerships/99999999-9999-9999-9999-999999999999/technicians')).status, 404);
});

test('unknown routes return 404 and known routes with the wrong method return 405', async () => {
  await using api = await startApi();

  assert.equal((await api.get('/api/v1/nothing-here')).status, 404);
  const response = await fetch(`${api.url}/api/v1/appointments`, { method: 'DELETE' });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'POST, GET');
});
