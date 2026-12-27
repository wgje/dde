import { ChangeDetectionStrategy, Component, EventEmitter, input, Output } from '@angular/core';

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
      {{ message() }}
      @if (canLogin()) {
        <button type="button" class="widget-bootstrap-action" data-testid="widget-bootstrap-login"
          (click)="loginRequested.emit()">前往登录</button>
      }
    </div>
  `,
  styles: [`
    .widget-bootstrap-status {
      padding: 24px 16px;
      color: var(--theme-text, #57534e);
      font: inherit;
      line-height: 1.6;
      text-align: center;
    }
    .widget-bootstrap-status[hidden] { display: none; }
    .widget-bootstrap-action {
      display: block;
      min-height: 44px;
      margin: 12px auto 0;
      padding: 0 16px;
      border: 1px solid currentColor;
      border-radius: 8px;
      color: inherit;
      background: transparent;
      font: inherit;
      cursor: pointer;
    }
  `],
})
export class WidgetBootstrapStatusComponent {
  readonly message = input('');
  readonly role = input<WidgetBootstrapStatusRole>('status');
  readonly visible = input(true);
  readonly canLogin = input(false);
  @Output() readonly loginRequested = new EventEmitter<void>();
}
