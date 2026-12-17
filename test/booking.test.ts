import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ids } from '../src/seed.ts';
import { booking, read, saigon, startApi } from './helpers.ts';

test('books an oil change with the least specialised technician and a plain lift bay', async () => {
  await using api = await startApi();

  const response = await api.book(booking(ids.oilChange, saigon(15, 9)));

  assert.equal(response.status, 201);
  const appointment = await read(response);
  assert.equal(appointment.status, 'Confirmed');
  assert.equal(appointment.startTime, saigon(15, 9));
  assert.equal(appointment.endTime, saigon(15, 10));
  assert.equal(appointment.durationMinutes, 60);
  assert.equal(appointment.customer.id, ids.customerHuy);
  assert.equal(appointment.vehicle.id, ids.huyVinFastVf8);
  // All three Saigon technicians can change oil. Binh has the fewest other skills, so An and Chau stay free for brake
  // and EV work. Bays 1 and 2 are plain lifts, so the alignment and EV bays stay free too.
  assert.equal(appointment.technician.id, ids.technicianBinh);
  assert.equal(appointment.serviceBay.id, ids.saigonBay1);
  assert.equal(response.headers.get('location'), `/api/v1/appointments/${appointment.id}`);

  const fetched = await api.get(`/api/v1/appointments/${appointment.id}`);
  assert.equal(fetched.status, 200);
  assert.deepEqual(await read(fetched), appointment);
});

test('returns 409 with suggested start times when every qualified technician is busy', async () => {
  await using api = await startApi();
  assert.equal((await api.book(booking(ids.brakePads, saigon(15, 9)))).status, 201);
  assert.equal((await api.book(booking(ids.brakePads, saigon(15, 9), ids.linhToyotaVios, ids.customerLinh))).status, 201);

  const response = await api.book(booking(ids.brakePads, saigon(15, 9), ids.emilyFordFocus, ids.customerEmily));

  assert.equal(response.status, 409);
  const problem = await read(response);
  assert.equal(problem.code, 'no_availability');
  assert.equal(problem.unavailableResource, 'technician');
  // Both brake technicians are busy until 10:30, so that is the earliest suggestion.
  assert.deepEqual(problem.suggestedStartTimes, [saigon(15, 10, 30), saigon(15, 10, 45), saigon(15, 11)]);
});

test('returns 409 when the only suitable bay is taken, even though a technician is free', async () => {
  await using api = await startApi();
  assert.equal((await api.book(booking(ids.wheelAlignment, saigon(15, 9)))).status, 201);

  const response = await api.book(booking(ids.wheelAlignment, saigon(15, 9, 30), ids.linhToyotaVios, ids.customerLinh));

  assert.equal(response.status, 409);
  assert.equal((await read(response)).unavailableResource, 'service_bay');
});

test('allows back-to-back appointments in the same bay', async () => {
  await using api = await startApi();

  const first = await api.book(booking(ids.wheelAlignment, saigon(15, 9)));
  const second = await api.book(booking(ids.wheelAlignment, saigon(15, 10), ids.linhToyotaVios, ids.customerLinh));

  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal((await read(first)).serviceBay.id, ids.saigonAlignmentBay);
  assert.equal((await read(second)).serviceBay.id, ids.saigonAlignmentBay);
});

test('rejects a second overlapping appointment for the same vehicle', async () => {
  await using api = await startApi();
  assert.equal((await api.book(booking(ids.oilChange, saigon(15, 9)))).status, 201);

  const response = await api.book(booking(ids.brakePads, saigon(15, 9, 30)));

  assert.equal(response.status, 409);
  assert.equal((await read(response)).code, 'vehicle_already_booked');
});

test('suggested start times skip times when the vehicle has another appointment', async () => {
  await using api = await startApi();
  // Linh's VF 6 takes the only EV technician and the only EV bay from 09:00 to 11:00.
  assert.equal((await api.book(booking(ids.evBatteryCheck, saigon(15, 9), ids.linhVinFastVf6, ids.customerLinh))).status, 201);
  // Huy's VF 8 is in for an oil change from 11:00 to 12:00.
  assert.equal((await api.book(booking(ids.oilChange, saigon(15, 11)))).status, 201);

  const response = await api.book(booking(ids.evBatteryCheck, saigon(15, 9)));

  // The EV technician and bay are free from 11:00, but the VF 8 itself is busy until 12:00.
  assert.equal(response.status, 409);
  assert.deepEqual((await read(response)).suggestedStartTimes, [saigon(15, 12), saigon(15, 12, 15), saigon(15, 12, 30)]);
});

test('rejects a service the dealership has no resources for', async () => {
  await using api = await startApi();

  const response = await api.book(
    booking(ids.evBatteryCheck, '2026-12-15T10:00:00Z', ids.emilyFordFocus, ids.customerEmily, ids.london),
  );

  assert.equal(response.status, 422);
  const problem = await read(response);
  assert.equal(problem.code, 'service_not_supported');
  assert.equal(problem.missingResource, 'technician');
});

test('never assigns an inactive technician', async () => {
  await using api = await startApi();
  // Chau is the only EV-certified technician in Saigon.
  api.app.store.db.prepare('UPDATE technicians SET is_active = 0 WHERE id = ?').run(ids.technicianChau);

  const response = await api.book(booking(ids.evBatteryCheck, saigon(15, 9)));

  assert.equal(response.status, 422);
  assert.equal((await read(response)).missingResource, 'technician');
});

test('rejects start times that break the scheduling rules', async () => {
  await using api = await startApi();
  const cases: [startTime: string, code: string][] = [
    [saigon(15, 17), 'outside_opening_hours'],
    [saigon(15, 7, 30), 'outside_opening_hours'],
    [saigon(20, 10), 'outside_opening_hours'],
    [saigon(14, 8, 15), 'start_too_soon'],
    [saigon(14, 7), 'start_too_soon'],
    ['2027-04-01T09:00:00+07:00', 'start_too_far_ahead'],
    ['9999-12-31T23:30:00Z', 'start_too_far_ahead'],
    ['0001-01-01T00:00:00Z', 'start_too_soon'],
  ];

  for (const [startTime, code] of cases) {
    const response = await api.book(booking(ids.oilChange, startTime));
    assert.equal(response.status, 422, startTime);
    assert.equal((await read(response)).code, code, startTime);
  }
});

test('rejects a vehicle that does not belong to the customer, and references to unknown records', async () => {
  await using api = await startApi();
  const missing = '99999999-9999-9999-9999-999999999999';
  const cases: [body: object, code: string][] = [
    [booking(ids.oilChange, saigon(15, 9), ids.huyVinFastVf8, ids.customerLinh), 'vehicle_not_owned_by_customer'],
    [{ ...booking(ids.oilChange, saigon(15, 9)), dealershipId: missing }, 'dealership_not_found'],
    [{ ...booking(ids.oilChange, saigon(15, 9)), serviceTypeId: missing }, 'service_type_not_found'],
    [{ ...booking(ids.oilChange, saigon(15, 9)), customerId: missing }, 'customer_not_found'],
    [{ ...booking(ids.oilChange, saigon(15, 9)), vehicleId: missing }, 'vehicle_not_found'],
  ];

  for (const [body, code] of cases) {
    const response = await api.book(body);
    assert.equal(response.status, 422, code);
    assert.equal((await read(response)).code, code);
  }
});

test('rejects a malformed request with an error for each field', async () => {
  await using api = await startApi();

  const response = await api.book({ startTime: '2026-12-15T09:00:00' });

  assert.equal(response.status, 400);
  const problem = await read(response);
  assert.equal(problem.code, 'invalid_request');
  assert.deepEqual(Object.keys(problem.errors).sort(), ['customerId', 'dealershipId', 'serviceTypeId', 'startTime', 'vehicleId']);
  assert.match(problem.errors.startTime[0], /explicit UTC offset/);
});

test('rejects start times that are not an ISO 8601 date and time with an offset', async () => {
  await using api = await startApi();
  const startTimes = [
    '09:00+07:00',
    '2026-12-15+07:00',
    '12/15/2026 09:00 +07:00',
    'Tue, 15 Dec 2026 02:00:00 GMT',
    '2026-12-15T09:00:00z',
    '2026-12-15T09:00:00.+07:00',
    '2026-02-30T09:00:00+07:00',
    1765764000000,
  ];

  for (const startTime of startTimes) {
    const response = await api.book({ ...booking(ids.oilChange, saigon(15, 9)), startTime });
    assert.equal(response.status, 400, String(startTime));
    assert.ok('startTime' in (await read(response)).errors, String(startTime));
  }
});

test('accepts ISO 8601 variants that mean the same instant', async () => {
  await using api = await startApi();
  const variants: [startTime: string, vehicleId: string, customerId: string][] = [
    ['2026-12-15T09:00+07:00', ids.huyVinFastVf8, ids.customerHuy],
    ['2026-12-15T02:00:00Z', ids.huyToyotaCamry, ids.customerHuy],
    ['2026-12-15T09:00:00.000+07:00', ids.linhToyotaVios, ids.customerLinh],
  ];

  for (const [startTime, vehicleId, customerId] of variants) {
    const response = await api.book(booking(ids.oilChange, startTime, vehicleId, customerId));
    assert.equal(response.status, 201, startTime);
    assert.equal((await read(response)).startTime, saigon(15, 9));
  }
});

test('rejects a body that is not a JSON object, or is too large, with 400', async () => {
  await using api = await startApi();
  const bodies = ['{"dealershipId": ', '{"dealershipId": 42}', 'not json', '[]', JSON.stringify({ notes: 'x'.repeat(70_000) })];

  for (const body of bodies) {
    assert.equal((await api.book(body)).status, 400, body.slice(0, 30));
  }
});

test('lists a dealership\'s appointments for a local date in start order', async () => {
  await using api = await startApi();
  await api.book(booking(ids.oilChange, saigon(15, 13)));
  await api.book(booking(ids.oilChange, saigon(15, 9), ids.linhToyotaVios, ids.customerLinh));
  await api.book(booking(ids.oilChange, saigon(16, 9), ids.emilyFordFocus, ids.customerEmily));

  const response = await api.get(`/api/v1/appointments?dealershipId=${ids.saigon}&date=2026-12-15`);

  assert.equal(response.status, 200);
  assert.deepEqual((await read(response)).map((appointment: { startTime: string }) => appointment.startTime), [
    saigon(15, 9),
    saigon(15, 13),
  ]);
  assert.equal((await api.get(`/api/v1/appointments?dealershipId=${ids.saigon}&date=2026-12-15&status=Cancelled`).then(read)).length, 0);
  assert.equal((await api.get(`/api/v1/appointments?dealershipId=${ids.saigon}&date=15-12-2026`)).status, 400);
});

test('returns 404 for an unknown appointment', async () => {
  await using api = await startApi();

  const response = await api.get('/api/v1/appointments/99999999-9999-9999-9999-999999999999');

  assert.equal(response.status, 404);
  assert.equal((await read(response)).code, 'appointment_not_found');
});
