import { panic } from "better-result";

import { DOCUMENT_MARKS } from "@stll/ui/document-mark-artwork";
import type { MarkShape } from "@stll/ui/document-mark-artwork";

const SVG = "http://www.w3.org/2000/svg";

const drawShape = ({ attrs, children = [], tag }: MarkShape): SVGElement => {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attrs)) {
    // The artwork names its attributes the way React does.
    node.setAttribute(
      name.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`),
      value,
    );
  }
  for (const child of children) {
    node.append(drawShape(child));
  }
  return node;
};

/** Draws the file type's own mark into a plain dialog, from the artwork the
 *  app's `DocumentMark` draws. The PDF mark has no gradients to resolve. */
export const drawDocumentMark = (id: string, kind: "pdf") => {
  const target =
    document.querySelector(`#${id}`) ??
    panic(`The dialog has no element ${id}`);
  const { shapes, viewBox } = DOCUMENT_MARKS[kind];
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none");
  svg.setAttribute("viewBox", viewBox);
  for (const shape of shapes) {
    svg.append(drawShape(shape));
  }
  target.replaceChildren(svg);
};
