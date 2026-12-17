import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ids } from '../src/seed.ts';
import { booking, read, saigon, startApi } from './helpers.ts';

test('health endpoints report healthy', async () => {
  await using api = await startApi();

  for (const path of ['/health/live', '/health/ready']) {
    const response = await api.get(path);
    assert.equal(response.status, 200, path);
    assert.equal(await response.text(), 'Healthy');
  }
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

test('continues the caller\'s W3C trace and logs each request against it, without personal data', async () => {
  await using api = await startApi();
  const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

  const response = await api.get('/api/v1/customers', { traceparent });

  assert.equal(response.headers.get('x-trace-id'), '4bf92f3577b34da6a3ce929d0e0e4736');
  await api.book(booking(ids.oilChange, saigon(15, 9)));
  assert.ok(api.logs.some((entry) => entry.message === 'HTTP request' && entry.traceId === '4bf92f3577b34da6a3ce929d0e0e4736'));
  assert.ok(api.logs.some((entry) => entry.event === 1001));
  const logged = JSON.stringify(api.logs);
  assert.doesNotMatch(logged, /Pham Quoc Huy|huy\.pham@example\.com|RLLVF8AE5RH000101/);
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
