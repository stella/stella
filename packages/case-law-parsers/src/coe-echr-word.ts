import { panic } from "better-result";
import { Buffer } from "node:buffer";
import { type Document, Element } from "slimdom";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

export const wordChildren = (node: Element, name?: string) =>
  Array.from(node.childNodes).filter(
    (child): child is Element =>
      child instanceof Element &&
      child.namespaceURI === WORD &&
      (name === undefined || child.localName === name),
  );

export const wordChild = (node: Element | undefined, name: string) =>
  node === undefined ? undefined : wordChildren(node, name).at(0);

export const wordAttr = (node: Element | undefined, name = "val") =>
  node?.getAttributeNS(WORD, name) ?? undefined;

export const wordDescendants = (node: Element | Document, name: string) =>
  Array.from(node.getElementsByTagNameNS(WORD, name));

export const isWordElement = (node: Element) => node.namespaceURI === WORD;

export const readWordInlineText = (
  node: Element | undefined,
): string | undefined => {
  if (node === undefined || !isWordElement(node)) {
    return undefined;
  }
  if (node.localName === "t") {
    return node.textContent ?? "";
  }
  const hex = wordAttr(node, "char") ?? "";
  return node.localName === "sym" && /^[a-f\d]{1,5}$/iu.test(hex)
    ? String.fromCodePoint(
        Buffer.from(hex.padStart(6, "0"), "hex").readUIntBE(0, 3),
      )
    : undefined;
};

const NON_VISIBLE_WORD_SUBTREES = new Set([
  "rPr",
  "pPr",
  "del",
  "delText",
  "moveFrom",
  "instrText",
]);
const COMPATIBILITY =
  "http://schemas.openxmlformats.org/markup-compatibility/2006";
const SUPPORTED_CHOICES = new Set([
  WORD,
  "http://schemas.openxmlformats.org/drawingml/2006/main",
  "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
  "http://schemas.microsoft.com/office/word/2010/wordprocessingShape",
  "http://schemas.microsoft.com/office/word/2010/wordprocessingGroup",
  "urn:schemas-microsoft-com:vml",
]);

export type WordVisibleChildren = (node: Element) => Element[];

const supportedChoice = (choice: Element) => {
  const requires = choice.getAttribute("Requires")?.trim();
  return (
    Boolean(requires) &&
    (requires ?? "")
      .split(/\s+/u)
      .every((prefix) =>
        SUPPORTED_CHOICES.has(choice.lookupNamespaceURI(prefix) ?? ""),
      )
  );
};

export const createWordVisibleChildren =
  (readStyle: ReturnType<typeof createWordStyleReader>): WordVisibleChildren =>
  (node) => {
    const children = Array.from(node.childNodes).filter(
      (child): child is Element =>
        child instanceof Element &&
        !(
          isWordElement(child) && NON_VISIBLE_WORD_SUBTREES.has(child.localName)
        ) &&
        !(
          isWordElement(child) &&
          child.localName === "r" &&
          isHiddenRun(child, readStyle)
        ),
    );
    if (
      node.namespaceURI !== COMPATIBILITY ||
      node.localName !== "AlternateContent"
    ) {
      return children;
    }
    const alternatives = children.filter(
      (child) => child.namespaceURI === COMPATIBILITY,
    );
    const selected =
      alternatives.find(
        (child) => child.localName === "Choice" && supportedChoice(child),
      ) ?? alternatives.find((child) => child.localName === "Fallback");
    return selected === undefined ? [] : [selected];
  };

const isHiddenRun = (
  run: Element,
  readStyle: ReturnType<typeof createWordStyleReader>,
) => {
  const props = wordChild(run, "rPr");
  if (wordChild(props, "vanish") !== undefined) {
    return enabled(props, "vanish");
  }
  const style = wordAttr(wordChild(props, "rStyle"));
  let hidden = false;
  for (const properties of style === undefined
    ? []
    : readStyle(style).runProperties) {
    if (enabled(properties, "vanish")) {
      hidden = !hidden;
    }
  }
  return hidden;
};

export const enabled = (properties: Element | undefined, name: string) => {
  const node = wordChild(properties, name);
  const val = wordAttr(node);
  return node !== undefined && val !== "0" && val !== "false" && val !== "off";
};

const WORD_INTEGER = /^[\t\n\r ]*\+?(?<digits>[0-9]+)[\t\n\r ]*(?![\s\S])/u;

export const integer = (raw: string | undefined) =>
  parseIntegerToken(raw?.match(WORD_INTEGER)?.groups?.["digits"], {
    sign: "unsigned",
  }).unwrapOr(undefined);

const ROMAN = [
  [1000, "M"],
  [900, "CM"],
  [500, "D"],
  [400, "CD"],
  [100, "C"],
  [90, "XC"],
  [50, "L"],
  [40, "XL"],
  [10, "X"],
  [9, "IX"],
  [5, "V"],
  [4, "IV"],
  [1, "I"],
] as const;

export const formatWordNumber = (
  value: number,
  format: string | undefined,
): string | undefined => {
  if (format === undefined || format === "decimal") {
    return String(value);
  }
  if (format === "decimalZero") {
    return String(value).padStart(2, "0");
  }
  if (format === "none") {
    return "";
  }
  if (
    (format === "upperRoman" || format === "lowerRoman") &&
    value > 0 &&
    value <= 3999
  ) {
    let remaining = value;
    let roman = "";
    for (const [amount, token] of ROMAN) {
      roman += token.repeat(Math.floor(remaining / amount));
      remaining %= amount;
    }
    return format === "lowerRoman" ? roman.toLowerCase() : roman;
  }
  if (
    (format === "upperLetter" || format === "lowerLetter") &&
    value > 0 &&
    value <= 260
  ) {
    const base = format === "lowerLetter" ? 97 : 65;
    return String.fromCodePoint(base + ((value - 1) % 26)).repeat(
      Math.ceil(value / 26),
    );
  }
  return undefined;
};

type NumberingLevel = {
  start: number;
  format: string | undefined;
  pattern: string;
  restart: number | undefined;
  style: string | undefined;
};

const readLevel = (element: Element): NumberingLevel => ({
  start: integer(wordAttr(wordChild(element, "start"))) ?? 1,
  format: wordAttr(wordChild(element, "numFmt")),
  pattern: wordAttr(wordChild(element, "lvlText")) ?? "",
  restart: integer(wordAttr(wordChild(element, "lvlRestart"))),
  style: wordAttr(wordChild(element, "pStyle")),
});

export const createWordNumbering = (document: Document | undefined) => {
  const counters = new Map<string, Map<number, number>>();
  const numbering = new Map<string, Map<number, NumberingLevel>>();
  if (document !== undefined) {
    const abstract = new Map<string, Map<number, NumberingLevel>>();
    for (const definition of wordDescendants(document, "abstractNum")) {
      const id = wordAttr(definition, "abstractNumId");
      if (id === undefined) {
        continue;
      }
      const levels = new Map<number, NumberingLevel>();
      for (const level of wordChildren(definition, "lvl")) {
        const depth = integer(wordAttr(level, "ilvl"));
        if (depth !== undefined) {
          levels.set(depth, readLevel(level));
        }
      }
      abstract.set(id, levels);
    }
    for (const instance of wordDescendants(document, "num")) {
      const id = wordAttr(instance, "numId");
      const definition = wordAttr(wordChild(instance, "abstractNumId"));
      if (id === undefined || definition === undefined) {
        continue;
      }
      const levels = new Map(abstract.get(definition));
      for (const override of wordChildren(instance, "lvlOverride")) {
        const depth = integer(wordAttr(override, "ilvl"));
        if (depth === undefined) {
          continue;
        }
        const overrideLevel = wordChild(override, "lvl");
        const level =
          overrideLevel === undefined
            ? levels.get(depth)
            : readLevel(overrideLevel);
        if (level !== undefined) {
          const start = integer(wordAttr(wordChild(override, "startOverride")));
          levels.set(depth, {
            ...level,
            start: start ?? level.start,
            // Word uses the abstract level's restart rule even under an override.
            restart: levels.get(depth)?.restart,
          });
        }
      }
      numbering.set(id, levels);
    }
  }
  return ({
    id,
    depth: statedDepth,
    inheritedDepth,
    styles,
  }: {
    id: string | undefined;
    depth: number | undefined;
    inheritedDepth: number | undefined;
    styles: readonly string[];
  }) => {
    if (id === undefined || id === "0") {
      return undefined;
    }
    const levels = numbering.get(id);
    if (levels === undefined) {
      return undefined;
    }
    const styledDepth = styles
      .flatMap((style) =>
        [...levels]
          .filter(([, level]) => level.style === style)
          .map(([depth]) => depth),
      )
      .at(0);
    const depth = statedDepth ?? styledDepth ?? inheritedDepth ?? 0;
    const level = levels.get(depth);
    if (level === undefined) {
      return undefined;
    }
    let values = counters.get(id);
    if (values === undefined) {
      values = new Map();
      counters.set(id, values);
    }
    const count = (values.get(depth) ?? level.start - 1) + 1;
    for (const previous of values.keys()) {
      const restart = levels.get(previous)?.restart;
      const restartDepth =
        restart === undefined || restart > previous
          ? previous - 1
          : restart - 1;
      if (depth <= restartDepth) {
        values.delete(previous);
      }
    }
    values.set(depth, count);
    if (level.format === "none") {
      return undefined;
    }
    return level.pattern.replace(/%([1-9])/gu, (_, index: string) => {
      const requested =
        (integer(index) ?? panic("Invalid Word numbering reference")) - 1;
      const definition = levels.get(requested);
      const value = values.get(requested) ?? definition?.start ?? 1;
      return formatWordNumber(value, definition?.format) ?? String(value);
    });
  };
};

export const createWordStyleReader = (styles: Document | undefined) => {
  const definitions = new Map<string, Element>();
  const chains = new Map<string, readonly string[]>();
  for (const definition of styles === undefined
    ? []
    : wordDescendants(styles, "style")) {
    const id = wordAttr(definition, "styleId");
    if (id !== undefined) {
      definitions.set(id, definition);
    }
  }
  return (style: string) => {
    let chain = chains.get(style);
    if (chain === undefined) {
      const visited = new Set<string>();
      let next: string | undefined = style;
      while (next !== undefined && !visited.has(next)) {
        visited.add(next);
        next = wordAttr(wordChild(definitions.get(next), "basedOn"));
      }
      chain = [...visited];
      chains.set(style, chain);
    }
    return {
      chain,
      properties: chain.map((id) => wordChild(definitions.get(id), "pPr")),
      runProperties: chain.map((id) => wordChild(definitions.get(id), "rPr")),
    };
  };
};
