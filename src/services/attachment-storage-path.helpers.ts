export interface AttachmentStoragePathInput {
  userId: string;
  projectId: string;
  taskId: string;
  attachmentId: string;
  fileName: string;
  storageGeneration?: string;
}

export function sanitizeAttachmentPathSegment(segment: string): string {
  return segment
    .replace(/\.\.+/g, '')
    .replace(/[\/\\]/g, '')
    .replace(/[<>:"|?*\x00-\x1f]/g, '')
    .trim();
}

export function isValidAttachmentPathSegment(segment: string): boolean {
  if (!segment || segment.length === 0) return false;
  if (segment.length > 255) return false;
  if (segment.includes('..')) return false;
  if (segment.includes('/') || segment.includes('\\')) return false;
  return /^[a-zA-Z0-9_-]+$/.test(segment);
}

export function buildAttachmentStoragePath(input: AttachmentStoragePathInput): string {
  const segments = [input.userId, input.projectId, input.taskId, input.attachmentId];
  if (segments.some(segment => !isValidAttachmentPathSegment(segment))) {
    throw new Error('Invalid attachment storage path identity');
  }

  const fileExt = sanitizeAttachmentPathSegment(input.fileName.split('.').pop() || 'bin');
  if (!isValidAttachmentPathSegment(fileExt)) {
    throw new Error('Invalid attachment storage path extension');
  }

  const generation = input.storageGeneration;
  if (generation !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(generation)) {
    throw new Error('Invalid attachment storage generation');
  }
  const objectName = generation === undefined ? input.attachmentId : `${input.attachmentId}--${generation}`;
  return `${input.userId}/${input.projectId}/${input.taskId}/${objectName}.${fileExt}`;
}
