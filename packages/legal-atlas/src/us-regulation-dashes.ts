import { US_REGULATION_DASHED_PARTS } from "./us-regulation-parts";

/**
 * Whether a part of the Code of Federal Regulations prints sections with a
 * dash, and whether a zero can follow it (`86.1811-04`).
 */
export type DashedSections = "none" | "without_zero" | "with_zero";

const ZERO_MARK = "-0";

const PARTS = new Map<string, ReadonlyMap<string, DashedSections>>(
  Object.entries(US_REGULATION_DASHED_PARTS.titles).map(([title, parts]) => [
    title,
    new Map(
      parts
        .split(" ")
        .map((part) =>
          part.endsWith(ZERO_MARK)
            ? [part.slice(0, -ZERO_MARK.length), "with_zero"]
            : [part, "without_zero"],
        ),
    ),
  ]),
);

export const dashedSectionsOfPart = (
  title: number,
  part: string,
): DashedSections => PARTS.get(String(title))?.get(part) ?? "none";
