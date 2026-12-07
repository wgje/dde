import { Injectable, inject, Injector } from '@angular/core';

import { AUTH_CONFIG } from '../config/auth.config';
import { AuthService } from './auth.service';
import { LoggerService } from './logger.service';
import { SyncRpcClientService } from './sync-rpc-client.service';

export type ConnectionIdentityWriteVersion = 1 | 2;

interface CachedConnectionIdentityCapability {
  ownerId: string;
  authFence: string;
  version: ConnectionIdentityWriteVersion;
  expiresAt: number;
}

const CAPABILITY_TTL_MS = 15_000;
const CAPABILITY_TIMEOUT_MS = 5_000;

/**
 * Owner-scoped connection identity capability reader.
 *
 * Missing capability, a failed read, or an owner change always resolves to v1.
 * The method used by the local mutation path is synchronous and never blocks
 * offline editing; a background read may enable v2 for a later mutation only
 * after the server explicitly reports dual/hard.
 */
@Injectable({ providedIn: 'root' })
export class ConnectionIdentityCapabilityService {
  private readonly auth = inject(AuthService);
  private readonly injector = inject(Injector);
  private readonly logger = inject(LoggerService).category('ConnectionIdentityCapability');
  private cached: CachedConnectionIdentityCapability | null = null;
  private inFlight: { ownerId: string; authFence: string; promise: Promise<void> } | null = null;

  currentWriteVersion(): ConnectionIdentityWriteVersion {
    const ownerId = this.currentOwnerId();
    const authFence = this.currentAuthFence();
    if (!ownerId || !authFence || ownerId === AUTH_CONFIG.LOCAL_MODE_USER_ID) return 1;
    const now = Date.now();
    if (!this.cached || this.cached.ownerId !== ownerId || this.cached.authFence !== authFence
      || this.cached.expiresAt <= now) {
      void this.warm();
      return 1;
    }
    return this.cached.version;
  }

  warm(): Promise<void> {
    const ownerId = this.currentOwnerId();
    const authFence = this.currentAuthFence();
    if (!ownerId || !authFence || ownerId === AUTH_CONFIG.LOCAL_MODE_USER_ID) {
      this.cached = null;
      this.inFlight = null;
      return Promise.resolve();
    }
    const now = Date.now();
    if (this.cached?.ownerId === ownerId && this.cached.authFence === authFence
      && this.cached.expiresAt > now) {
      return Promise.resolve();
    }
    if (this.inFlight?.ownerId === ownerId && this.inFlight.authFence === authFence) {
      return this.inFlight.promise;
    }

    const promise = this.refresh(ownerId, authFence).finally(() => {
      if (this.inFlight?.promise === promise) this.inFlight = null;
    });
    this.inFlight = { ownerId, authFence, promise };
    return promise;
  }

  private async refresh(ownerId: string, authFence: string): Promise<void> {
    let version: ConnectionIdentityWriteVersion = 1;
    try {
      version = await this.readCapability();
    } catch (error) {
      this.logger.warn('连接身份能力读取失败，保持 legacy v1', { error });
    }
    if (this.currentOwnerId() !== ownerId || this.currentAuthFence() !== authFence) return;
    this.cached = {
      ownerId,
      authFence,
      version,
      expiresAt: Date.now() + CAPABILITY_TTL_MS,
    };
  }

  private async readCapability(): Promise<ConnectionIdentityWriteVersion> {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const capability = await Promise.race([
        this.resolveSyncRpc().readConnectionIdentityCapability(),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(
            () => reject(new Error('connection identity capability timeout')),
            CAPABILITY_TIMEOUT_MS,
          );
        }),
      ]);
      return capability.v2WriteAllowed && (capability.mode === 'dual' || capability.mode === 'hard')
        ? 2
        : 1;
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    }
  }

  private resolveSyncRpc(): SyncRpcClientService {
    return this.injector.get(SyncRpcClientService);
  }

  private currentOwnerId(): string | null {
    return this.auth.currentUserId();
  }

  private currentAuthFence(): string | null {
    try {
      return this.auth.captureAuthIdentityFence();
    } catch (error) {
      this.logger.warn('认证身份围栏读取失败，保持 legacy v1', { error });
      // eslint-disable-next-line no-restricted-syntax -- auth fence failure is explicit fail-closed: capability stays v1.
      return null;
    }
  }
}