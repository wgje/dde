/**
 * Compatibility re-export. Implementation lives in src/utils so the standalone
 * recovery-evidence page can read fences without loading app/core business bootstrap.
 */
export * from '../../../../utils/retry-queue-pending-unknown-outcome-fence';