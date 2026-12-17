/** Stable ids for the business events, so alerts and dashboards can key on them. */
export const events = {
  booked: 1001,
  rejected: 1002,
  idempotentReplay: 1003,
  overlapBlockedByDatabase: 1004,
  cancelled: 1005,
} as const;

export interface LogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly message: string;
  readonly event?: number;
  readonly [field: string]: unknown;
}

export type Logger = (entry: LogEntry) => void;

/** One JSON object per line on stdout, ready for any log pipeline. Entries carry ids and codes, never personal data. */
export const jsonLogger: Logger = (entry) => {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`);
};

const LATENCY_BUCKETS_SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

/** Booking and cancellation counters and a booking latency histogram, in the Prometheus text format. */
export class Metrics {
  private readonly bookings = new Map<string, number>();
  private readonly latencyBuckets = new Array<number>(LATENCY_BUCKETS_SECONDS.length).fill(0);
  private latencyCount = 0;
  private latencySum = 0;
  private cancellations = 0;

  /** Labels stay low-cardinality on purpose: outcome and reason codes only, never ids. */
  recordBooking(outcome: string, reason: string, seconds: number): void {
    const key = `outcome="${outcome}",reason="${reason}"`;
    this.bookings.set(key, (this.bookings.get(key) ?? 0) + 1);
    this.latencyCount += 1;
    this.latencySum += seconds;
    LATENCY_BUCKETS_SECONDS.forEach((bound, i) => {
      if (seconds <= bound) {
        this.latencyBuckets[i] = (this.latencyBuckets[i] ?? 0) + 1;
      }
    });
  }

  recordCancellation(): void {
    this.cancellations += 1;
  }

  render(): string {
    const lines = [
      '# HELP scheduler_bookings_total Booking requests by outcome: confirmed, replayed, conflict, rejected or busy.',
      '# TYPE scheduler_bookings_total counter',
      ...[...this.bookings].map(([labels, count]) => `scheduler_bookings_total{${labels}} ${count}`),
      '# HELP scheduler_booking_duration_seconds Time taken to decide a booking request.',
      '# TYPE scheduler_booking_duration_seconds histogram',
      ...LATENCY_BUCKETS_SECONDS.map((bound, i) => `scheduler_booking_duration_seconds_bucket{le="${bound}"} ${this.latencyBuckets[i]}`),
      `scheduler_booking_duration_seconds_bucket{le="+Inf"} ${this.latencyCount}`,
      `scheduler_booking_duration_seconds_sum ${this.latencySum}`,
      `scheduler_booking_duration_seconds_count ${this.latencyCount}`,
      '# HELP scheduler_cancellations_total Appointments cancelled.',
      '# TYPE scheduler_cancellations_total counter',
      `scheduler_cancellations_total ${this.cancellations}`,
    ];
    return `${lines.join('\n')}\n`;
  }
}
