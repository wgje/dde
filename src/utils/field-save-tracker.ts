/** Tracks acknowledgements independently per field; contains no payloads or write operations. */
export type FieldSaveState = 'idle' | 'saving' | 'failed';
export type FieldSaveTicket<Field extends string> = Readonly<{ field: Field; revision: number }>;

export class FieldSaveTracker<Field extends string> {
  private revision = 0;
  private readonly fields = new Map<Field, { revision: number; state: 'saving' | 'failed' }>();

  get state(): FieldSaveState {
    let pending = false;
    for (const entry of this.fields.values()) {
      if (entry.state === 'failed') return 'failed';
      pending = true;
    }
    return pending ? 'saving' : 'idle';
  }

  start(field: Field): FieldSaveTicket<Field> {
    const revision = ++this.revision;
    this.fields.set(field, { revision, state: 'saving' });
    return Object.freeze({ field, revision });
  }

  isCurrent(ticket: FieldSaveTicket<Field>): boolean {
    const entry = this.fields.get(ticket.field);
    return entry?.revision === ticket.revision && entry.state === 'saving';
  }

  finish(ticket: FieldSaveTicket<Field>, saved: boolean): boolean {
    if (!this.isCurrent(ticket)) return false;
    if (saved) this.fields.delete(ticket.field);
    else this.fields.set(ticket.field, { revision: ticket.revision, state: 'failed' });
    return true;
  }

  reset(): void { this.fields.clear(); }
}
