import type { ViewerLine } from "@/lib/pdf/viewer-protocol";

type Paragraph = { line: number; text: string; heading: boolean };

const listStart = /^(?:[•◦▪‣–—]|\(?[\p{N}]+[.)]|[\p{L}][.)]|§)\s/u;
const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u;

// Darkline reports the line centre, not its leading edge. Keep its reading
// order, including column breaks, and never strip a printed hyphen or number.
const continues = (previous: ViewerLine, line: ViewerLine) => {
  const height = Math.max(line.height, previous.height);
  const gap = line.y - previous.y;
  const dx = line.x - previous.x;
  const halfDifference = (line.width - previous.width) / 2;
  const edge = Math.min(
    Math.abs(dx - halfDifference),
    Math.abs(dx + halfDifference),
  );
  return (
    gap > height * 0.4 &&
    gap < height * 1.8 &&
    Math.abs(line.height - previous.height) < height * 0.18 &&
    edge < height &&
    !listStart.test(line.text.trimStart())
  );
};

export const readingFlow = (lines: readonly ViewerLine[]) => {
  const heights = lines.map((line) => line.height).toSorted((a, b) => a - b);
  const body = heights.at(Math.floor(heights.length / 2)) ?? 0;
  const paragraphs: Paragraph[] = [];
  let previous: ViewerLine | undefined;
  for (const [index, line] of lines.entries()) {
    const text = line.text.trim();
    if (!text) {
      previous = undefined;
      continue;
    }
    const last = paragraphs.at(-1);
    if (previous && last && continues(previous, line)) {
      const join =
        last.text.endsWith("-") || unspaced.test(last.text) ? "" : " ";
      last.text += join + text;
    } else {
      paragraphs.push({
        line: index,
        text,
        heading: line.height > body * 1.22,
      });
    }
    previous = line;
  }
  return paragraphs;
};
