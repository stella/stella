// One lenient reader per value kind a model writes on the wire, and the one
// ask-for-a-fix shape they all answer with.
export { ABSENT_PLACEHOLDERS, isAbsentPlaceholder } from "./absent";
export { normalizeBoolean } from "./boolean";
export {
  COUNTRY_INPUT_MAX_BYTES,
  COUNTRY_INPUT_MAX_CHARS,
  countryCodeIn,
  countryNameSpellings,
  normalizeCountry,
} from "./country";
export type {
  CountryAlpha2,
  CountryAlpha3,
  CountryOptions,
  CountrySpelling,
  CountryValue,
} from "./country";
export {
  DATE_FORMAT_SPEC_HINT,
  normalizeDateFormatSpec,
} from "./date-format-spec";
export { readFlatEntryAsBatch } from "./flat-entry";
export type { FlatEntryReading } from "./flat-entry";
export {
  DATE_VALUE_HINT,
  normalizeDateBound,
  normalizeDateValue,
} from "./date-value";
export type {
  DateBound,
  DateBoundOptions,
  DateValueOptions,
} from "./date-value";
export { itemsAt, propertyAt } from "./declared-property";
export type { PropertyReading, SchemaPlace } from "./declared-property";
export { normalizeEli } from "./eli";
export type { EliOptions } from "./eli";
export { normalizeEnumValue } from "./enum-value";
export { isPlausibleLocale, normalizeLocale } from "./locale";
export type {
  AgentInputRefusalReason,
  Normalized,
  NormalizedAbsent,
  NormalizedAsk,
  NormalizedOptional,
} from "./normalized";
export {
  AGENT_INPUT_REFUSAL_REASON,
  askForFix,
  askSentence,
  isAgentInputRefusalReason,
  readAsAbsent,
} from "./normalized";
export { normalizeNumber, normalizeNumberInRange } from "./number";
export type { NumberInRangeOptions, NumberOptions } from "./number";
export { normalizeStringList } from "./string-list";
export type { StringListOptions } from "./string-list";
export { isSentinelUuid, normalizeUuid, SENTINEL_UUIDS } from "./uuid";
export type { UuidOptions } from "./uuid";
export { normalizeVocabularyValue } from "./vocabulary";
export type { VocabularyEntry, VocabularyOptions } from "./vocabulary";
export {
  AGENT_INPUT_ABSENCE,
  AGENT_INPUT_ABSENCE_KEY,
  AGENT_INPUT_NORMALIZATION_KEY,
  AGENT_INPUT_NORMALIZATION_KIND,
  agentInputNormalization,
  agentInputNormalizationGuidance,
  agentInputNormalizationMetadata,
  normalizeAgentInput,
} from "./schema";
export type {
  AgentInputAbsence,
  AgentInputPlaceholderPolicy,
  AgentInputReaders,
  AgentInputCountryAnnotation,
  AgentInputNormalizationAnnotation,
  AgentInputNormalizationIssue,
  AgentInputNormalizationKind,
  AgentInputNormalizationResult,
} from "./schema";

export {
  withNullOptionalsOmitted,
  withModelPlaceholdersOmitted,
  withOptionalsNullable,
} from "./null-optionals";
export {
  capHintParts,
  formatRefusalMessage,
  wordSchemaRefusal,
} from "./refusal";
export type {
  RefusalInputIssue,
  RefusalInputIssues,
  WordedRefusal,
  WordedRefusalIssue,
  WordedRefusalIssues,
} from "./refusal";
export { EMAIL_ADDRESS_PATTERN } from "./email-address";
export { DATA_BOX_ID_PATTERN } from "./data-box-id";
