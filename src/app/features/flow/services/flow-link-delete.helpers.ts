import type { LinkDataRef } from '../../../../models/flow-view-state';

export function isSavedFlowConnectionLink(
  linkData: Record<string, unknown> | null | undefined,
): boolean {
  const projectionSource = linkData?.['linkSource'];
  if (projectionSource === 'hierarchy') return false;
  if (projectionSource === 'stored-connection') return true;

  // Legacy snapshots predate linkSource. A canonical connection ID is safer than the old
  // styling flag, which merely described the rendered template.
  const connectionId = linkData?.['connectionId'];
  return typeof connectionId === 'string' && connectionId.length > 0 ||
    linkData?.['isCrossTree'] === true;
}

export interface FlowLinkDeleteRequest {
  fromKey: string;
  toKey: string;
  /** 跨树关联的 canonical entity ID；旧 link 缺失时保持端点兼容路径。 */
  connectionId?: string;
  isCrossTree: boolean;
}

export function resolveFlowLinkDeleteRequest(
  linkData: LinkDataRef['data'] | null | undefined,
): FlowLinkDeleteRequest | null {
  const fromKey = linkData?.['from'];
  const toKey = linkData?.['to'];

  if (typeof fromKey !== 'string' || typeof toKey !== 'string') {
    return null;
  }

  if (!fromKey || !toKey) {
    return null;
  }

  const connectionId = linkData?.['connectionId'];
  return {
    fromKey,
    toKey,
    ...(typeof connectionId === 'string' && connectionId ? { connectionId } : {}),
    isCrossTree: isSavedFlowConnectionLink(linkData),
  };
}

export function resolveCrossTreeDeleteRequests(
  selectedLinks: LinkDataRef['data'][],
): FlowLinkDeleteRequest[] {
  return selectedLinks
    .map(resolveFlowLinkDeleteRequest)
    .filter((request): request is FlowLinkDeleteRequest => request !== null && request.isCrossTree);
}
