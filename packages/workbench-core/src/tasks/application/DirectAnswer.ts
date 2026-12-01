export function answerSelfContainedCalculation(goal: string): string | undefined {
  const match =
    /^(?:(?:what is|calculate)\s+|(?:计算|请计算)\s*)?(\d{1,9})\s*([+\-*×])\s*(\d{1,9})\s*[?？]?$/iu.exec(
      goal.trim(),
    );
  if (!match) return undefined;
  const left = BigInt(match[1]!);
  const right = BigInt(match[3]!);
  switch (match[2]) {
    case "+":
      return String(left + right);
    case "-":
      return String(left - right);
    default:
      return String(left * right);
  }
}
