import { readFileSync, existsSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { DestroyRef, Injector, PLATFORM_ID, signal } from '@angular/core';
import { Meta } from '@angular/platform-browser';
import * as ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { ExternalSourceCacheService } from '../app/core/external-sources/external-source-cache.service';
import { ExternalSourceLinkService } from '../app/core/external-sources/external-source-link.service';
import { ActionQueueService } from './action-queue.service';
import { AttachmentCleanupOutboxService } from './attachment-cleanup-outbox.service';
import { AttachmentRestoreHoldRegistryService } from './attachment-restore-hold-registry.service';
import { AttachmentUploadOutboxService } from './attachment-upload-outbox.service';
import { AuthService } from './auth.service';
import { BlackBoxService } from './black-box.service';
import { ConflictStorageService } from './conflict-storage.service';
import { DisasterBackupService } from './disaster-backup.service';
import { FocusPreferenceService } from './focus-preference.service';
import { FullRecoveryDownloadService } from './full-recovery-download.service';
import { LayoutService } from './layout.service';
import { LoggerService } from './logger.service';
import { PendingPreferenceOutboxService } from './pending-preference-outbox.service';
import { PreferenceService } from './preference.service';
import { ProjectStateService } from './project-state.service';
import { RetryQueueMemorySnapshotRegistry } from './retry-queue-memory-snapshot-provider';
import { RetryQueueService, SyncStateService } from '../core-bridge';
import { SupabaseClientService } from './supabase-client.service';
import { ConnectionStore, ProjectStore, TaskStore } from '../app/core/state/stores';
import { ThemeService } from './theme.service';
import { ToastService } from './toast.service';
import { UiStateService } from './ui-state.service';
import { UserPreferencesSyncService } from '../core-bridge';

const loggerCategory = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe('DisasterBackupService DI and export dependency boundary', () => {
  it('proves the real ThemeService dependency chain reaches ActionQueueService and RetryQueueService', () => {
    const actionQueueFactory = vi.fn((_retryQueue: unknown) => ({}));
    const retryQueueFactory = vi.fn(() => ({}));
    const injector = Injector.create({
      providers: [
        { provide: ThemeService, useClass: ThemeService },
        { provide: ActionQueueService, useFactory: actionQueueFactory, deps: [RetryQueueService] },
        { provide: RetryQueueService, useFactory: retryQueueFactory },
        { provide: UserPreferencesSyncService, useValue: { loadUserPreferences: vi.fn() } },
        { provide: AuthService, useValue: { currentUserId: vi.fn(() => null) } },
        { provide: ToastService, useValue: {} },
        { provide: LoggerService, useValue: { category: () => loggerCategory } },
        { provide: PendingPreferenceOutboxService, useValue: {} },
        { provide: Meta, useValue: { updateTag: vi.fn() } },
        { provide: PLATFORM_ID, useValue: 'server' },
        { provide: DestroyRef, useValue: { onDestroy: vi.fn() } },
      ],
    });

    injector.get(ThemeService);

    expect(actionQueueFactory).toHaveBeenCalledTimes(1);
    expect(retryQueueFactory).toHaveBeenCalledTimes(1);
  });

  it('constructs the real export service without resolving Theme/Preference/FocusPreference or RetryQueueService', async () => {
    const actionQueueFactory = vi.fn((_retryQueue: unknown) => ({}));
    const retryQueueFactory = vi.fn(() => ({}));
    const themeFactory = vi.fn((_actionQueue: unknown) => ({}));
    const preferenceFactory = vi.fn((_actionQueue: unknown) => ({}));
    const focusPreferenceFactory = vi.fn((_actionQueue: unknown) => ({}));
    const injector = Injector.create({
      providers: [
        { provide: DisasterBackupService, useClass: DisasterBackupService },
        { provide: RetryQueueMemorySnapshotRegistry, useClass: RetryQueueMemorySnapshotRegistry },
        { provide: ActionQueueService, useFactory: actionQueueFactory, deps: [RetryQueueService] },
        { provide: RetryQueueService, useFactory: retryQueueFactory },
        { provide: ThemeService, useFactory: themeFactory, deps: [ActionQueueService] },
        { provide: PreferenceService, useFactory: preferenceFactory, deps: [ActionQueueService] },
        { provide: FocusPreferenceService, useFactory: focusPreferenceFactory, deps: [ActionQueueService] },
        { provide: LoggerService, useValue: { category: () => loggerCategory } },
        { provide: AuthService, useValue: { currentUserId: vi.fn(() => 'user-1'), captureAuthIdentityFence: vi.fn(() => 'fence-1') } },
        { provide: UiStateService, useValue: { layoutDirection: signal('ltr'), floatingWindowPref: signal('auto') } },
        { provide: BlackBoxService, useValue: { entriesMap: signal(new Map()) } },
        { provide: ConflictStorageService, useValue: { getAllConflicts: vi.fn().mockResolvedValue([]) } },
        { provide: SupabaseClientService, useValue: { isConfigured: false, client: vi.fn(() => null) } },
        { provide: ExternalSourceLinkService, useValue: { ensureLoaded: vi.fn(), activeLinksForTask: vi.fn(() => []) } },
        { provide: ExternalSourceCacheService, useValue: { loadPendingLinks: vi.fn().mockResolvedValue([]) } },
        { provide: AttachmentUploadOutboxService, useValue: null },
        { provide: AttachmentCleanupOutboxService, useValue: null },
        { provide: AttachmentRestoreHoldRegistryService, useValue: null },
        { provide: SyncStateService, useValue: null },
      ],
    });

    const service = injector.get(DisasterBackupService);
    expect(service).toBeInstanceOf(DisasterBackupService);
    expect(themeFactory).not.toHaveBeenCalled();
    expect(preferenceFactory).not.toHaveBeenCalled();
    expect(focusPreferenceFactory).not.toHaveBeenCalled();
    expect(actionQueueFactory).not.toHaveBeenCalled();
    expect(retryQueueFactory).not.toHaveBeenCalled();
    const registry = injector.get(RetryQueueMemorySnapshotRegistry);
    expect(registry.peek(injector)).toBeNull();
    const notInstantiatedEvidence = await service.readRetryQueueRawEvidenceForFailure(
      { ownerUserId: 'user-1', authFence: 'fence-1' },
      'retry-queue-memory-provider-not-instantiated',
    );
    expect(notInstantiatedEvidence.sources.memory).toMatchObject({
      readStatus: 'unavailable',
      ownerComplete: false,
      provider: {
        status: 'not-instantiated',
        registrationEpoch: null,
        registrationCount: 0,
        activeProviderCount: 0,
      },
    });
    expect(retryQueueFactory).not.toHaveBeenCalled();

    const readMemorySnapshot = vi.fn(() => ({ status: 'unknown' as const }));
    const unregister = registry.register(injector, {}, readMemorySnapshot);
    const evidence = await service.readRetryQueueRawEvidenceForFailure(
      { ownerUserId: 'user-1', authFence: 'fence-1' },
      'retry-queue-export-divergence',
    );
    expect(readMemorySnapshot).toHaveBeenCalledWith('user-1');
    expect(evidence.sources.memory).toMatchObject({
      readStatus: 'unknown',
      ownerComplete: false,
      provider: {
        status: 'active',
        registrationEpoch: 1,
        requestedScopeProviderCount: 1,
      },
    });
    unregister();
  });

  it('constructs FullRecoveryDownloadService with real ProjectStateService without touching queue providers', () => {
    const actionQueueFactory = vi.fn(() => ({}));
    const retryQueueFactory = vi.fn(() => ({}));
    const injector = Injector.create({
      providers: [
        { provide: FullRecoveryDownloadService, useClass: FullRecoveryDownloadService },
        { provide: ProjectStateService, useClass: ProjectStateService },
        { provide: TaskStore, useClass: TaskStore },
        { provide: ProjectStore, useClass: ProjectStore },
        { provide: ConnectionStore, useClass: ConnectionStore },
        { provide: LayoutService, useClass: LayoutService },
        { provide: UiStateService, useClass: UiStateService },
        { provide: AuthService, useValue: { currentUserId: vi.fn(() => 'user-1'), captureAuthIdentityFence: vi.fn(() => 'fence-1') } },
        { provide: LoggerService, useValue: { category: () => loggerCategory } },
        { provide: ToastService, useValue: {} },
        { provide: DestroyRef, useValue: { onDestroy: vi.fn() } },
        { provide: DisasterBackupService, useValue: { buildLocalBlob: vi.fn() } },
        { provide: ActionQueueService, useFactory: actionQueueFactory },
        { provide: RetryQueueService, useFactory: retryQueueFactory },
      ],
    });

    expect(injector.get(FullRecoveryDownloadService)).toBeInstanceOf(FullRecoveryDownloadService);
    expect(actionQueueFactory).not.toHaveBeenCalled();
    expect(retryQueueFactory).not.toHaveBeenCalled();
  });

  it('finds no static inject() path from export services to ActionQueue/RetryQueue while still detecting the real Theme chain', () => {
    const graph = buildInjectGraph(process.cwd());
    const disaster = graph.findClass('DisasterBackupService');
    const fullRecovery = graph.findClass('FullRecoveryDownloadService');
    const theme = graph.findClass('ThemeService');
    expect(disaster).not.toBeNull();
    expect(fullRecovery).not.toBeNull();
    expect(theme).not.toBeNull();

    const risky = /ActionQueueService|RetryQueueService|UserSessionService|SyncCoordinatorService|SimpleSyncService/;
    expect(graph.pathsTo(theme!, risky).length).toBeGreaterThan(0);
    expect(graph.pathsTo(disaster!, risky)).toEqual([]);
    expect(graph.pathsTo(fullRecovery!, risky)).toEqual([]);
  }, 15_000);
});

interface GraphClassNode {
  file: string;
  name: string;
}

class InjectGraph {
  private readonly files = new Map<string, ParsedFile | null>();

  constructor(private readonly root: string) {}

  findClass(name: string): GraphClassNode | null {
    for (const file of [
      path.join(this.root, 'src/services/disaster-backup.service.ts'),
      path.join(this.root, 'src/services/full-recovery-download.service.ts'),
      path.join(this.root, 'src/services/theme.service.ts'),
    ]) {
      const parsed = this.parse(file);
      if (parsed?.classes.has(name)) return { file, name };
    }
    return null;
  }

  pathsTo(start: GraphClassNode, target: RegExp): string[] {
    const queue: Array<{ node: GraphClassNode; path: string[] }> = [{ node: start, path: [start.name] }];
    const seen = new Set<string>([this.key(start)]);
    const found: string[] = [];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const next of this.edges(current.node)) {
        const joined = [...current.path, next.name];
        if (target.test(next.name)) found.push(joined.join(' -> '));
        const key = this.key(next);
        if (seen.has(key)) continue;
        seen.add(key);
        queue.push({ node: next, path: joined });
      }
    }
    return [...new Set(found)].sort();
  }

  private edges(node: GraphClassNode): GraphClassNode[] {
    const parsed = this.parse(node.file);
    const declaration = parsed?.classes.get(node.name);
    if (!parsed || !declaration) return [];
    const results = new Map<string, GraphClassNode>();
    const visit = (child: ts.Node): void => {
      if (ts.isCallExpression(child)
        && ts.isIdentifier(child.expression)
        && child.expression.text === 'inject'
        && child.arguments[0]) {
        const resolved = this.resolveReference(node.file, child.arguments[0]);
        if (resolved) results.set(this.key(resolved), resolved);
      }
      ts.forEachChild(child, visit);
    };
    visit(declaration);
    for (const heritage of declaration.heritageClauses ?? []) {
      for (const type of heritage.types) {
        const resolved = this.resolveReference(node.file, type.expression);
        if (resolved) results.set(this.key(resolved), resolved);
      }
    }
    return [...results.values()];
  }

  private resolveReference(file: string, expression: ts.Expression): GraphClassNode | null {
    if (ts.isIdentifier(expression)) {
      const imported = this.parse(file)?.imports.get(expression.text);
      return imported
        ? this.resolveExport(imported.file, imported.name)
        : this.resolveExport(file, expression.text);
    }
    if (ts.isPropertyAccessExpression(expression)) {
      const namespace = this.resolveReference(file, expression.expression);
      return namespace ? this.resolveExport(namespace.file, expression.name.text) : null;
    }
    return null;
  }

  private resolveExport(file: string, name: string, seen = new Set<string>()): GraphClassNode | null {
    const key = `${file}#${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const parsed = this.parse(file);
    if (!parsed) return null;
    if (parsed.classes.has(name)) return { file, name };
    const reexport = parsed.exports.get(name);
    if (reexport) return reexport.local
      ? { file, name: reexport.local }
      : this.resolveExport(reexport.target!, reexport.name!, seen);
    for (const candidate of parsed.exports.values()) {
      if (candidate.name !== '*') continue;
      const resolved = this.resolveExport(candidate.target!, name, seen);
      if (resolved) return resolved;
    }
    return null;
  }

  private parse(file: string): ParsedFile | null {
    const normalized = path.resolve(file);
    if (this.files.has(normalized)) return this.files.get(normalized) ?? null;
    if (!existsSync(normalized) || !normalized.endsWith('.ts') || normalized.includes('.spec.')) {
      this.files.set(normalized, null);
      return null;
    }
    const source = ts.createSourceFile(
      normalized,
      readFileSync(normalized, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const parsed: ParsedFile = {
      imports: new Map(),
      exports: new Map(),
      classes: new Map(),
    };
    this.files.set(normalized, parsed);
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)
        && ts.isStringLiteral(statement.moduleSpecifier)
        && statement.importClause) {
        const target = this.resolveModule(normalized, statement.moduleSpecifier.text);
        const clause = statement.importClause;
        if (!target) continue;
        if (clause.name) parsed.imports.set(clause.name.text, { file: target, name: 'default' });
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const element of clause.namedBindings.elements) {
            parsed.imports.set(element.name.text, {
              file: target,
              name: (element.propertyName ?? element.name).text,
            });
          }
        }
      } else if (ts.isExportDeclaration(statement)
        && statement.moduleSpecifier
        && ts.isStringLiteral(statement.moduleSpecifier)) {
        const target = this.resolveModule(normalized, statement.moduleSpecifier.text);
        if (!target) continue;
        if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
          for (const element of statement.exportClause.elements) {
            parsed.exports.set(element.name.text, {
              target,
              name: (element.propertyName ?? element.name).text,
            });
          }
        } else if (!statement.exportClause) {
          parsed.exports.set(`*:${target}`, { target, name: '*' });
        }
      } else if (ts.isClassDeclaration(statement) && statement.name) {
        parsed.classes.set(statement.name.text, statement);
        parsed.exports.set(statement.name.text, { local: statement.name.text });
      }
    }
    return parsed;
  }

  private resolveModule(from: string, specifier: string): string | null {
    if (!specifier.startsWith('.')) return null;
    const base = path.resolve(path.dirname(from), specifier);
    for (const candidate of [`${base}.ts`, path.join(base, 'index.ts'), base]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
    return null;
  }

  private key(node: GraphClassNode): string {
    return `${node.file}#${node.name}`;
  }
}

interface ParsedFile {
  readonly imports: Map<string, { file: string; name: string }>;
  readonly exports: Map<string, { target?: string; name?: string; local?: string }>;
  readonly classes: Map<string, ts.ClassDeclaration>;
}

function buildInjectGraph(root: string): InjectGraph {
  return new InjectGraph(root);
}
