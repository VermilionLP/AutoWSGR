/**
 * 出征计划的编辑期校验：在保存和加入队列之前就把会导致运行失败的问题显示出来。
 * 只检查 GUI 已有数据能确定的问题，不替代后端和 RuntimePlanService 的校验。
 */
import type { PlanModel } from '../../model/PlanModel';
import type { MapData } from '../../model/MapDataLoader';
import type { PlanFleetPresetBindingViewObject } from '../../types/view.js';

export interface PlanIssue {
  /** error：运行时一定会失败；warning：可以运行但可能不是想要的结果。 */
  readonly level: 'error' | 'warning';
  readonly message: string;
}

const START_NODE = '0';

function uniqueUnknownNodes(nodes: readonly string[], mapData: MapData): string[] {
  return [...new Set(nodes.map(node => String(node).trim().toUpperCase()))]
    .filter(node => node && node !== START_NODE && !(node in mapData));
}

export function validateCombatPlan(
  plan: PlanModel,
  mapData: MapData | null,
  bindings: readonly PlanFleetPresetBindingViewObject[],
): PlanIssue[] {
  const issues: PlanIssue[] = [];
  const data = plan.data;
  const selected = (data.selected_nodes ?? []).map(node => String(node).trim().toUpperCase());

  if (!selected.some(node => node && node !== START_NODE)) {
    issues.push({ level: 'error', message: '路线只包含起点：请在地图上至少开启一个战斗节点' });
  }

  if (mapData && Object.keys(mapData).length > 0) {
    const unknown = uniqueUnknownNodes(
      [
        ...selected,
        ...(data.endpoint_nodes ?? []),
        ...Object.keys(data.node_args ?? {}),
      ],
      mapData,
    );
    if (unknown.length > 0) {
      issues.push({
        level: 'error',
        message: `节点 ${unknown.join('、')} 不在地图 ${plan.mapName} 上，请删除或重新选择`,
      });
    }

    const invalidDetour = Object.entries(data.node_args ?? {})
      .filter(([node, args]) => args?.detour && node in mapData && !mapData[node].detour)
      .map(([node]) => node);
    if (invalidDetour.length > 0) {
      issues.push({
        level: 'warning',
        message: `节点 ${invalidDetour.join('、')} 不是迂回点，设置的迂回不会生效`,
      });
    }
  }

  if (data.fleet_id != null && !(Number.isInteger(data.fleet_id) && data.fleet_id >= 1 && data.fleet_id <= 4)) {
    issues.push({ level: 'error', message: `出击舰队 ${data.fleet_id} 无效：只能是第 1–4 舰队` });
  }

  // 舰队方案被删除后，计划里保存的副本仍可运行；连副本都没有才会在运行时失败。
  const deleted = bindings.filter(binding => binding.source === 'deleted');
  const hasShips = (binding: PlanFleetPresetBindingViewObject): boolean => (
    binding.ships.some(slot => slot.primary || slot.candidates.length > 0)
  );
  const unusable = deleted.filter(binding => !hasShips(binding)).map(binding => binding.name);
  const copied = deleted.filter(hasShips).map(binding => binding.name);
  if (unusable.length > 0) {
    issues.push({
      level: 'error',
      message: `编队「${unusable.join('」「')}」已不存在：请在「编队配置」中移除或重新选择`,
    });
  }
  if (copied.length > 0) {
    issues.push({
      level: 'warning',
      message: `舰队方案「${copied.join('」「')}」已被删除，将使用计划里保存的副本`,
    });
  }

  return issues;
}
