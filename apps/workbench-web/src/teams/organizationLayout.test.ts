import { describe, expect, it } from "vite-plus/test";
import { organizationLayout } from "../../features/teams/organization/organizationLayout";
import { nativeOrganization } from "../../test/visual/nativeOrganization";

describe("organization board geometry", () => {
  it("centers all three layers in the final canvas, including the root", () => {
    const layout = organizationLayout(nativeOrganization());
    expect(layout.width).toBe(2240);
    expect(layout.height).toBe(640);
    expect(layout.positions.get("hr")).toEqual({
      x: 1000,
      y: 48,
      width: 240,
      height: 86,
      layer: 1,
    });
    expect(layout.positions.get("od")).toMatchObject({ x: 133, y: 273, width: 216, height: 78 });
    expect(layout.positions.get("ssc")).toMatchObject({ x: 1012, y: 273 });
    expect(layout.positions.get("recruit")).toMatchObject({ x: 1891, y: 273 });
    expect(layout.positions.get("ta")).toMatchObject({ x: 612, y: 503, width: 224, height: 78 });
    expect(layout.positions.get("benefit")).toMatchObject({ x: 1404, y: 503 });
  });

  it("keeps an expanded organization inside the canvas without overlapping siblings", () => {
    const organization = nativeOrganization();
    const template = organization.nodes.find((node) => node.id === "od")!;
    for (let index = 0; index < 8; index += 1) {
      organization.nodes.push({ ...template, id: `extra-${index}`, name: `岗位 ${index}` });
    }
    const layout = organizationLayout(organization);
    const root = layout.positions.get("hr")!;
    expect(root.x + root.width / 2).toBe(layout.width / 2);
    const siblings = [...layout.positions.values()].filter((node) => node.layer === 2);
    for (const [index, node] of siblings.entries()) {
      expect(node.x).toBeGreaterThanOrEqual(0);
      expect(node.x + node.width).toBeLessThanOrEqual(layout.width);
      if (index > 0) expect(node.x).toBeGreaterThan(siblings[index - 1]!.x + node.width);
    }
  });
});
