// Which core journeys a change can have broken by its own files: a changed
// spec or helper, a changed register entry, or an English text that a journey
// still names. A change in product code alone selects none; the nightly run
// covers it.

import { fixedTexts } from "../packages/scripts/src/i18n-fixed-texts";
import {
  type Node,
  parseSource,
  staticPropertyName,
  templateElementText,
  walk,
} from "../packages/scripts/src/syntax-tree";

/** What one machine runs in about ten minutes, its start-up included. */
export const JOURNEY_CAP = 18;
/** A text that more journeys name than this says nothing about any of them. */
const COMMON_TEXT_SPECS = 6;
/** A shorter text, or a single word, counts only as the whole text. */
const PART_MIN_LENGTH = 8;

const AREA_FILE = /^apps\/web\/e2e\/core\/areas\/(?!area\.ts$)[\w-]+\.ts$/u;
/** Every journey imports the register, so importing it says nothing. */
const REGISTER_FILE =
  /^apps\/web\/e2e\/core\/(?:areas\/[\w-]+|workflows)\.ts$/u;
/**
 * A journey also imports product packages. Their changes reach it through the
 * running app like any other product code, so the nightly run covers them.
 */
const isTestFile = (file: string) =>
  /^apps\/web\/e2e\/.*\.tsx?$/u.test(file) && !REGISTER_FILE.test(file);

export type Reason = {
  rule: "changed file" | "register entry" | "English text";
  because: string;
};

export type Journey = {
  spec: string;
  source: string;
  /** Every file the spec imports, itself included. */
  files: ReadonlySet<string>;
};

type ChangedText = { key: string; text: string };

/** Each regex literal's pattern without its anchors. */
const regexBodies = (file: string, source: string): string[] => {
  const bodies: string[] = [];
  walk(parseSource(file, source).program, (node) => {
    if (node.type === "Literal" && "regex" in node) {
      bodies.push(node.regex.pattern.replace(/^\^/u, "").replace(/\$$/u, ""));
    }
  });
  return bodies;
};

const ESCAPED_MARK = /\\([.?+()*/])/gu;
const REGEX_OPERATOR = /[()[\]{}|*+?^$.\\]/u;

/** The texts a browser test names: strings, and regexes without operators. */
export const namedTexts = (file: string, source: string): string[] => {
  const texts = new Set(
    regexBodies(file, source)
      .filter((body) => !REGEX_OPERATOR.test(body.replaceAll(ESCAPED_MARK, "")))
      .map((body) => body.replaceAll(ESCAPED_MARK, "$1")),
  );
  walk(parseSource(file, source).program, (node) => {
    if (node.type === "ImportDeclaration") {
      return "skip-children";
    }
    if (node.type === "TemplateElement") {
      texts.add(templateElementText(node).trim());
    } else if (node.type === "Literal" && typeof node.value === "string") {
      texts.add(node.value);
    }
    return undefined;
  });
  texts.delete("");
  return [...texts];
};

const canBePart = (text: string) =>
  text.length >= PART_MIN_LENGTH && /\p{L}\s+\p{L}/u.test(text);

const names = (named: string, text: string) =>
  named === text ||
  (canBePart(text) && named.includes(text)) ||
  (canBePart(named) && text.includes(named));

/** The old texts of keys that are gone or say something else now. */
export const changedTexts = (
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): ChangedText[] =>
  [...before].flatMap(([key, message]) => {
    if (after.get(key) === message) {
      return [];
    }
    const left = new Set(fixedTexts(after.get(key) ?? ""));
    return fixedTexts(message)
      .filter((text) => !left.has(text))
      .map((text) => ({ key, text }));
  });

const memberName = (node: Node): string | undefined =>
  node.type === "MemberExpression" &&
  !node.computed &&
  node.object.type === "Identifier" &&
  node.object.name === "tags" &&
  node.property.type === "Identifier"
    ? node.property.name
    : undefined;

/** Each journey's entries in an area file, as written there. */
const registerEntries = (file: string, source: string) => {
  const entries = new Map<string, string>();
  const add = (name: string, node: Node) => {
    const text = source.slice(node.start, node.end);
    entries.set(name, `${entries.get(name) ?? ""}\n${text}`);
  };
  walk(parseSource(file, source).program, (node, ancestors) => {
    if (node.type !== "Property" || node.kind !== "init") {
      return;
    }
    const journey = node.computed ? memberName(node.key) : undefined;
    if (journey !== undefined) {
      add(journey, node);
      return;
    }
    const list = ancestors.findLast(
      (ancestor) => ancestor.type === "VariableDeclarator",
    );
    const name = staticPropertyName(node);
    if (
      name !== undefined &&
      list?.type === "VariableDeclarator" &&
      list.id.type === "Identifier" &&
      list.id.name === "tags"
    ) {
      add(name, node);
    }
  });
  return entries;
};

/** Whether a spec runs the journey: by its name, or by a row of its table. */
export const runsJourney = (source: string, name: string) =>
  new RegExp(`\\bCORE_WORKFLOW\\.${name}\\b`, "u").test(source) ||
  (source.includes("CORE_WORKFLOW[") && source.includes(`"${name}"`));

type FileVersions = { file: string; before: string; after: string };

/** The names of the journeys whose register entry differs. */
export const changedRegisterEntries = ({
  file,
  before,
  after,
}: FileVersions): string[] => {
  const old = registerEntries(file, before);
  return [...registerEntries(file, after)]
    .filter(([name, text]) => old.get(name) !== text)
    .map(([name]) => name);
};

type SelectOptions = {
  journeys: readonly Journey[];
  changedFiles: readonly string[];
  /** Each changed area file of the register, before and after. */
  registers: readonly FileVersions[];
  texts: readonly ChangedText[];
  read: (file: string) => string;
};

export type JourneySelection = {
  picked: ReadonlyMap<string, readonly Reason[]>;
  /** Changed texts that too many journeys name to select any of them. */
  common: readonly { key: string; text: string; specs: number }[];
};

export const isAreaFile = (file: string) => AREA_FILE.test(file);

export const selectJourneys = ({
  journeys,
  changedFiles,
  registers,
  texts,
  read,
}: SelectOptions): JourneySelection => {
  const picked = new Map<string, Reason[]>();
  const pick = (spec: string, reason: Reason) => {
    const reasons = picked.get(spec) ?? [];
    reasons.push(reason);
    picked.set(spec, reasons);
  };

  const changed = changedFiles.filter(isTestFile);
  for (const { spec, files } of journeys) {
    for (const file of changed) {
      if (files.has(file)) {
        pick(spec, { rule: "changed file", because: file });
      }
    }
  }

  for (const versions of registers) {
    for (const name of changedRegisterEntries(versions)) {
      for (const { spec, source } of journeys) {
        if (runsJourney(source, name)) {
          pick(spec, { rule: "register entry", because: name });
        }
      }
    }
  }

  const common: { key: string; text: string; specs: number }[] = [];
  if (texts.length > 0) {
    const testFiles = new Map<string, string[]>();
    for (const { spec, files } of journeys) {
      for (const file of files) {
        if (isTestFile(file)) {
          testFiles.set(file, [...(testFiles.get(file) ?? []), spec]);
        }
      }
    }
    const named = [...testFiles].map(([file, specs]) => ({
      specs,
      texts: namedTexts(file, read(file)),
    }));
    for (const { key, text } of texts) {
      const specs = new Set(
        named
          .filter((file) => file.texts.some((entry) => names(entry, text)))
          .flatMap((file) => file.specs),
      );
      if (specs.size > COMMON_TEXT_SPECS) {
        common.push({ key, text, specs: specs.size });
        continue;
      }
      for (const spec of specs) {
        pick(spec, { rule: "English text", because: `${key}: "${text}"` });
      }
    }
  }
  return { picked, common };
};
