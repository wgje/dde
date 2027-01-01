import {
  ChangeDetectionStrategy, Component, ElementRef, HostListener,
  computed, effect, inject, input, output, signal,
} from '@angular/core';

export interface TextScopeTask {
  id: string;
  title: string;
  displayId: string;
}

/** Emits a root ID; the existing workspace still owns task/subtree filtering. */
@Component({
  selector: 'app-text-view-header',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.is-mobile]': 'isMobile()' },
  templateUrl: './text-view-header.component.html',
  styleUrl: './text-view-header.component.css',
})
export class TextViewHeaderComponent {
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  readonly isMobile = input(false);
  readonly isOpen = input(false);
  readonly roots = input<readonly TextScopeTask[]>([]);
  readonly selected = input('all');
  readonly label = input('全部任务');
  readonly menuToggle = output<void>();
  readonly columnCollapse = output<void>();
  readonly openChange = output<boolean>();
  readonly scopeChange = output<string>();
  readonly instanceId = `text-scope-${crypto.randomUUID()}`;
  readonly query = signal('');
  readonly activeIndex = signal(0);
  private readonly searchIndex = computed(() => this.roots().map(task => ({
    task, text: this.normalize(`${task.title} ${task.displayId}`),
  })));
  readonly matches = computed(() => {
    const terms = this.normalize(this.query()).split(/\s+/).filter(Boolean);
    return this.searchIndex().filter(entry => terms.every(term => entry.text.includes(term)))
      .map(entry => entry.task);
  });
  readonly activeOptionId = computed(() => `${this.instanceId}-option-${this.activeIndex()}`);
  readonly resultLabel = computed(() => this.query().trim()
    ? `匹配 ${this.matches().length} / ${this.roots().length} 个分支`
    : `${this.roots().length} 个任务分支`);

  constructor() {
    effect(() => {
      if (!this.isOpen()) {
        this.query.set('');
        this.activeIndex.set(0);
        return;
      }
      this.query.set('');
      this.activeIndex.set(this.roots().findIndex(task => task.id === this.selected()) + 1);
      queueMicrotask(() => {
        if (this.isOpen()) {
          this.searchInput?.focus();
          this.revealActiveOption();
        }
      });
    });
  }

  toggle(event: Event): void {
    event.stopPropagation();
    this.openChange.emit(!this.isOpen());
  }

  updateQuery(value: string): void {
    this.query.set(value);
    this.activeIndex.set(value.trim() && this.matches().length ? 1 : 0);
  }

  choose(value: string): void {
    this.scopeChange.emit(value);
    this.close(true);
  }

  close(restoreFocus = false): void {
    this.openChange.emit(false);
    if (restoreFocus) queueMicrotask(() => this.element.nativeElement.querySelector<HTMLButtonElement>('.scope-trigger')?.focus());
  }

  private ignoreSearchKey(event: KeyboardEvent): boolean {
    return event.isComposing || event.keyCode === 229 || (event.repeat && ['Enter', 'Escape'].includes(event.key));
  }

  onKeydown(event: KeyboardEvent): void {
    if (this.ignoreSearchKey(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.close(true);
      return;
    }
    const count = this.matches().length + 1;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      if ((event.key === 'Home' || event.key === 'End') && event.target === this.searchInput) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
        : (this.activeIndex() + (event.key === 'ArrowDown' ? 1 : -1) + count) % count;
      this.activeIndex.set(next);
      this.searchInput?.focus();
      this.revealActiveOption();
    } else if (event.key === 'Enter' && event.target === this.searchInput) {
      event.preventDefault();
      const task = this.matches()[this.activeIndex() - 1];
      // No-match search must not silently reset the chosen task range.
      if (this.activeIndex() === 0 && (!this.query().trim() || this.matches().length > 0)) this.choose('all');
      else if (task) this.choose(task.id);
    }
  }

  @HostListener('document:click', ['$event'])
  onOutsideClick(event: Event): void {
    if (this.isOpen() && event.target instanceof Node && !this.element.nativeElement.contains(event.target)) {
      this.close();
    }
  }

  private get searchInput(): HTMLInputElement | null {
    return this.element.nativeElement.querySelector<HTMLInputElement>('input[role="combobox"]');
  }

  private revealActiveOption(): void {
    this.element.nativeElement.querySelector<HTMLElement>(`[id="${this.activeOptionId()}"]`)
      ?.scrollIntoView?.({ block: 'nearest' });
  }

  private normalize(value: string): string {
    return value.normalize('NFKC').toLocaleLowerCase().trim();
  }
}
