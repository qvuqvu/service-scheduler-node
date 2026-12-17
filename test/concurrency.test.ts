import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { events } from '../src/observability.ts';
import { ids } from '../src/seed.ts';
import { isBusy, type NewAppointment } from '../src/store.ts';
import {
  addFleet,
  booking,
  bookAt,
  countAppointments,
  NOW,
  read,
  saigon,
  startApi,
  startServerProcess,
  type TestApi,
} from './helpers.ts';

const overlapRejections = (logs: readonly { event?: number }[]) => logs.filter((entry) => entry.event === events.overlapBlockedByDatabase);

test('parallel requests for the same slot never double-book a technician or a bay', async () => {
  await using api = await startApi();
  const fleet = addFleet(api, 12);

  // Three technicians can change oil and four bays have a lift, so exactly three requests can win.
  const responses = await Promise.all(
    fleet.vehicleIds.map((vehicleId) => api.book(booking(ids.oilChange, saigon(15, 9), vehicleId, fleet.customerId))),
  );

  assert.equal(responses.filter((response) => response.status === 201).length, 3);
  assert.equal(responses.filter((response) => response.status === 409).length, 9);
  const winners = await Promise.all(responses.filter((response) => response.status === 201).map(read));
  assert.equal(new Set(winners.map((appointment) => appointment.technician.id)).size, 3);
  assert.equal(new Set(winners.map((appointment) => appointment.serviceBay.id)).size, 3);
  assert.equal(countAppointments(api), 3);
  // The serialised booking, not the database backstop, must be what kept this correct.
  assert.deepEqual(overlapRejections(api.logs), []);
});

test('two processes sharing one database never double-book a technician or a bay', async () => {
  // Nothing is shared between the processes but the database file, so only its write lock can serialise them. Six
  // vehicles, split across both processes, ask for each of eight start times, so the processes contend for the lock
  // throughout.
  await using api = await startApi();
  const fleet = addFleet(api, 48);
  await using other = await startServerProcess(api.dbPath);
  const urls = [api.url, other.url];

  const responses = await Promise.all(
    fleet.vehicleIds.map((vehicleId, i) =>
      bookAt(urls[Math.floor(i / 8) % 2]!, booking(ids.oilChange, saigon(15, 9 + (i % 8)), vehicleId, fleet.customerId)),
    ),
  );

  // Three technicians can change oil, so exactly three bookings win at each start time.
  assert.deepEqual(
    { created: responses.filter((r) => r.status === 201).length, conflicts: responses.filter((r) => r.status === 409).length },
    { created: 24, conflicts: 24 },
  );
  assert.deepEqual(overlapRejections([...api.logs, ...other.logs]), []);
});

test('a booking takes the write lock before it reads, so no other process can write until it commits', async () => {
  // The race above shows the outcome, but whether two processes' bookings overlap in time is down to chance. This pins
  // down the cause: just as the booking reads which technicians it could assign, another connection tries to write.
  await using api = await startApi();
  const { store } = api.app;
  const otherConnection = new DatabaseSync(api.dbPath, { timeout: 0 });
  const findTechnicians = store.qualifiedTechnicians.bind(store);
  let otherWriter: unknown = 'never tried';
  store.qualifiedTechnicians = (dealershipId, skill) => {
    try {
      otherConnection.exec('BEGIN IMMEDIATE');
      otherConnection.exec('ROLLBACK');
      otherWriter = 'wrote';
    } catch (error) {
      otherWriter = isBusy(error) ? 'locked out' : error;
    }
    return findTechnicians(dealershipId, skill);
  };

  try {
    assert.equal((await api.book(booking(ids.oilChange, saigon(15, 9)))).status, 201);
    assert.equal(otherWriter, 'locked out');
  } finally {
    otherConnection.close();
  }
});

test('a booking the database backstop rejects returns 503 and is logged as an error', async () => {
  await using api = await startApi();
  const { store } = api.app;
  const insert = store.insertAppointment.bind(store);
  // A writer that bypasses the scheduler takes the technician and bay the allocator chose (Binh and Bay 1), inside
  // the booking's own transaction, just before the booking's insert.
  store.insertAppointment = (appointment) => {
    store.insertAppointment = insert;
    insert({ ...appointment, id: randomUUID(), customerId: ids.customerLinh, vehicleId: ids.linhToyotaVios });
    insert(appointment);
  };

  const response = await api.book(booking(ids.oilChange, saigon(15, 9)));

  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '1');
  assert.equal((await read(response)).code, 'busy');
  assert.deepEqual(overlapRejections(api.logs).map((entry) => (entry as { level: string }).level), ['error']);
  assert.equal(countAppointments(api), 0);
});

test('a booking that cannot get the write lock in time returns 503 with Retry-After', async () => {
  await using api = await startApi({ busyTimeoutMs: 100 });
  const otherWriter = new DatabaseSync(api.dbPath);
  otherWriter.exec('BEGIN IMMEDIATE');
  try {
    const response = await api.book(booking(ids.oilChange, saigon(15, 9)));

    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '1');
    assert.equal((await read(response)).code, 'busy');
  } finally {
    otherWriter.exec('ROLLBACK');
    otherWriter.close();
  }
});

/** Writes straight to the database, skipping the scheduler, so only the triggers and constraints stand in the way. */
function insertDirectly(api: TestApi, values: Partial<NewAppointment>): void {
  api.app.store.insertAppointment({
    id: randomUUID(),
    dealershipId: ids.saigon,
    customerId: ids.customerLinh,
    vehicleId: ids.linhToyotaVios,
    serviceTypeId: ids.oilChange,
    technicianId: ids.technicianChau,
    serviceBayId: ids.saigonEvBay,
    startUtc: Date.parse(saigon(15, 9, 30)),
    endUtc: Date.parse(saigon(15, 10, 30)),
    createdAtUtc: NOW,
    notes: null,
    idempotencyKey: null,
    requestFingerprint: '',
    ...values,
  });
}

test('the database rejects an overlapping insert even when the application is bypassed', async () => {
  await using api = await startApi();
  const booked = await read(await api.book(booking(ids.oilChange, saigon(15, 9))));

  // Only one resource is shared each time.
  const shared: Partial<NewAppointment>[] = [
    { technicianId: booked.technician.id },
    { serviceBayId: booked.serviceBay.id },
    { vehicleId: booked.vehicle.id, customerId: ids.customerHuy },
  ];
  for (const values of shared) {
    assert.throws(() => insertDirectly(api, values), /APPOINTMENT_OVERLAP/, JSON.stringify(values));
  }
});

test('the database rejects an update that would create an overlap, but not an overlap with a cancelled appointment', async () => {
  await using api = await startApi();
  const morning = await read(await api.book(booking(ids.evBatteryCheck, saigon(15, 9))));
  const afternoon = await read(await api.book(booking(ids.evBatteryCheck, saigon(15, 13), ids.linhVinFastVf6, ids.customerLinh)));
  const move = api.app.store.db.prepare('UPDATE appointments SET start_utc = ?, end_utc = ? WHERE id = ?');

  // Moving the afternoon job to 10:00 would put the only EV technician and bay in two places at once.
  assert.throws(() => move.run(Date.parse(saigon(15, 10)), Date.parse(saigon(15, 12)), afternoon.id), /APPOINTMENT_OVERLAP/);

  await api.post(`/api/v1/appointments/${morning.id}/cancel`);
  move.run(Date.parse(saigon(15, 10)), Date.parse(saigon(15, 12)), afternoon.id);
});

test('the database rejects an empty, inverted or over-long interval', async () => {
  await using api = await startApi();
  const start = Date.parse(saigon(15, 9));

  for (const minutes of [-60, 0, 25 * 60]) {
    assert.throws(
      () => insertDirectly(api, { startUtc: start, endUtc: start + minutes * 60_000 }),
      /CHECK constraint failed: ck_appointments_interval/,
      String(minutes),
    );
  }
});
