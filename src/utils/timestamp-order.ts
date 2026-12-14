/**
 * Compare two LWW timestamps, including PostgreSQL fractional digits below
 * the millisecond. Missing or unparseable values keep the historical LWW
 * meaning of epoch 0. A true tie returns 0; callers decide which side wins.
 */
const FRACTION_PATTERN = /\.(\d+)(?=(?:z|[+-]\d{2}(?::?\d{2})?)$)/i;

interface ParsedInstant {
  epochMilliseconds: number;
  subMillisecondDigits: string;
}

function parseInstant(value: string | null | undefined): ParsedInstant {
  if (!value) return { epochMilliseconds: 0, subMillisecondDigits: '' };
  const epochMilliseconds = new Date(value).getTime();
  if (!Number.isFinite(epochMilliseconds)) return { epochMilliseconds: 0, subMillisecondDigits: '' };
  const fractionalDigits = FRACTION_PATTERN.exec(value)?.[1] ?? '';
  return { epochMilliseconds, subMillisecondDigits: fractionalDigits.slice(3) };
}

function compareFractionalDigits(left: string, right: string): number {
  const precision = Math.max(left.length, right.length);
  const normalizedLeft = left.padEnd(precision, '0');
  const normalizedRight = right.padEnd(precision, '0');
  return normalizedLeft === normalizedRight ? 0 : normalizedLeft > normalizedRight ? 1 : -1;
}

export function compareLwwTimestamp(
  left: string | null | undefined,
  right: string | null | undefined,
): number {
  const leftInstant = parseInstant(left);
  const rightInstant = parseInstant(right);
  const millisecondDelta = leftInstant.epochMilliseconds - rightInstant.epochMilliseconds;
  if (millisecondDelta !== 0) return millisecondDelta;
  return compareFractionalDigits(leftInstant.subMillisecondDigits, rightInstant.subMillisecondDigits);
}
