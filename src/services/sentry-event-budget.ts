/** Per-page, bounded telemetry budget. Never touches business persistence or blocks editing. */
export class SentryEventBudget {
  private readonly keys = new Map<string, { sentAt: number; suppressed: number }>();
  private minuteStart: number | null = null;
  private sent = 0;
  private deduplicated = 0;
  private rateLimited = 0;

  constructor(private readonly maxPerMinute = 60, private readonly maxKeys = 256) {}

  admit(key: string, now = Date.now()): { allowed: boolean; suppressed: number } {
    if (this.minuteStart === null || now < this.minuteStart || now - this.minuteStart >= 60_000) {
      this.minuteStart = now;
      this.sent = 0;
    }
    const existing = this.keys.get(key);
    if (existing && now >= existing.sentAt && now - existing.sentAt < 60_000) {
      existing.suppressed++;
      this.deduplicated++;
      return { allowed: false, suppressed: existing.suppressed };
    }
    if (this.sent >= this.maxPerMinute) {
      this.rateLimited++;
      // Bounded accounting; a later retry remains eligible when the window resets.
      if (!existing) this.remember(key, { sentAt: -Infinity, suppressed: 1 });
      else existing.suppressed++;
      return { allowed: false, suppressed: 0 };
    }
    this.sent++;
    const suppressed = existing?.suppressed ?? 0;
    this.remember(key, { sentAt: now, suppressed: 0 });
    return { allowed: true, suppressed };
  }

  snapshot(): { trackedKeys: number; deduplicated: number; rateLimited: number } {
    return { trackedKeys: this.keys.size, deduplicated: this.deduplicated, rateLimited: this.rateLimited };
  }

  private remember(key: string, value: { sentAt: number; suppressed: number }): void {
    this.keys.delete(key);
    if (this.keys.size >= this.maxKeys) this.keys.delete(this.keys.keys().next().value!);
    this.keys.set(key, value);
  }
}
