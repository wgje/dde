import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  consumeWorkspaceLoginHandoff,
  formatStartupErrorLog,
  isWidgetBootstrapEntryLocation,
  requestWorkspaceLoginHandoff,
  resolveSensitiveStartupUrlLabel,
  WIDGET_BOOTSTRAP_URL_TELEMETRY_LABEL,
  WORKSPACE_LOGIN_HANDOFF_STORAGE_KEY,
} from './widget-bootstrap-entry-location';

const TICKET_SENTINEL = 'ticket-sentinel-must-not-be-logged';

describe('widget bootstrap entry location', () => {
  it('routes any trusted bootstrap flag, including malformed envelopes, to the minimal island', () => {
    const malformed = `https://nanoflow.test/?ngsw-bypass=1#/projects?widgetBootstrap=1&widgetBootstrapTicket=${TICKET_SENTINEL}`;
    expect(isWidgetBootstrapEntryLocation(malformed)).toBe(true);
    expect(isWidgetBootstrapEntryLocation(
      `https://nanoflow.test/#/projects?entry=twa&widgetBootstrap=1&widgetBootstrapNonce=not-a-uuid&ticket=${TICKET_SENTINEL}`,
    )).toBe(true);
    expect(isWidgetBootstrapEntryLocation(
      'https://nanoflow.test/#/projects?entry=twa&widgetBootstrap=1&widgetBootstrap=1',
    )).toBe(true);
    expect(isWidgetBootstrapEntryLocation(
      'https://nanoflow.test/#/projects?entry=twa&widgetBootstrap=0&widgetBootstrap=1',
    )).toBe(true);
    expect(isWidgetBootstrapEntryLocation(
      'https://nanoflow.test/#/projects?entry=twa&widgetBootstrap=1&widgetBootstrap=0',
    )).toBe(true);
    expect(isWidgetBootstrapEntryLocation('https://nanoflow.test/#/widget-bootstrap')).toBe(true);
    expect(isWidgetBootstrapEntryLocation('https://nanoflow.test/#!/widget-bootstrap')).toBe(true);
  });

  it('uses fragment query before top-level query without changing duplicate-flag routing', () => {
    expect(isWidgetBootstrapEntryLocation(
      'https://nanoflow.test/?entry=twa&widgetBootstrap=1#/projects?entry=twa&widgetBootstrap=0',
    )).toBe(false);
    expect(isWidgetBootstrapEntryLocation(
      'https://nanoflow.test/?entry=twa&widgetBootstrap=1#/projects',
    )).toBe(true);
    expect(isWidgetBootstrapEntryLocation(
      'https://nanoflow.test/?entry=twa&widgetBootstrap=0&widgetBootstrap=1#/projects',
    )).toBe(true);
  });

  it('keeps startup parameter/classifier sources free of route-intent and Angular imports', () => {
    const root = process.cwd();
    const sharedSource = readFileSync(join(root, 'src/utils/startup-route-params.ts'), 'utf8');
    const locationSource = readFileSync(join(root, 'src/utils/widget-bootstrap-entry-location.ts'), 'utf8');
    expect(sharedSource).not.toMatch(/^\s*import\s/m);
    expect(sharedSource).not.toMatch(/from ['"][^'"]*(?:route-intent|@angular|startup-entry-intent)/);
    expect(locationSource).not.toMatch(/from ['"][^'"]*startup-entry-intent['"]/);
  });

  it('does not divert ordinary workspace routes', () => {
    expect(isWidgetBootstrapEntryLocation('https://nanoflow.test/#/projects')).toBe(false);
    expect(isWidgetBootstrapEntryLocation(
      'https://nanoflow.test/#/projects?entry=twa&widgetBootstrap=0',
    )).toBe(false);
    expect(isWidgetBootstrapEntryLocation(null)).toBe(false);
  });

  it('logs only a fixed bootstrap label and never the ticket-bearing URL', () => {
    const route = `https://nanoflow.test/?ngsw-bypass=1#/projects?entry=twa&widgetBootstrap=1&widgetBootstrapTicket=${TICKET_SENTINEL}`;
    const label = resolveSensitiveStartupUrlLabel(route, false);

    expect(label).toBe(WIDGET_BOOTSTRAP_URL_TELEMETRY_LABEL);
    expect(label).not.toContain(TICKET_SENTINEL);
    expect(label).not.toContain('ngsw-bypass');
  });

  it('marks auth callback URLs sensitive while leaving ordinary routes unlabelled', () => {
    expect(resolveSensitiveStartupUrlLabel('https://nanoflow.test/#/auth/callback', true))
      .toBe('[auth-callback]');
    expect(resolveSensitiveStartupUrlLabel('https://nanoflow.test/#/projects', false)).toBeNull();
  });

  it('queues and consumes the fixed one-time login handoff without touching pending widget data', () => {
    const values = new Map<string, string>([
      ['nanoflow.android-widget-bootstrap', '{"originOwnerUserId":"user-1"}'],
      ['nanoflow.android-widget-startup-intent', '{"entry":"twa"}'],
    ]);
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, String(value)); },
      removeItem: (key: string) => { values.delete(key); },
    } as Storage;

    requestWorkspaceLoginHandoff(storage);
    expect(values.get(WORKSPACE_LOGIN_HANDOFF_STORAGE_KEY)).toBe('1');
    expect(values.get('nanoflow.android-widget-bootstrap')).toBe('{"originOwnerUserId":"user-1"}');
    expect(values.get('nanoflow.android-widget-startup-intent')).toBe('{"entry":"twa"}');

    expect(consumeWorkspaceLoginHandoff(storage)).toBe(true);
    expect(values.has(WORKSPACE_LOGIN_HANDOFF_STORAGE_KEY)).toBe(false);
    expect(consumeWorkspaceLoginHandoff(storage)).toBe(false);
    expect(values.get('nanoflow.android-widget-bootstrap')).toBe('{"originOwnerUserId":"user-1"}');
  });

  it('contains storage failures for the login handoff without throwing', () => {
    const storage = {
      getItem: () => { throw new Error('storage blocked'); },
      setItem: () => { throw new Error('storage blocked'); },
      removeItem: () => { throw new Error('storage blocked'); },
    } as unknown as Storage;

    expect(() => requestWorkspaceLoginHandoff(storage)).not.toThrow();
    expect(consumeWorkspaceLoginHandoff(storage)).toBe(false);
  });

  it('uses a fixed label and redacts both global error message and detail on sensitive startup routes', () => {
    const error = new Error(`bootstrap failed with ${TICKET_SENTINEL}`);
    const sensitive = formatStartupErrorLog(
      `全局错误: ticket=${TICKET_SENTINEL}`,
      error,
      WIDGET_BOOTSTRAP_URL_TELEMETRY_LABEL,
    );
    expect(sensitive.message).toBe(WIDGET_BOOTSTRAP_URL_TELEMETRY_LABEL);
    expect(sensitive.detail).toBe('[redacted]');
    expect(JSON.stringify(sensitive)).not.toContain(TICKET_SENTINEL);

    const ordinary = formatStartupErrorLog('safe diagnostic', 'safe detail', null);
    expect(ordinary).toEqual({ message: 'safe diagnostic', detail: 'safe detail' });
  });
});
