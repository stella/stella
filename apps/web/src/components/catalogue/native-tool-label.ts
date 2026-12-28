import type { NativeToolSlug } from "@stll/catalogue";

import type { TranslationKey } from "@/i18n/types";

// Narrow to these parameter-less keys so `t(key)` type-checks with a single
// argument: the broad TranslationKey union also contains placeholder keys
// whose translator overload requires a values argument.
type NativeToolNameKey = Extract<
  TranslationKey,
  `catalogue.toolNames.${string}`
>;
type NativeToolDescriptionKey = Extract<
  TranslationKey,
  `catalogue.toolDescriptions.${string}`
>;

/** What a person comes to a tool for; the tools page groups by it. */
export type ToolUse = "lookup" | "document" | "connection";

type NativeToolCopy = {
  /** `null` for a proper name, which reads the same in every language. */
  name: NativeToolNameKey | null;
  description: NativeToolDescriptionKey;
  use: ToolUse;
};

/**
 * What each native tool reads in the reader's language. Manifests sit in a
 * shared, language-agnostic package and stay the English source (the English
 * catalog repeats them, which a test holds equal). The map is total over the
 * manifests, so a new native tool does not compile until it is translated.
 */
export const NATIVE_TOOL_COPY = {
  anonymize: {
    name: "catalogue.toolNames.anonymize",
    description: "catalogue.toolDescriptions.anonymize",
    use: "document",
  },
  ares: {
    name: null,
    description: "catalogue.toolDescriptions.ares",
    use: "lookup",
  },
  boe: {
    name: null,
    description: "catalogue.toolDescriptions.boe",
    use: "lookup",
  },
  brreg: {
    name: null,
    description: "catalogue.toolDescriptions.brreg",
    use: "lookup",
  },
  "companies-house": {
    name: null,
    description: "catalogue.toolDescriptions.companiesHouse",
    use: "lookup",
  },
  "create-docx": {
    name: "catalogue.toolNames.createDocx",
    description: "catalogue.toolDescriptions.createDocx",
    use: "document",
  },
  denue: {
    name: null,
    description: "catalogue.toolDescriptions.denue",
    use: "lookup",
  },
  edgar: {
    name: null,
    description: "catalogue.toolDescriptions.edgar",
    use: "lookup",
  },
  eru: {
    name: "catalogue.toolNames.eru",
    description: "catalogue.toolDescriptions.eru",
    use: "lookup",
  },
  gcis: {
    name: "catalogue.toolNames.gcis",
    description: "catalogue.toolDescriptions.gcis",
    use: "lookup",
  },
  infosoud: {
    name: null,
    description: "catalogue.toolDescriptions.infosoud",
    use: "lookup",
  },
  krs: {
    name: null,
    description: "catalogue.toolDescriptions.krs",
    use: "lookup",
  },
  normattiva: {
    name: null,
    description: "catalogue.toolDescriptions.normattiva",
    use: "lookup",
  },
  orsr: {
    name: null,
    description: "catalogue.toolDescriptions.orsr",
    use: "lookup",
  },
  prh: {
    name: null,
    description: "catalogue.toolDescriptions.prh",
    use: "lookup",
  },
  "recherche-entreprises": {
    name: null,
    description: "catalogue.toolDescriptions.rechercheEntreprises",
    use: "lookup",
  },
  rpo: {
    name: null,
    description: "catalogue.toolDescriptions.rpo",
    use: "lookup",
  },
  vies: {
    name: "catalogue.toolNames.vies",
    description: "catalogue.toolDescriptions.vies",
    use: "lookup",
  },
  "web-search": {
    name: "catalogue.toolNames.webSearch",
    description: "catalogue.toolDescriptions.webSearch",
    use: "lookup",
  },
} as const satisfies Record<NativeToolSlug, NativeToolCopy>;

type CatalogueEntryIdentity = { slug: string; kind: string };

const isNativeToolSlug = (slug: string): slug is NativeToolSlug =>
  Object.hasOwn(NATIVE_TOOL_COPY, slug);

// `undefined` for anything else in the catalogue (MCP servers, skills) and for
// a native tool this build does not ship.
const nativeToolCopy = ({
  kind,
  slug,
}: CatalogueEntryIdentity): NativeToolCopy | undefined =>
  kind === "native-tool" && isNativeToolSlug(slug)
    ? NATIVE_TOOL_COPY[slug]
    : undefined;

/** The key of a native tool's name; `undefined` keeps the manifest's name. */
export const nativeToolLabelKey = (
  entry: CatalogueEntryIdentity,
): NativeToolNameKey | undefined => nativeToolCopy(entry)?.name ?? undefined;

/** The key of a native tool's description; `undefined` keeps the given text. */
export const nativeToolDescriptionKey = (
  entry: CatalogueEntryIdentity,
): NativeToolDescriptionKey | undefined => nativeToolCopy(entry)?.description;

/** What an entry of the tools page is for. A built-in tool this build does
 *  not know yet still answers questions in a chat, like the others. */
export const toolUse = (entry: CatalogueEntryIdentity): ToolUse => {
  switch (entry.kind) {
    case "mcp":
      return "connection";
    case "skill":
      return "document";
    default:
      return nativeToolCopy(entry)?.use ?? "lookup";
  }
};
