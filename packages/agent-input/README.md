# @stll/agent-input

Lenient readers for values agents write: dates, date-format specs, numbers, booleans, locales, countries, enum values.

## What lives here

One reader per value kind that reaches a tool input, a template marker, or a
fill value. Each reads the spellings that carry a single meaning (`4 000`,
`1. 10. 2026`, `ano`, `cs_CZ`, `Česko`) and returns the one ask-for-a-fix shape
when a spelling carries two (`01/02/2026`, a bare `1,234`, a bare `cs`), so no
call site grows its own parser or its own wording. Closed enum near-miss
suggestions count Unicode scalar values, so astral characters such as emoji
count as one edit.

Browser bundles can import the pure readers directly from `@stll/agent-input/country`,
`@stll/agent-input/date-value`, `@stll/agent-input/locale`, and
`@stll/agent-input/string-list` without pulling in the enum reader's native
fuzzy-search dependency.

Every ask carries `reason`, one word from the closed
`AGENT_INPUT_REFUSAL_REASON` set (`unrecognized`, `ambiguous`, `out_of_range`,
`missing`, `malformed_cursor`, ...). The hint is for the model; the reason holds
no part of the input, so a surface can log it beside the field name and every
surface counts the same refusal the same way.

Closed enum values read across case, diacritics and word separators
(`court reasoning`, `court-reasoning` and `courtReasoning` name
`court_reasoning`) while one allowed value is left.

In a schema walk, a placeholder (`"-"`, `"all"`, `"none"`) reads as a value
left out only where the optional property declares that leaving it out filters
nothing: the `filter` kind, or `"x-stella-absence": "no_filter"`
(`AGENT_INPUT_ABSENCE_KEY`). It asks (`ambiguous`) everywhere else, and names
why where it can: the property has a JSON Schema `default`; it declares
`"derived"`, so the server picks the value from the rest of the call; the word
is itself an allowed value; or a sibling carries a cursor
(`normalizeAgentInput`'s `cursorKeyword` names the schema keyword that marks
one), beside which leaving it out continues the cursor's value. A required
property asks with reason `missing`. An empty string in an optional property
is an omission, as `null` is: clients that must send every declared property
send it for one they are not setting.

`normalizeCountry` reads ISO 3166-1 alpha-3 and alpha-2 codes and the country's
name in each language the corpus serves, and returns both canonical spellings so
a caller keeps the one its column holds. It also reads the adjective a model
lifts from "Czech law" for the jurisdictions the corpus serves, a
language-region tag where CLDR has the two agree, and a one-item list. They
agree when the region is the language's home (`cs-CZ`) or the language is the
region's main one (`en-GB`, `de-AT`). Two countries in one input (`CZ,SK`,
`CZ-SK`) ask which one, with both named, and so does a tag whose language and
region disagree (`sk-CZ`) or whose first part is a country's own code
(`EU-ES`), except one in tag casing whose language has that country as its
home (`de-AT`). A tag with an unknown or retired language subtag (`cz-CZ`,
`iw-IL`) is not read. An input with a negation word
(`non-EU`, `not CZ`, `bez CZ`) is never a country and asks for the country
to read. The names come from CLDR through
`Intl.DisplayNames` rather than from a table maintained here; only the official
long forms CLDR omits (`Česká republika` against its `Česko`) are declared.
Recognising a country is not admitting it: whether a corpus holds that
jurisdiction stays the caller's `not_found`.

A third outcome exists only on optional inputs: `ok: "absent"`, the input read
as no value (`readAsAbsent`, `NormalizedOptional<T>`). A model fills every slot
it is shown, so a filter it is not setting still arrives as `"any"`, `"-"`, the
nil uuid, or `9999-12-31`. `isAbsentPlaceholder` holds the closed set of
placeholder words, and the caller or the schema decides which inputs it
covers: free text is never one of them.

`normalizeUuid` reads an id in any spelling that names the same 128 bits
(uppercase, `{...}`, `urn:uuid:`, no dashes) as the lowercase dashed form, and
reads the ids a model invents when it has none (nil, max, one repeated digit,
the RFC and tutorial examples) as no value.

`normalizeVocabularyValue` reads a filter value whose allowed set comes from
data rather than the schema: court names, decision types. It widens step by
step, from the exact value through folded spellings and aliases to word
containment, and stops at the first step that finds exactly one entry, so
`Ústavní soud České republiky` reads as `Ústavní soud` while `Krajský soud`
asks which regional court. Closed schema enums stay with `normalizeEnumValue`.

`normalizeStringList` reads an array sent as its JSON string, and a bare string
as a list. Whether a bare string is split on commas is the caller's `split`:
ids can be, free-text phrases cannot.

`normalizeDateBound` reads one end of a date range: a bare year or month is that
end's first or last day, an open-ended sentinel year (`0001`, `9999`) is no
bound, and a whole range written into one field asks for its two halves.
`normalizeDateValue` takes the same `bound` without the absent outcome.

`normalizeNumberInRange` clamps a bounded count (a page size) into range with a
note instead of asking, and asks about a fraction where the count is whole.
Which fields clamp is the caller's choice.

`normalizeEli` reads a European Legislation Identifier with or without its
origin, in any case, with a trailing slash, or with year and number swapped, as
the canonical work identifier under the publisher origin the caller maps each
jurisdiction to. A path past the work (a version date, a provision) asks for
the work; an input that is not an ELI goes through the caller's citation reader
before it asks.

`normalizeAgentInput` derives a recursive normalization plan from the canonical
JSON Schema. Standard number, boolean, string-enum, and `format: date` keywords
are the annotations for those kinds; `x-stella-agent-input` names locale and
date-format fields that JSON Schema cannot distinguish from ordinary strings or
objects. `agentInputNormalizationMetadata` emits that annotation and its MCP/CLI
guidance together. `invalidValueDisposition: "handler-owned"` is reserved for
handlers that deliberately repair invalid properties while applying valid
siblings; valid spellings still normalize through the shared reader.

`readFlatEntryAsBatch` reads a call that sends one entry's fields at the top
level, where the schema takes them inside its only array of objects, as a batch
of that one entry. It counts arrays of objects through `$ref`, `anyOf` and
`oneOf`, and applies only to a closed schema (`additionalProperties: false`)
when every undeclared key is a field the entry declares and the array is
absent, so nothing sent is dropped or guessed. When a sent key is both an
argument and an entry field it asks rather than split the entry.

## What does not

Transport, strict schema validation, and persistence. First-party agent
transports call the shared API dispatch boundary; upstream MCP servers keep
their own contracts. Ordinary strings are never normalized heuristically.

## License

Apache-2.0

## Machine numeric tokens

`@stll/agent-input/numeric-token` reads protocol counters and numeric strings that
must consume the entire input. `parseIntegerToken` accepts ASCII digits and an
optional leading minus, and requires a safe integer. `parseDecimalToken` uses
`-?[0-9]+(\.[0-9]+)?` and requires a finite value. Neither trims whitespace nor
accepts plus signs, exponents, hexadecimal, grouping or incomplete fractions.
Both return `Result<number, InvalidNumericTokenError>` and accept optional
`sign: "unsigned"`, `min` and `max` bounds. Unsigned mode also rejects `-0`.

Callers choose their invalid-input policy explicitly. Human-authored localized
values continue through `normalizeNumber`; this strict subpath does not replace
its intentional normalization rules.
