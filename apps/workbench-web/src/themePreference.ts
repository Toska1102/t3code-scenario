type WorkbenchTheme = "dark" | "light";

const themeKey = "t3code:workbench-theme";

export function readWorkbenchTheme(): WorkbenchTheme {
  return localStorage.getItem(themeKey) === "light" ? "light" : "dark";
}

export function applyWorkbenchTheme(theme: WorkbenchTheme) {
  document.documentElement.dataset.workbenchTheme = theme;
}

export function saveWorkbenchTheme(theme: WorkbenchTheme) {
  localStorage.setItem(themeKey, theme);
  applyWorkbenchTheme(theme);
}
