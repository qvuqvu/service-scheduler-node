import { timeRange, within, type TimeRange } from './time.ts';

export interface OpeningHours {
  /** ISO weekdays: 1 is Monday and 7 is Sunday. */
  readonly days: readonly number[];
  /** Local wall-clock times, "HH:MM". */
  readonly opens: string;
  readonly closes: string;
}

export interface DealershipCalendar {
  /** IANA time zone, for example "Asia/Ho_Chi_Minh". */
  readonly timeZone: string;
  readonly openingHours: OpeningHours;
}

export function localDate(calendar: DealershipCalendar, instant: number): Temporal.PlainDate {
  return Temporal.Instant.fromEpochMilliseconds(instant).toZonedDateTimeISO(calendar.timeZone).toPlainDate();
}

/** Local midnight to the next local midnight, so 23 or 25 hours long on the days the clocks change. */
export function localDay(calendar: DealershipCalendar, date: Temporal.PlainDate): TimeRange {
  return timeRange(
    date.toZonedDateTime(calendar.timeZone).epochMilliseconds,
    date.add({ days: 1 }).toZonedDateTime(calendar.timeZone).epochMilliseconds,
  );
}

/** The day's opening hours as instants, or undefined when the dealership is closed that day. */
export function openingWindow(calendar: DealershipCalendar, date: Temporal.PlainDate): TimeRange | undefined {
  const { days, opens, closes } = calendar.openingHours;
  if (!days.includes(date.dayOfWeek)) {
    return undefined;
  }

  const at = (time: string) =>
    date.toZonedDateTime({ timeZone: calendar.timeZone, plainTime: Temporal.PlainTime.from(time) }).epochMilliseconds;
  return timeRange(at(opens), at(closes));
}

/** True when the whole range fits inside the opening hours of the local day it starts on. */
export function isOpenFor(calendar: DealershipCalendar, range: TimeRange): boolean {
  const window = openingWindow(calendar, localDate(calendar, range.start));
  return window !== undefined && within(range, window);
}

/** ISO 8601 with the dealership's local offset, for example 2026-12-21T09:00:00+07:00. */
export function toLocalIso(calendar: DealershipCalendar, instant: number): string {
  return Temporal.Instant.fromEpochMilliseconds(instant)
    .toZonedDateTimeISO(calendar.timeZone)
    .toString({ timeZoneName: 'never', smallestUnit: 'second' });
}
