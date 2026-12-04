import { InjectionToken } from '@angular/core';
import { clearTextTaskEditorDraftField, readTextTaskEditorDraft, writeTextTaskEditorDraftField,
  type TextTaskEditorDraftField, type TextTaskEditorDraftRecord, type TextTaskEditorDraftScope,
  type TextTaskEditorStringDraftField } from './text-task-editor-draft-storage';
import type { TaskAttentionDraftItem } from '../../../../models';

/** Allows isolated hosts to reuse the editor without accessing browser storage. */
export interface TextTaskEditorDraftStorage {
  read(scope: TextTaskEditorDraftScope): TextTaskEditorDraftRecord | null;
  write(scope: TextTaskEditorDraftScope, field: TextTaskEditorDraftField, value: string | TaskAttentionDraftItem[]): void;
  clear(scope: TextTaskEditorDraftScope, field: TextTaskEditorDraftField): void;
}

export const browserTextTaskEditorDraftStorage: TextTaskEditorDraftStorage = {
  read: readTextTaskEditorDraft,
  write(scope, field, value) {
    if (field === 'attentionRows') writeTextTaskEditorDraftField(scope, field, value as TaskAttentionDraftItem[]);
    else writeTextTaskEditorDraftField(scope, field as TextTaskEditorStringDraftField, value as string);
  },
  clear: clearTextTaskEditorDraftField,
};

export const TEXT_TASK_EDITOR_DRAFT_STORAGE = new InjectionToken<TextTaskEditorDraftStorage>(
  'Text task editor draft storage', { providedIn: 'root', factory: () => browserTextTaskEditorDraftStorage },
);
