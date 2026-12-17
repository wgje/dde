import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { DemoPreviewPageComponent } from './demo-preview-page.component';
import { DemoProjectShellTaskDeepLinkPreviewComponent } from './demo-project-shell-task-deep-link-preview.component';
import { resolveDemoPreviewScenario } from './demo-preview-registry';

describe('DemoProjectShellTaskDeepLinkPreviewComponent', () => {
  afterEach(() => TestBed.resetTestingModule());

  function patchPreviewInputs(): void {
    const definition = (DemoProjectShellTaskDeepLinkPreviewComponent as unknown as {
      ɵcmp: { inputs: Record<string, unknown> };
    }).ɵcmp;
    definition.inputs = { ...definition.inputs, state: ['state', 0, null] };
  }

  async function create(state: string) {
    patchPreviewInputs();
    await TestBed.configureTestingModule({ imports: [DemoProjectShellTaskDeepLinkPreviewComponent] }).compileComponents();
    const fixture = TestBed.createComponent(DemoProjectShellTaskDeepLinkPreviewComponent);
    fixture.componentRef.setInput('state', state);
    fixture.detectChanges();
    return fixture;
  }

  it('valid before state mounts the real controller and publishes a scoped task on click', async () => {
    const fixture = await create('valid-before');
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('app-toast-container')).not.toBeNull();
    expect(host.querySelector('[data-testid="task-deep-link-result"]')).toBeNull();
    expect(fixture.componentInstance.invocationCount()).toBe(0);

    (host.querySelector('[data-testid="task-deep-link-run"]') as HTMLButtonElement).click();
    fixture.detectChanges();

    expect(fixture.componentInstance.invocationCount()).toBe(1);
    const targetId = fixture.componentInstance.fixture().targetId;
    expect(targetId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fixture.componentInstance.outcome()).toBe('flow');
    expect(fixture.componentInstance.selectedTaskId()).toBe(targetId);
    expect(host.querySelector('[data-testid="task-deep-link-result"]')?.textContent).toContain('Flow 已发布');
    expect(host.querySelector('[data-testid="task-deep-link-selected"]')?.textContent).toContain(targetId);
  });

  it.each(['archived', 'cross-project'] as const)('%s before state rejects the target without publishing Flow', async (mode) => {
    const fixture = await create(`${mode}-before`);
    const host = fixture.nativeElement as HTMLElement;

    (host.querySelector('[data-testid="task-deep-link-run"]') as HTMLButtonElement).click();
    fixture.detectChanges();

    expect(fixture.componentInstance.invocationCount()).toBe(1);
    expect(fixture.componentInstance.outcome()).toBe('workspace');
    expect(fixture.componentInstance.selectedTaskId()).toBeNull();
    expect(fixture.componentInstance.navigationPath()).toBe('/projects');
    expect(host.querySelector('[data-testid="task-deep-link-result"]')?.textContent).toContain('已回到工作区');
    expect(host.querySelector('[data-testid="toast-stack"]')?.textContent).toContain('任务不存在');
  });

  it.each([
    ['valid-result', 'flow', true],
    ['archived-result', 'workspace', false],
    ['cross-project-result', 'workspace', false],
  ] as const)('%s direct link renders recorded result without invoking the controller', async (state, expectedOutcome, hasSelection) => {
    const fixture = await create(state);
    const host = fixture.nativeElement as HTMLElement;
    const targetId = fixture.componentInstance.fixture().targetId;

    expect(targetId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fixture.componentInstance.invocationCount()).toBe(0);
    expect(fixture.componentInstance.outcome()).toBe(expectedOutcome);
    expect(fixture.componentInstance.selectedTaskId()).toBe(hasSelection ? targetId : null);
    expect(host.querySelector('[data-testid="task-deep-link-run"]')).toBeNull();
    expect(host.querySelector('[data-testid="task-deep-link-result-direct"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="task-deep-link-result"]')).not.toBeNull();
  });

  it('registers before and result links for valid, archived and cross-project fixtures', () => {
    for (const state of ['valid-before', 'valid-result', 'archived-before', 'archived-result', 'cross-project-before', 'cross-project-result']) {
      expect(resolveDemoPreviewScenario('task-deep-link', state)).toBeDefined();
    }
  });

  it('maps the standalone preview page to the real fixture', async () => {
    patchPreviewInputs();
    const pageDefinition = (DemoPreviewPageComponent as unknown as {
      ɵcmp: { inputs: Record<string, unknown> };
    }).ɵcmp;
    pageDefinition.inputs = {
      ...pageDefinition.inputs,
      widget: ['widget', 1, null],
      state: ['state', 1, null],
    };
    await TestBed.configureTestingModule({ imports: [DemoPreviewPageComponent] }).compileComponents();
    const page = TestBed.createComponent(DemoPreviewPageComponent);
    page.componentRef.setInput('widget', 'task-deep-link');
    page.componentRef.setInput('state', 'valid-before');
    page.detectChanges();

    expect(page.nativeElement.querySelector('app-demo-project-shell-task-deep-link-preview')).not.toBeNull();
    expect(page.nativeElement.querySelector('[data-testid="task-deep-link-run"]')).not.toBeNull();
  });
});