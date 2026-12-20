import { ComponentFixture, TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';

import { BlackBoxTextInputComponent } from './black-box-text-input.component';

describe('BlackBoxTextInputComponent', () => {
  async function render(): Promise<{
    component: BlackBoxTextInputComponent;
    fixture: ComponentFixture<BlackBoxTextInputComponent>;
    submitted: string[];
  }> {
    await TestBed.configureTestingModule({
      imports: [BlackBoxTextInputComponent],
    }).compileComponents();

    const fixture = TestBed.createComponent(BlackBoxTextInputComponent);
    const component = fixture.componentInstance;
    const submitted: string[] = [];
    component.submitted.subscribe(value => submitted.push(value));
    fixture.detectChanges();
    return { component, fixture, submitted };
  }

  it('uses the shared outlined multiline field and keeps submit outside the editor', async () => {
    const { fixture } = await render();
    const input = fixture.nativeElement.querySelector('[data-testid="black-box-text-input"]') as HTMLTextAreaElement;
    const submit = fixture.nativeElement.querySelector('[data-testid="black-box-submit"]') as HTMLButtonElement;

    expect(input.classList.contains('nf-outlined-field-control')).toBe(true);
    expect(input.closest('label.nf-outlined-field')?.querySelector('.nf-outlined-field-label')?.textContent?.trim()).toBe('想法');
    expect(fixture.nativeElement.querySelector('.nf-outlined-warm')).not.toBeNull();
    expect(input.parentElement?.contains(submit)).toBe(false);
  });

  it('does not submit while IME composition is active on Enter', async () => {
    const { component, submitted } = await render();
    component.inputText = '正在输入';

    component.onEnterKey(new KeyboardEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      isComposing: true,
    }));

    expect(submitted).toEqual([]);
    expect(component.inputText).toBe('正在输入');
  });

  it('submits trimmed text on Ctrl+Enter after composition has settled', async () => {
    const { component, submitted } = await render();
    component.inputText = '  想法  ';

    component.onEnterKey(new KeyboardEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
    }));

    expect(submitted).toEqual(['想法']);
    expect(component.inputText).toBe('');
  });
});
