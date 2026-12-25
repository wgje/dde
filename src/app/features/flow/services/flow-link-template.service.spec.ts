import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import * as go from 'gojs';
import { configureLinkingTool } from './flow-link-template-linking-tool.helpers';

describe('flow-link-template.service.ts', () => {
  it('应让移动端关联块保持无直接 click 处理并扩大触控热区', () => {
    const sourcePath = join(process.cwd(), 'src/app/features/flow/services/flow-link-template-panel.helpers.ts');
    const source = readFileSync(sourcePath, 'utf8');

    expect(source).toContain('// 桌面端保留标签点击直达编辑；移动端交由 ObjectSingleClicked 统一处理');
    expect(source).toContain('if (isMobile) {');
    expect(source).toContain('return {};');
    expect(source).toContain('minSize: new go.Size(44, 24)');
  });

  it('应在 LinkingTool 结束后清空临时起点端口状态，避免下一次拉线串用旧 source', () => {
    const sourcePath = join(process.cwd(), 'src/app/features/flow/services/flow-link-template-linking-tool.helpers.ts');
    const source = readFileSync(sourcePath, 'utf8');

    expect(source).toContain('const pointerPort = findEdgePortAtGestureStart(this, allowedPortIds);');
    expect(source).toContain('toolExt.startPort = null;');
    expect(source).toContain('toolExt.fromPort = null;');
    expect(source).toContain('toolExt.originalFromPort = null;');
  });

  it('应绑定连接线 points 和稳定曲率，避免模型刷新后重新选择路径', () => {
    const sourcePath = join(process.cwd(), 'src/app/features/flow/services/flow-link-template-builders.helpers.ts');
    const source = readFileSync(sourcePath, 'utf8');

    expect(source).toContain('adjusting: go.Link.End');
    expect(source).toContain("new go.Binding('curviness', 'curviness')");
    expect(source).toContain("new go.Binding('points').makeTwoWay()");
  });

  it.each([
    { startPort: '', currentPort: 'L', canStart: false },
    { startPort: 'L', currentPort: '', canStart: true },
  ])('only starts links using the gesture origin ($startPort → $currentPort)', ({ startPort, currentPort, canStart }) => {
    const diagram = new go.Diagram();
    const linkingTool = diagram.toolManager.linkingTool;
    linkingTool.diagram = diagram;
    linkingTool.canStart = () => true;

    const startPoint = new go.Point(10, 10);
    const currentPoint = new go.Point(30, 10);
    diagram.firstInput = Object.assign(new go.InputEvent(), { documentPoint: startPoint });
    diagram.lastInput = Object.assign(new go.InputEvent(), { documentPoint: currentPoint });
    diagram.findObjectAt = (point, navig) => {
      const port = new go.Shape();
      port.portId = point.x === startPoint.x ? startPort : currentPort;
      return navig?.(port) ?? null;
    };

    configureLinkingTool({
      diagram,
      allowedPortIds: ['L'],
      freeAngleLinkPoint: () => new go.Point(0, 0),
      make: go.GraphObject.make,
    });

    expect(linkingTool.canStart()).toBe(canStart);
  });

  it.each([
    { hitPortId: '', y: 10, canStart: false },
    { hitPortId: 'T', y: 10, canStart: true },
    { hitPortId: 'T', y: 32, canStart: false },
  ])('honors the physical port bounds for touch ($hitPortId at y=$y)', ({ hitPortId, y, canStart }) => {
    const diagram = new go.Diagram();
    const linkingTool = diagram.toolManager.linkingTool;
    linkingTool.diagram = diagram;
    linkingTool.canStart = () => true;
    diagram.firstInput = Object.assign(new go.InputEvent(), {
      documentPoint: new go.Point(10, y),
      event: { pointerType: 'touch' },
    });
    diagram.findObjectAt = <T extends go.GraphObject>(
      _point: go.Point,
      navig?: ((object: go.GraphObject) => T | null) | null,
    ): T | null => {
      const body = new go.Shape();
      body.portId = hitPortId;
      body.getDocumentPoint = spot => spot instanceof go.Spot && spot.x === 0 && spot.y === 0
        ? new go.Point(0, 0)
        : new go.Point(20, 20);
      if (!navig) return body as unknown as T;
      const edge = new go.Shape();
      edge.portId = 'T';
      return navig(edge) ?? null;
    };

    configureLinkingTool({
      diagram,
      allowedPortIds: ['T'],
      freeAngleLinkPoint: () => new go.Point(0, 0),
      make: go.GraphObject.make,
    });

    expect(linkingTool.canStart()).toBe(canStart);
  });

  it('重复配置 LinkingTool 不应叠加包装链', () => {
    const diagram = new go.Diagram();
    const linkingTool = diagram.toolManager.linkingTool;
    let originalDoActivateCalls = 0;
    linkingTool.doActivate = function() {
      originalDoActivateCalls += 1;
    };

    const make = go.GraphObject.make;
    const freeAngleLinkPoint = (() => new go.Point(0, 0)) as go.Link['getLinkPoint'];
    configureLinkingTool({
      diagram,
      allowedPortIds: ['T', 'B', 'L', 'R'],
      freeAngleLinkPoint,
      make,
    });
    const firstWrappedDoActivate = linkingTool.doActivate;
    const firstWrappedDoDeactivate = linkingTool.doDeactivate;
    const firstWrappedCanStart = linkingTool.canStart;
    const firstWrappedIsValidLink = linkingTool.isValidLink;

    configureLinkingTool({
      diagram,
      allowedPortIds: ['T', 'B', 'L', 'R'],
      freeAngleLinkPoint,
      make,
    });

    linkingTool.doActivate();

    expect(linkingTool.doActivate).toBe(firstWrappedDoActivate);
    expect(linkingTool.doDeactivate).toBe(firstWrappedDoDeactivate);
    expect(linkingTool.canStart).toBe(firstWrappedCanStart);
    expect(linkingTool.isValidLink).toBe(firstWrappedIsValidLink);
    expect(originalDoActivateCalls).toBe(1);
  });
});
