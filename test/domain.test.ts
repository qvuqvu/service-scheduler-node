import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allocate, findSlots, type BayCandidate, type BookedSlot, type TechnicianCandidate } from '../src/domain/allocation.ts';
import { isOpenFor, localDay, openingWindow } from '../src/domain/calendar.ts';
import { MINUTE_MS, overlaps, timeRange, type TimeRange } from '../src/domain/time.ts';

const HOUR_MS = 60 * MINUTE_MS;
const saigon = { timeZone: 'Asia/Ho_Chi_Minh', openingHours: { days: [1, 2, 3, 4, 5, 6], opens: '08:00', closes: '17:30' } };
const london = { timeZone: 'Europe/London', openingHours: { days: [1, 2, 3, 4, 5], opens: '08:00', closes: '18:00' } };

const at = (iso: string) => Date.parse(iso);
const date = (iso: string) => Temporal.PlainDate.from(iso);
const range = (start: string, end: string) => timeRange(at(start), at(end));
const technician = (id: string, skillCount = 1): TechnicianCandidate => ({ id, skillCount });
const bay = (id: string, capabilityCount = 1): BayCandidate => ({ id, capabilityCount });
const booked = (technicianId: string, bayId: string, slot: TimeRange): BookedSlot => ({ technicianId, bayId, range: slot });

// 09:00 to 10:00 in Saigon on Tuesday 15 December 2026.
const nine = range('2026-12-15T02:00Z', '2026-12-15T03:00Z');

test('time ranges are half-open, so back-to-back ranges do not overlap', () => {
  assert.equal(overlaps(nine, range('2026-12-15T03:00Z', '2026-12-15T04:00Z')), false);
  assert.equal(overlaps(nine, range('2026-12-15T02:59Z', '2026-12-15T04:00Z')), true);
  assert.throws(() => timeRange(nine.end, nine.start), RangeError);
});

test('a service must fit inside the opening hours of the local day it starts on', () => {
  const cases: [start: string, open: boolean][] = [
    ['2026-12-15T08:00+07:00', true],
    ['2026-12-15T16:30+07:00', true],
    ['2026-12-15T16:45+07:00', false],
    ['2026-12-15T07:30+07:00', false],
    ['2026-12-19T09:00+07:00', true],
    ['2026-12-20T09:00+07:00', false],
    // The dealership's time zone decides, whatever offset the request used: 02:00Z is 09:00 and 23:00Z is 06:00.
    ['2026-12-15T02:00Z', true],
    ['2026-12-14T23:00Z', false],
  ];
  for (const [start, open] of cases) {
    assert.equal(isOpenFor(saigon, timeRange(at(start), at(start) + HOUR_MS)), open, start);
  }
});

test('opening hours follow daylight saving time, and the days the clocks change are 23 or 25 hours long', () => {
  assert.equal(openingWindow(london, date('2026-12-15'))?.start, at('2026-12-15T08:00Z'));
  assert.equal(openingWindow(london, date('2026-07-14'))?.start, at('2026-07-14T07:00Z'));

  // British Summer Time ends on Sunday 25 October 2026 and starts on Sunday 28 March 2027.
  const hours = (day: string) => {
    const { start, end } = localDay(london, date(day));
    return (end - start) / HOUR_MS;
  };
  assert.equal(hours('2026-10-25'), 25);
  assert.equal(hours('2027-03-28'), 23);
  assert.equal(openingWindow(london, date('2026-10-26'))?.start, at('2026-10-26T08:00Z'));
  assert.equal(openingWindow(london, date('2027-03-29'))?.start, at('2027-03-29T07:00Z'));
});

test('a dealership has no opening window on the days it is closed', () => {
  assert.equal(openingWindow(london, date('2026-12-19')), undefined);
  assert.equal(openingWindow(saigon, date('2026-12-20')), undefined);
  assert.deepEqual(localDay(saigon, date('2026-12-15')), range('2026-12-14T17:00Z', '2026-12-15T17:00Z'));
});

test('allocation prefers the technician with the least booked time that day, then the fewest skills', () => {
  const morning = booked('tech-a', 'bay-2', range('2026-12-15T00:00Z', '2026-12-15T02:00Z'));
  assert.deepEqual(allocate(nine, [technician('tech-a', 1), technician('tech-b', 3)], [bay('bay-1')], [morning]), {
    technicianId: 'tech-b',
    bayId: 'bay-1',
  });
  assert.deepEqual(allocate(nine, [technician('tech-a', 3), technician('tech-b', 1)], [bay('bay-1')], []), {
    technicianId: 'tech-b',
    bayId: 'bay-1',
  });
});

test('allocation keeps the most capable bays free and is deterministic when every rule ties', () => {
  assert.deepEqual(allocate(nine, [technician('tech-a')], [bay('bay-1', 2), bay('bay-2', 1)], []), {
    technicianId: 'tech-a',
    bayId: 'bay-2',
  });
  assert.deepEqual(allocate(nine, [technician('tech-b'), technician('tech-a')], [bay('bay-2'), bay('bay-1')], []), {
    technicianId: 'tech-a',
    bayId: 'bay-1',
  });
});

test('allocation says which resource is missing', () => {
  const half = range('2026-12-15T02:30Z', '2026-12-15T03:30Z');
  assert.deepEqual(allocate(nine, [technician('tech-a')], [bay('bay-1'), bay('bay-2')], [booked('tech-a', 'bay-1', half)]), {
    unavailable: 'technician',
  });
  assert.deepEqual(allocate(nine, [technician('tech-a'), technician('tech-b')], [bay('bay-1')], [booked('tech-b', 'bay-1', nine)]), {
    unavailable: 'service_bay',
  });
  assert.deepEqual(allocate(nine, [technician('tech-a')], [bay('bay-1')], [booked('tech-a', 'bay-1', half)]), {
    unavailable: 'technician_and_service_bay',
  });
});

test('bookings that end as the range starts, or start as it ends, block nothing', () => {
  const before = booked('tech-a', 'bay-1', range('2026-12-15T01:00Z', '2026-12-15T02:00Z'));
  const after = booked('tech-a', 'bay-1', range('2026-12-15T03:00Z', '2026-12-15T04:00Z'));
  assert.deepEqual(allocate(nine, [technician('tech-a')], [bay('bay-1')], [before, after]), { technicianId: 'tech-a', bayId: 'bay-1' });
});

test('slots are the grid times, from notBefore, at which the whole service fits and can be allocated', () => {
  // Open 08:00 to 11:00, one hour per service on a 30-minute grid, bookable from 08:30, one resource pair busy 09:30-10:00.
  const window = range('2026-12-15T01:00Z', '2026-12-15T04:00Z');
  const busy = booked('tech-a', 'bay-1', range('2026-12-15T02:30Z', '2026-12-15T03:00Z'));

  const slots = findSlots(window, HOUR_MS, 30 * MINUTE_MS, at('2026-12-15T01:30Z'), [technician('tech-a')], [bay('bay-1')], [busy]);

  assert.deepEqual(slots, [range('2026-12-15T01:30Z', '2026-12-15T02:30Z'), range('2026-12-15T03:00Z', '2026-12-15T04:00Z')]);
});
