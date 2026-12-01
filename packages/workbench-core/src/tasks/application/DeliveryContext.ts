export const deliveryContextVersion = 1;

export function* outputRanges(text: string) {
  const batchChars = 24_000;
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + batchChars, text.length);
    if (end < text.length) {
      const lineEnd = text.lastIndexOf("\n", end - 1) + 1;
      if (lineEnd > start + batchChars / 2) end = lineEnd;
      else if (text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end--;
    }
    yield { start, end };
    start = end;
  }
}
