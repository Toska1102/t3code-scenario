/** How `steps` order by dependency: layers of steps whose upstream are all in earlier layers. */
export const layersOf = <
  Node extends { readonly id: string; readonly dependsOn?: ReadonlyArray<string> | undefined },
>(
  steps: ReadonlyArray<Node>,
): ReadonlyArray<ReadonlyArray<Node>> | string => {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const depth = new Map<string, number>();
  const depthOf = (id: string, trail: ReadonlyArray<string>): number | string => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    const step = byId.get(id);
    if (step === undefined) return `step "${id}" does not exist`;
    if (trail.includes(id)) return `step "${id}" depends on itself`;
    let deepest = 0;
    for (const up of step.dependsOn ?? []) {
      const found = depthOf(up, [...trail, id]);
      if (typeof found === "string") return found;
      deepest = Math.max(deepest, found + 1);
    }
    depth.set(id, deepest);
    return deepest;
  };
  for (const step of steps) {
    const found = depthOf(step.id, []);
    if (typeof found === "string") return found;
  }
  const layers: Array<Array<Node>> = [];
  for (const step of steps) {
    const at = depth.get(step.id)!;
    (layers[at] ??= []).push(step);
  }
  return layers.map((layer) => [...layer]);
};
