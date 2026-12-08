import type * as v from "valibot";

import {
  ATTORNEY_REFS,
  CONTACT_FIELDS,
  FIRM_FIELDS,
  MATTER_FIELDS,
  USER_FIELDS,
  WORKSPACE_CONTACT_ROLES,
} from "@stll/docx-engine/binding-sources";
import {
  DATE_FORMAT_STYLES,
  INPUT_TYPES,
  LOOKUP_FORMAT_TEMPLATE_MAX_LENGTH,
  LOOKUP_FORMATS_MAX,
  LOOKUP_REGISTRIES,
} from "@stll/docx-engine/types";

import type {
  templateFieldInputSchema,
  TemplateFieldSourceInput,
} from "@/api/mcp/template-field-input";
import { TEMPLATE_MARKER_REFERENCE_URI } from "@/api/mcp/template-marker-reference";

/**
 * Human-readable reference for `configure_template_fields`. Every MCP
 * client pays a tool's advertised `inputSchema` on connect, so the
 * per-property guidance lives here — pulled on demand — while the schema
 * carries the structure plus one short line per property.
 *
 * The properties ARE the marker's filters: this tool rewrites the marker in
 * the document, so a template configured through it and one an author wrote by
 * hand are the same bytes. The filter catalogue lives with the marker grammar.
 *
 * Both inventories below are keyed by their source of truth
 * ({@link templateFieldInputSchema}'s own keys, and the `source` union's own
 * branches), so a new field property or source branch is a compile error here
 * until it is documented. Value lists (input types, registries, contact fields) render
 * from the same constants the schema validates against, never a hand-copied
 * list.
 */

/**
 * Canonical URI of the field-configuration resource. Owned here with the text
 * it addresses, so the resource registry and the tool descriptions that point
 * agents at it cannot drift apart.
 */
export const TEMPLATE_FIELD_REFERENCE_URI =
  "stella://reference/template-fields";

type FieldConfigProperty = keyof v.InferInput<typeof templateFieldInputSchema>;

/** Every `source` branch the wire schema declares, derived from the union
 *  itself so the inventory below cannot miss one. */
type TemplateFieldSourceType = TemplateFieldSourceInput["type"];

const TEMPLATE_FIELD_SOURCE_TYPES = [
  "person",
  "ai",
  "lookup",
  "contact",
  "party",
  "matter",
  "attorney",
  "firm",
  "formula",
  "condition",
] as const satisfies readonly TemplateFieldSourceType[];

// Totality in the other direction: a branch the list above forgets is a
// compile error here, so the reference documents every one.
true satisfies Exclude<
  TemplateFieldSourceType,
  (typeof TEMPLATE_FIELD_SOURCE_TYPES)[number]
> extends never
  ? true
  : never;

const FIELD_PROPERTY_DOCS = {
  path: "Must match a `{{ marker }}` in the DOCX. Identical paths anywhere in the document are one field and one question.",
  label: "Question label shown to the person filling the field.",
  hint: "Short fill guidance shown with the input.",
  input_type: `Input control: ${INPUT_TYPES.join(", ")}. Defaults to text.`,
  options: "Allowed values for a select field.",
  options_from:
    "Dependent select: the path of another field whose entered values supply this field's options. Use instead of `options`.",
  validation:
    "Constraints checked at fill time: `required`, `min_length`/`max_length`, `min`/`max`, `pattern` (a regex matched against the complete value), `min_items`/`max_items` for repeated fields. A maximum is at least 1: 0 admits nothing, so send the property only when you mean to constrain it.",
  required: "Whether the fill form rejects an empty value.",
  source:
    "Who fills the field. ONE object with a `type`; the branches are listed below. Omit it for a field the person fills.",
  date_format: `Locale-aware rendering for a date field: \`locale\` is a BCP-47 tag (\`cs\`, \`de\`, \`pl\`), \`style\` is one of ${DATE_FORMAT_STYLES.join(", ")}. The stored tag is the canonical spelling; \`cs_CZ\` and \`cs-cz\` are read as \`cs-CZ\`.`,
  visible_when:
    "Read-only. The branch condition a described field sits under, or null for a field under none. Accepted so a described field can be sent back as it is; nothing is stored from it. An entry whose condition differs from the document's, null included, is not applied: change the `{% if %}` around the marker in the document instead.",
} as const satisfies Record<FieldConfigProperty, string>;

/** One branch of the `source` union, keyed by its `type`. Total over the
 *  union the wire schema declares, so a new branch is a compile error here
 *  until it is documented. */
type SourceBranchDoc = {
  /** What fills the field under this branch. */
  detail: string;
  /** The branch's own properties beside `type`, already rendered. */
  properties: readonly string[];
};

const SOURCE_BRANCH_DOCS = {
  person: {
    detail:
      "The person filling enters the value. This is the default; omit `source` entirely for it.",
    properties: [],
  },
  ai: {
    detail:
      "AI produces the value at fill time. Give `prompt` for a field AI drafts (the fill form shows no input), or `adapt: true` for a field the person fills with a stub AI rewrites per occurrence. Exactly one of the two.",
    properties: [
      "`prompt`: the drafting instruction",
      "`adapt`: rewrite the entered value per occurrence",
      "`sees_document`: include the rendered document in the prompt, which costs tokens per fill",
    ],
  },
  lookup: {
    detail:
      "A business registry resolves the value. The person filling enters only the registry number; the company is resolved at fill time and rendered through `formats`.",
    properties: [
      `\`registry\`: one of ${LOOKUP_REGISTRIES.join(", ")}`,
      "`formats`: named renderings of the resolved hit; omit for the company name alone",
    ],
  },
  contact: {
    detail: "The matter's client contact, resolved server-side at fill time.",
    properties: [`\`field\`: ${CONTACT_FIELDS.join(", ")}`],
  },
  party: {
    detail: "Another contact on the matter, picked by its role.",
    properties: [
      `\`role\`: ${WORKSPACE_CONTACT_ROLES.join(", ")}`,
      `\`field\`: ${CONTACT_FIELDS.join(", ")}`,
    ],
  },
  matter: {
    detail: "The matter itself.",
    properties: [`\`field\`: ${MATTER_FIELDS.join(", ")}`],
  },
  attorney: {
    detail: "A user on the matter, picked by their standing on it.",
    properties: [
      `\`ref\`: ${ATTORNEY_REFS.join(", ")}`,
      `\`field\`: ${USER_FIELDS.join(", ")}`,
    ],
  },
  firm: {
    detail: "The organization running the workspace.",
    properties: [`\`field\`: ${FIRM_FIELDS.join(", ")}`],
  },
  formula: {
    detail: "Arithmetic derived from other fields.",
    properties: ["`expression`: for example `base_rent * 12`"],
  },
  condition: {
    detail:
      "A rule that decides whether a block shows. The expression is written into every `{% if field_path %}` and `{% elif field_path %}` tag that reads the path, so the tag then asks the rule directly and the field stops being a question. A boolean field WITHOUT a condition source is asked as a yes/no question instead.",
    properties: ["`expression`: for example `amount > 1000`"],
  },
} as const satisfies Record<TemplateFieldSourceType, SourceBranchDoc>;

const renderSourceBranch = (type: TemplateFieldSourceType): string => {
  const { detail, properties } = SOURCE_BRANCH_DOCS[type];
  const propertyPart =
    properties.length === 0 ? "" : ` ${properties.join("; ")}.`;
  return `- \`{ "type": "${type}" }\` — ${detail}${propertyPart}`;
};

/**
 * Build the field-configuration reference text. Property bullets follow the
 * declaration order of {@link FIELD_PROPERTY_DOCS}; source branches follow
 * {@link TEMPLATE_FIELD_SOURCE_TYPES}.
 */
export const buildFieldReference = (): string => {
  const propertyLines = Object.entries(FIELD_PROPERTY_DOCS)
    .map(([property, detail]) => `- \`${property}\`: ${detail}`)
    .join("\n");
  const sourceLines =
    TEMPLATE_FIELD_SOURCE_TYPES.map(renderSourceBranch).join("\n");

  return [
    "stella template field configuration (`configure_template_fields`)",
    "",
    "A field's configuration IS its marker's filter chain, and it lives in " +
      'the DOCX: `{{ deposit | number | label("Kaution") | required }}`. See ' +
      `${TEMPLATE_MARKER_REFERENCE_URI} for the filters. This tool writes that ` +
      "chain for you: it rewrites the marker, at every occurrence, and " +
      "publishes the document.",
    "",
    "Send one entry per field path. Every entry's `path` must be something " +
      "the template can carry — its own value marker, the `{% if %}` tag " +
      "that reads it, or the keyed markers that render its registry hit — " +
      "and unknown properties are rejected. A " +
      "property you send replaces what the marker says; one you leave out " +
      "keeps it, except that naming a `source` replaces the whole answer to " +
      "who fills the field. A path with no marker to carry it, and a value " +
      "the marker grammar cannot spell (a `{` or `}` in a label), are " +
      "reported in `issues[]` on their own; the rest of the call still " +
      "applies.",
    "",
    "Field properties:",
    propertyLines,
    "",
    "Who fills a field is ONE property, `source`, with a `type` that picks " +
      "exactly one branch. There is nothing to combine and nothing to keep " +
      "consistent: a field has one source or none.",
    sourceLines,
    "",
    "Registry lookup formats: each `formats` entry renders the same resolved " +
      "hit through its own `[token]` template. Every entry is addressed by " +
      "`{{path.key}}` in the document; the first entry is additionally the " +
      "default a bare `{{path}}` marker renders. A template may therefore " +
      "carry only keyed markers: the lookup then rides on the markers that " +
      "render its hit, and every one of them declares `path`. A lookup none " +
      "of whose formats matches a marker in the document has nowhere to be " +
      "written and is reported in `issues[]`. At most " +
      `${LOOKUP_FORMATS_MAX} formats per field, each template at most ` +
      `${LOOKUP_FORMAT_TEMPLATE_MAX_LENGTH} characters.`,
    "",
    "A contact, party, matter, attorney or firm source resolves by key, " +
      "never by display label, so renaming a label never breaks a saved " +
      "binding.",
  ].join("\n");
};
