import {
  MAX_LAYERS,
  organizationLayers,
  type OrganizationDraft,
  type OrgNode,
} from "../../../../../packages/workbench-core/src/teams/organization/Organization.ts";

export function organizationLayout(organization: OrganizationDraft) {
  const layers = organizationLayers(organization);
  const byLayer = new Map<number, OrgNode[]>();
  for (const node of organization.nodes) {
    const layer = layers.get(node.id) ?? MAX_LAYERS + 1;
    const row = byLayer.get(layer);
    if (row) row.push(node);
    else byLayer.set(layer, [node]);
  }
  const positions = new Map<
    string,
    { x: number; y: number; width: number; height: number; layer: number }
  >();
  const maxLayer = Math.max(0, ...byLayer.keys());
  const width = Math.max(1200, ...[...byLayer.values()].map((row) => row.length * 293 + 189));
  for (const [layer, row] of byLayer) {
    const slot = layer > 2 ? 264 : 293;
    const cardWidth = layer === 1 ? 240 : layer > 2 ? 224 : 216;
    const cardHeight = layer === 1 ? 86 : 78;
    const rowWidth = (row.length - 1) * slot + cardWidth;
    const offset = (width - rowWidth) / 2;
    row.forEach((node, index) => {
      positions.set(node.id, {
        x: offset + index * slot,
        y: layer === 1 ? 48 : 273 + (layer - 2) * 230,
        width: cardWidth,
        height: cardHeight,
        layer,
      });
    });
  }
  return {
    positions,
    width,
    height: Math.max(640, 273 + Math.max(0, maxLayer - 2) * 230 + 78 + 48),
  };
}
