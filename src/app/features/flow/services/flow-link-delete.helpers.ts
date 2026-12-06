import type { LinkDataRef } from '../../../../models/flow-view-state';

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
    isCrossTree: linkData?.['isCrossTree'] === true,
  };
}

export function resolveCrossTreeDeleteRequests(
  selectedLinks: LinkDataRef['data'][],
): FlowLinkDeleteRequest[] {
  return selectedLinks
    .map(resolveFlowLinkDeleteRequest)
    .filter((request): request is FlowLinkDeleteRequest => request !== null && request.isCrossTree);
}
