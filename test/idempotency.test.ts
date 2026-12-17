import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ids } from '../src/seed.ts';
import { booking, countAppointments, read, saigon, startApi } from './helpers.ts';

test('retrying with the same key returns the original appointment', async () => {
  await using api = await startApi();
  const request = booking(ids.oilChange, saigon(15, 9));

  const first = await api.book(request, 'booking-123');
  const retry = await api.book(request, 'booking-123');

  assert.equal(first.status, 201);
  assert.equal(retry.status, 201);
  assert.equal(first.headers.get('idempotent-replayed'), null);
  assert.equal(retry.headers.get('idempotent-replayed'), 'true');
  assert.equal((await read(retry)).id, (await read(first)).id);
  assert.equal(countAppointments(api), 1);
});

test('reusing a key for a different booking is rejected', async () => {
  await using api = await startApi();
  assert.equal((await api.book(booking(ids.oilChange, saigon(15, 9)), 'booking-123')).status, 201);

  const response = await api.book(booking(ids.oilChange, saigon(15, 10)), 'booking-123');

  assert.equal(response.status, 422);
  assert.equal((await read(response)).code, 'idempotency_key_reused');
  assert.equal(countAppointments(api), 1);
});

test('concurrent retries with the same key create exactly one appointment', async () => {
  await using api = await startApi();
  const request = booking(ids.oilChange, saigon(15, 9));

  const responses = await Promise.all(Array.from({ length: 8 }, () => api.book(request, 'double-click')));

  assert.deepEqual(responses.map((response) => response.status), Array(8).fill(201));
  const appointmentIds = await Promise.all(responses.map(async (response) => (await read(response)).id));
  assert.equal(new Set(appointmentIds).size, 1);
  assert.equal(countAppointments(api), 1);
});

test('a retry is replayed even when another process commits the first request just before it takes the lock', async () => {
  await using api = await startApi();
  const { store } = api.app;
  const findByKey = store.appointmentByIdempotencyKey.bind(store);
  // The key lookup before the transaction misses, as it would if another process committed the first request between
  // that lookup and this request's BEGIN IMMEDIATE. Only the re-check inside the transaction can find it.
  store.appointmentByIdempotencyKey = (customerId, key) => (store.db.isTransaction ? findByKey(customerId, key) : undefined);
  const request = booking(ids.oilChange, saigon(15, 9));

  const first = await api.book(request, 'booking-123');
  const retry = await api.book(request, 'booking-123');

  assert.equal(retry.status, 201);
  assert.equal(retry.headers.get('idempotent-replayed'), 'true');
  assert.equal((await read(retry)).id, (await read(first)).id);
  assert.equal(countAppointments(api), 1);
});

test('the same key from different customers does not collide', async () => {
  await using api = await startApi();

  const huy = await api.book(booking(ids.oilChange, saigon(15, 9)), 'order-1');
  const linh = await api.book(booking(ids.oilChange, saigon(15, 9), ids.linhToyotaVios, ids.customerLinh), 'order-1');

  assert.equal(huy.status, 201);
  assert.equal(linh.status, 201);
  assert.equal(linh.headers.get('idempotent-replayed'), null);
  assert.equal(countAppointments(api), 2);
});

test('rejects an empty, non-ASCII or over-long idempotency key', async () => {
  await using api = await startApi();

  for (const key of ['', 'has space', 'x'.repeat(129)]) {
    const response = await api.book(booking(ids.oilChange, saigon(15, 9)), key);
    assert.equal(response.status, 400, key);
    assert.ok('Idempotency-Key' in (await read(response)).errors);
  }
  assert.equal(countAppointments(api), 0);
});
