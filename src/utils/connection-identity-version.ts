export type ConnectionIdentityVersion = 1 | 2;

/** True only for an explicit numeric connection identity version 1 or 2. */
export function isConnectionIdentityVersion(
  value: unknown,
): value is ConnectionIdentityVersion {
  return value === 1 || value === 2;
}
