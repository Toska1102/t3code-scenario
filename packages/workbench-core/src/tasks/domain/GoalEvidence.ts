interface Block {
  readonly id: string;
  readonly markdown: string;
}

export function locateGoalBlocks(blocks: readonly Block[]) {
  let start = 0;
  const locations = blocks.map(({ id, markdown }) => {
    const location = { id, markdown, start, end: start + markdown.length };
    start = location.end + 2;
    return location;
  });
  return { text: blocks.map(({ markdown }) => markdown).join("\n\n"), locations };
}

export function splitLegacyGoalBody(text: string) {
  return text.split(/(?<=[^\n])\n\n(?=[^\n])/u).map((markdown, index) => ({
    id: `p${index + 1}`,
    markdown,
  }));
}

export function locateUniqueQuote(text: string, quote: string) {
  const start = text.indexOf(quote);
  if (!quote.trim() || start < 0 || text.indexOf(quote, start + 1) !== -1) return;
  return { start, end: start + quote.length };
}
