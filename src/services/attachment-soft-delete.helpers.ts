import type { Attachment } from '../models';

export function markAttachmentAsDeleted(attachment: Attachment, deletedAt: string): Attachment {
  return {
    ...attachment,
    deletedAt,
  };
}

export function isDeletedAttachment(attachment: Attachment): boolean {
  return !!attachment.deletedAt;
}

export function restoreDeletedAttachment(attachment: Attachment, replacement?: Attachment): Attachment {
  if (!attachment.deletedAt) return attachment;
  if (!replacement || replacement.id !== attachment.id || !replacement.storageGeneration
    || replacement.storageGeneration === attachment.storageGeneration || replacement.deletedAt) {
    throw new Error('Restoring an attachment requires a new durable object generation');
  }
  return { ...replacement, createdAt: attachment.createdAt };
}

export function filterActiveAttachments(attachments: Attachment[]): Attachment[] {
  return attachments.filter(attachment => !isDeletedAttachment(attachment));
}
