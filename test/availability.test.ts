import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ids } from '../src/seed.ts';
import { booking, read, saigon, startApi, type TestApi } from './helpers.ts';

async function availability(api: TestApi, dealershipId: string, serviceTypeId: string, date: string) {
  const response = await api.get(`/api/v1/dealerships/${dealershipId}/availability?serviceTypeId=${serviceTypeId}&date=${date}`);
  assert.equal(response.status, 200);
  return read(response);
}

test('lists every start time at which the whole service fits', async () => {
  await using api = await startApi();

  const result = await availability(api, ids.saigon, ids.evBatteryCheck, '2026-12-15');

  assert.equal(result.isOpen, true);
  assert.equal(result.isServiceSupported, true);
  assert.equal(result.durationMinutes, 120);
  assert.equal(result.timeZone, 'Asia/Ho_Chi_Minh');
  assert.equal(result.slots.length, 31);
  assert.equal(result.slots[0].startTime, saigon(15, 8));
  assert.equal(result.slots.at(-1).startTime, saigon(15, 15, 30));
  assert.equal(result.slots.at(-1).endTime, saigon(15, 17, 30));
  for (const slot of result.slots) {
    assert.deepEqual([slot.availableTechnicians, slot.availableServiceBays], [1, 1]);
  }
});

test('hides start times that a booking has taken, and counts what is still free', async () => {
  await using api = await startApi();
  assert.equal((await api.book(booking(ids.evBatteryCheck, saigon(15, 9)))).status, 201);
  assert.equal((await api.book(booking(ids.oilChange, saigon(15, 9), ids.linhToyotaVios, ids.customerLinh))).status, 201);

  // A two-hour job cannot start before 11:00 without overlapping 09:00-11:00.
  const ev = await availability(api, ids.saigon, ids.evBatteryCheck, '2026-12-15');
  assert.equal(ev.slots[0].startTime, saigon(15, 11));

  // Chau and the EV bay do the EV check and Binh and Bay 1 the oil change, which leaves An and two lift bays.
  const oil = await availability(api, ids.saigon, ids.oilChange, '2026-12-15');
  const nine = oil.slots.find((slot: { startTime: string }) => slot.startTime === saigon(15, 9));
  assert.deepEqual([nine.availableTechnicians, nine.availableServiceBays], [1, 2]);
});

test('starts today after the minimum lead time', async () => {
  await using api = await startApi();

  const result = await availability(api, ids.saigon, ids.oilChange, '2026-12-14');

  // The test clock says 08:00 and bookings need 30 minutes' notice.
  assert.equal(result.slots[0].startTime, saigon(14, 8, 30));
});

test('reports a closed day and an unsupported service with no slots', async () => {
  await using api = await startApi();

  const sunday = await availability(api, ids.saigon, ids.oilChange, '2026-12-20');
  const londonEv = await availability(api, ids.london, ids.evBatteryCheck, '2026-12-15');

  assert.deepEqual([sunday.isOpen, sunday.slots], [false, []]);
  assert.deepEqual([londonEv.isOpen, londonEv.isServiceSupported, londonEv.slots], [true, false, []]);
});

test('returns no slots, and no server error, for dates far outside the booking horizon', async () => {
  await using api = await startApi();

  for (const date of ['0001-01-01', '9999-12-31']) {
    assert.deepEqual((await availability(api, ids.saigon, ids.oilChange, date)).slots, [], date);
  }
});

test('rejects an unknown dealership with 404 and a malformed query with 400', async () => {
  await using api = await startApi();

  const unknown = await api.get(
    `/api/v1/dealerships/99999999-9999-9999-9999-999999999999/availability?serviceTypeId=${ids.oilChange}&date=2026-12-15`,
  );
  assert.equal(unknown.status, 404);
  assert.equal((await read(unknown)).code, 'dealership_not_found');

  for (const query of ['date=2026-12-15', `serviceTypeId=${ids.oilChange}&date=2026-02-30`, `serviceTypeId=${ids.oilChange}`]) {
    assert.equal((await api.get(`/api/v1/dealerships/${ids.saigon}/availability?${query}`)).status, 400, query);
  }
});
