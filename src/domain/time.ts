/** A half-open interval [start, end) in epoch milliseconds, so back-to-back appointments never overlap. */
export interface TimeRange {
  readonly start: number;
  readonly end: number;
}

export const MINUTE_MS = 60_000;

/**
 * No appointment is longer than this: a service must fit inside one opening day. A CHECK constraint enforces it, and
 * it is what bounds every overlap scan to about one day of rows.
 */
export const MAX_APPOINTMENT_MS = 24 * 60 * MINUTE_MS;

export function timeRange(start: number, end: number): TimeRange {
  if (!(end > start)) {
    throw new RangeError(`A time range must end after it starts (start ${start}, end ${end}).`);
  }
  return { start, end };
}

export function overlaps(a: TimeRange, b: TimeRange): boolean {
  return a.start < b.end && b.start < a.end;
}

export function within(inner: TimeRange, outer: TimeRange): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}
