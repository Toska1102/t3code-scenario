import { createElement, useMemo, type ReactNode } from "react";
import { parseMessageMarkdown } from "@t3tools/shared/messageMarkdown";
import "./goalMarkdown.css";

const tags = new Set([
  "p",
  "em",
  "strong",
  "del",
  "code",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "br",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
]);

const tableContainers = new Set(["table", "thead", "tbody", "tr"]);

type MarkdownNode = ReturnType<typeof parseMessageMarkdown>["children"][number];

function renderNode(node: MarkdownNode, key: number): ReactNode {
  if (node.type === "text") return node.value;
  if (node.type !== "element") return null;
  const children = tableContainers.has(node.tagName)
    ? node.children.filter((child) => child.type === "element").map(renderNode)
    : node.children.map(renderNode);
  if (node.tagName === "a") {
    const href = node.properties.href;
    return typeof href === "string" && /^(https?:|mailto:)/iu.test(href) ? (
      <a key={key} href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ) : (
      children
    );
  }
  if (node.tagName === "img") return String(node.properties.alt ?? "");
  if (!tags.has(node.tagName)) return children;
  const start =
    node.tagName === "ol" && typeof node.properties.start === "number"
      ? node.properties.start
      : undefined;
  return createElement(node.tagName, { key, start }, children);
}

export function GoalMarkdown({ text }: { text: string }) {
  const content = useMemo(() => parseMessageMarkdown(text).children.map(renderNode), [text]);
  return <div className="task-markdown">{content}</div>;
}
