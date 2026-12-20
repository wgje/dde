import { createRetryDeferredError } from '../utils/retry-deferred-error';
import { DataSafetyAuditLog } from './data-safety-audit-log';
import { DataSafetyAuditPersistence } from './data-safety-audit-persistence';
import type { BuildLastWriteExplainInput, DataSafetyLastWriteExplain } from './data-safety-package';

const DEFAULT_MAX_ENTRIES = 100;

export interface DataSafetyWriteAuditServiceOptions {
  persistence?: DataSafetyAuditPersistence;
  maxEntries?: number;
  onPersistenceFailure?: (context: {
    ownerUserId: string;
    operationId: string;
  }) => void;
}

export type DataSafetyWriteAuditInput = BuildLastWriteExplainInput & {
  ownerUserId: string | null | undefined;
};

export interface DataSafetyWriteAuditRecordOptions {
  requireDurable?: boolean;
}

export class DataSafetyWriteAuditService {
  private readonly persistence: DataSafetyAuditPersistence;
  private readonly maxEntries: number;
  private readonly onPersistenceFailure: NonNullable<
    DataSafetyWriteAuditServiceOptions['onPersistenceFailure']
  >;

  constructor(options: DataSafetyWriteAuditServiceOptions = {}) {
    this.persistence = options.persistence ?? new DataSafetyAuditPersistence({ maxEntries: options.maxEntries });
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.onPersistenceFailure = options.onPersistenceFailure ?? ((context) => {
      console.error('[DataSafetyWriteAudit] persistence failed', context);
    });
  }

  recordWrite(
    input: DataSafetyWriteAuditInput,
    options: DataSafetyWriteAuditRecordOptions = {},
  ): DataSafetyLastWriteExplain {
    const requireDurable = options.requireDurable === true;
    if (requireDurable && !input.ownerUserId) {
      throw createRetryDeferredError(
        'Data safety reconciliation audit requires an owner for durable persistence.',
      );
    }

    const log = new DataSafetyAuditLog({ maxEntries: this.maxEntries });
    if (input.ownerUserId) {
      try {
        log.hydrate(this.persistence.load(input.ownerUserId));
      } catch (error) {
        if (requireDurable) {
          throw createRetryDeferredError(
            'Data safety reconciliation audit could not load durable owner state.',
          );
        }
        throw error;
      }
    }

    const explain = log.recordWrite(input);
    if (input.ownerUserId) {
      let persisted = false;
      try {
        persisted = this.persistence.save(input.ownerUserId, log.snapshot());
      } catch (error) {
        if (!requireDurable) throw error;
        persisted = false;
      }
      if (!persisted) {
        try {
          this.onPersistenceFailure({
            ownerUserId: input.ownerUserId,
            operationId: input.operationId,
          });
        } catch {
          // Audit observability failures must not affect the completed data write.
        }
        if (requireDurable) {
          throw createRetryDeferredError(
            'Data safety reconciliation audit was not durably persisted; retaining the original operation.',
          );
        }
      }
    }

    return explain;
  }
}
