import "./taskIdentity.css";

export function taskHint(id: string) {
  return { title: id, "data-task-hint": id };
}

export function taskDisplayTitle(title: string | undefined, id: string, fallback: string) {
  const text = title?.trim() ?? "";
  if (text === id || text === `#${id}`) return fallback;
  if (text.endsWith(` #${id}`)) return text.slice(0, -(id.length + 2)).trim() || fallback;
  // Older numbered tasks use a display alias such as #025 for t25.
  const alias = /(?: ·)?\s+#0*(\d+)$/.exec(text);
  if (alias && new RegExp(`(?:^|\\D)0*${alias[1]}$`).test(id)) {
    return text.slice(0, alias.index).trim() || fallback;
  }
  return text || fallback;
}
