import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ids } from '../src/seed.ts';
import { booking, NOW, read, saigon, startApi } from './helpers.ts';

test('cancelling releases the technician and bay for new bookings', async () => {
  await using api = await startApi();
  const original = await read(await api.book(booking(ids.evBatteryCheck, saigon(15, 9))));
  const competing = booking(ids.evBatteryCheck, saigon(15, 9, 30), ids.linhVinFastVf6, ids.customerLinh);
  assert.equal((await api.book(competing)).status, 409);

  const response = await api.post(`/api/v1/appointments/${original.id}/cancel`);

  assert.equal(response.status, 200);
  const cancelled = await read(response);
  assert.equal(cancelled.status, 'Cancelled');
  assert.equal(cancelled.cancelledAt, new Date(NOW).toISOString());
  assert.equal((await api.book(competing)).status, 201);
});

test('cancelling twice is harmless', async () => {
  await using api = await startApi();
  const appointment = await read(await api.book(booking(ids.oilChange, saigon(15, 9))));

  const first = await api.post(`/api/v1/appointments/${appointment.id}/cancel`);
  api.advance(5);
  const second = await api.post(`/api/v1/appointments/${appointment.id}/cancel`);

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(await read(second), await read(first));
});

test('an appointment that has started cannot be cancelled', async () => {
  await using api = await startApi();
  const appointment = await read(await api.book(booking(ids.oilChange, saigon(14, 9))));
  api.advance(90);

  const response = await api.post(`/api/v1/appointments/${appointment.id}/cancel`);

  assert.equal(response.status, 422);
  assert.equal((await read(response)).code, 'appointment_already_started');
});

test('cancelling an unknown appointment returns 404', async () => {
  await using api = await startApi();

  const response = await api.post('/api/v1/appointments/99999999-9999-9999-9999-999999999999/cancel');

  assert.equal(response.status, 404);
});
