import { ChangeDetectionStrategy, Component, input } from '@angular/core';

export type WidgetBootstrapStatusRole = 'status' | 'alert';

/**
 * Minimal visible status surface for the widget bootstrap island. It has no
 * services or side effects so both the production entry and isolated preview
 * can mount the exact same component.
 */
@Component({
  selector: 'app-widget-bootstrap-status',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    style: 'display:block;position:relative;z-index:1;max-width:32rem;margin:0 auto;',
  },
  template: `
    <div
      data-testid="widget-bootstrap-status"
      [attr.role]="role()"
      [attr.aria-live]="role() === 'alert' ? 'assertive' : 'polite'"
      [hidden]="!visible()"
      class="widget-bootstrap-status">
      <span>{{ message() }}</span>
      @if (actionLabel()) {
        <button
          type="button"
          data-testid="widget-bootstrap-open-login"
          class="widget-bootstrap-open-login"
          (click)="actionHandler()?.()">
          {{ actionLabel() }}
        </button>
      }
    </div>
  `,
  styles: [`
    .widget-bootstrap-status {
      display: grid;
      justify-items: center;
      gap: 12px;
      padding: 24px 16px;
      color: var(--theme-text, #57534e);
      font: inherit;
      line-height: 1.6;
      text-align: center;
    }
    .widget-bootstrap-status[hidden] { display: none; }
    .widget-bootstrap-open-login {
      padding: 10px 16px;
      border: 1px solid currentColor;
      border-radius: 9999px;
      background: transparent;
      color: inherit;
      cursor: pointer;
      font: inherit;
      font-weight: 600;
      line-height: 1.4;
    }
    .widget-bootstrap-open-login:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
  `],
})
export class WidgetBootstrapStatusComponent {
  readonly message = input('');
  readonly role = input<WidgetBootstrapStatusRole>('status');
  readonly visible = input(true);
  readonly actionLabel = input('');
  readonly actionHandler = input<(() => void) | null>(null);
}
