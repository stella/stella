import * as v from "valibot";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "./limits";

/**
 * Explicit embeddings (U+202A, U+202B), overrides (U+202D, U+202E), their
 * terminator (U+202C) and isolates (U+2066..U+2069). Each one reorders the
 * text after it. The implicit marks U+200E and U+200F stay: they only set the
 * direction of the neutral characters beside them, which right-to-left names
 * can rely on.
 *
 * `@stll/ui` renders the same names and must build standalone, so it keeps
 * its own copy of this set; `directional-controls-parity.test.ts` in apps/web
 * holds the two equal for every code point.
 */
const DIRECTIONAL_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/gu;

/** Removes explicit directional formatting from text a person typed. */
const stripDirectionalControls = (text: string): string =>
  text.replaceAll(DIRECTIONAL_CONTROLS, "");

/**
 * `value` as one unit that neither reorders its line nor is reordered, for a
 * line rendered as one string (`BidiText` does it for elements). A neutral
 * mark between two values, such as an arrow, takes the values' direction
 * unless each is isolated and the line states its own (`directedLine`).
 */
export const isolatedText = (value: string): string =>
  `\u2068${stripDirectionalControls(value)}\u2069`;

/** `line` read in `direction`, whatever text surrounds it. */
export const directedLine = (line: string, direction: "ltr" | "rtl"): string =>
  `${direction === "rtl" ? "\u2067" : "\u2066"}${line}\u2069`;

type StripDirectionalControlsAction = v.BaseTransformation<
  string,
  string,
  never
> & {
  readonly type: "strip_directional_controls";
  // Typed as the base transformation, not `typeof` the factory: a
  // self-referential type cannot be written into another module's
  // declarations, and every display name schema carries this action.
  readonly reference: () => v.BaseTransformation<string, string, never>;
};

/**
 * A named transformation rather than `v.transform`: JSON Schema rendering in
 * input mode stops at a generic transform, which would hide the bounds that
 * follow it from every agent-facing schema.
 */
const stripDirectionalControlsAction = (): StripDirectionalControlsAction => ({
  kind: "transformation",
  type: "strip_directional_controls",
  reference: stripDirectionalControlsAction,
  async: false,
  "~run": (dataset) => ({
    ...dataset,
    value: stripDirectionalControls(dataset.value),
  }),
});

/**
 * The one step that drops explicit directional formatting from a typed name.
 * `displayNameSchema` is its only user; the census in
 * `apps/api/src/handlers/display-name-fields.census.test.ts` finds it by
 * identity in every request schema and tool input that names something.
 */
export const DISPLAY_NAME_NORMALIZER = stripDirectionalControlsAction();

/** The normalizer keeps the published string shape: a name is still a string. */
export const DISPLAY_NAME_RUNTIME_ONLY_ACTIONS = [
  DISPLAY_NAME_NORMALIZER,
] as const;

type DisplayNameOptions = {
  /** Upper bound after normalization; defaults to `DEFAULT_VARCHAR_MAX_LENGTH`. */
  maxLength?: number;
  /** An optional part of a name (a middle name) may be empty. */
  allowEmpty?: boolean;
};

/**
 * A name a person gives something: a matter, a contact, a view, a column, a
 * template. The value is stored without explicit directional formatting, so
 * no surface that shows it can be reordered by what was typed; implicit marks
 * and every letter stay. Bounds apply to the stored value.
 */
export const displayNameSchema = ({
  maxLength = DEFAULT_VARCHAR_MAX_LENGTH,
  allowEmpty = false,
}: DisplayNameOptions = {}) =>
  allowEmpty
    ? v.pipe(v.string(), DISPLAY_NAME_NORMALIZER, v.maxLength(maxLength))
    : v.pipe(
        v.string(),
        DISPLAY_NAME_NORMALIZER,
        v.minLength(1),
        v.maxLength(maxLength),
      );
