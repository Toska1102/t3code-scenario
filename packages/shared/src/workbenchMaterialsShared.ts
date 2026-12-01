/**
 * Pure validation shared by the workbench file modules.
 * Spec defers file type and size limits ("待产品确认"); these conservative defaults are a
 * provisional implementation assumption: 25 MiB per file, 20 materials per project scope,
 * and a fixed extension whitelist.
 */
export const WORKBENCH_MATERIAL_DEFAULT_LIMITS = {
  maxMaterialBytes: 25 * 1024 * 1024,
  maxMaterialsPerScope: 20,
  maxNameChars: 255,
  allowedExtensions: [
    ".txt",
    ".md",
    ".csv",
    ".json",
    ".pdf",
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".gif",
    ".docx",
    ".xlsx",
    ".pptx",
    ".zip",
  ],
} as const;

export type WorkbenchMaterialLimits = {
  readonly maxMaterialBytes: number;
  readonly maxMaterialsPerScope: number;
  readonly maxNameChars: number;
  readonly allowedExtensions: readonly string[];
};

const MATERIAL_MIME_TYPES: Readonly<Record<string, readonly string[]>> = {
  ".txt": ["text/plain"],
  ".md": ["text/markdown", "text/plain"],
  ".csv": ["text/csv", "text/plain"],
  ".json": ["application/json"],
  ".pdf": ["application/pdf"],
  ".png": ["image/png"],
  ".jpg": ["image/jpeg"],
  ".jpeg": ["image/jpeg"],
  ".webp": ["image/webp"],
  ".gif": ["image/gif"],
  ".docx": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ".xlsx": ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ".pptx": ["application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ".zip": ["application/zip"],
};

export function workbenchMaterialMimeType(name: string, supplied: string): string {
  const allowed = MATERIAL_MIME_TYPES[name.slice(name.lastIndexOf(".")).toLowerCase()];
  const mimeType = supplied.split(";")[0]?.trim().toLowerCase() || allowed?.[0];
  if (!mimeType || !allowed?.includes(mimeType)) throw new Error("文件类型与扩展名不匹配。");
  return mimeType;
}

export function validateWorkbenchMaterialBytes(name: string, bytes: Uint8Array): void {
  const extension = name.slice(name.lastIndexOf(".")).toLowerCase();
  const header = new TextDecoder("latin1").decode(bytes.subarray(0, 12));
  const signatures: Readonly<Record<string, boolean>> = {
    ".pdf": header.startsWith("%PDF-"),
    ".png": bytes[0] === 137 && header.slice(1, 8) === "PNG\r\n\u001a\n",
    ".jpg": bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255,
    ".jpeg": bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255,
    ".gif": header.startsWith("GIF87a") || header.startsWith("GIF89a"),
    ".webp": header.startsWith("RIFF") && header.slice(8) === "WEBP",
    ".zip": header.startsWith("PK\u0003\u0004") || header.startsWith("PK\u0005\u0006"),
  };
  if (
    signatures[extension] === false ||
    ([".docx", ".xlsx", ".pptx"].includes(extension) && !header.startsWith("PK\u0003\u0004"))
  )
    throw new Error("文件内容与声明类型不匹配。");
  if ([".txt", ".md", ".csv", ".json"].includes(extension)) {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) throw new Error("文本文件包含二进制内容。");
    if (extension === ".json") JSON.parse(text);
  }
}

export function materialExtension(name: string, limits: WorkbenchMaterialLimits): string | null {
  const extension = name.slice(name.lastIndexOf(".")).toLowerCase();
  const hasDot = name.includes(".");
  return hasDot && limits.allowedExtensions.includes(extension) ? extension : null;
}

export function validateWorkbenchMaterialName(
  rawName: string,
  limits: WorkbenchMaterialLimits,
): string {
  const name = rawName.trim();
  if (name.length === 0) {
    throw new Error("文件名不能为空。");
  }
  if (name.length > limits.maxNameChars) {
    throw new Error(`文件名不能超过 ${limits.maxNameChars} 个字符。`);
  }
  // The name never reaches a path, but path-shaped and control characters are rejected explicitly.
  if (/[/\\\0]/.test(name) || name.includes("..") || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error("文件名包含不允许的字符。");
  }
  return name;
}
