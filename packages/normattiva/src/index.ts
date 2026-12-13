export {
  getActByUrn,
  listActTypes,
  NORMATTIVA_SEARCH_PAGE_LIMITS,
  searchLegislation,
} from "./client.js";
export type { NormattivaSearchOptions } from "./client.js";
export {
  buildCodeArticleUrn,
  getItalianCode,
  ITALIAN_CODE_IDS,
  suggestCodeTargetsForUrn,
} from "./codes.js";
export type { ItalianCodeId } from "./codes.js";
export {
  NormattivaNotFoundError,
  NormattivaResponseError,
  NormattivaUnavailableError,
  NormattivaValidationError,
} from "./errors.js";
export type { NormattivaError } from "./errors.js";
export { ORDER_TYPES } from "./query.js";
export { NORMATTIVA_API_ORIGIN } from "./transport.js";
export type {
  NormattivaHttpResponse,
  NormattivaRequest,
  NormattivaTransport,
} from "./transport.js";
export type {
  NormattivaActArticle,
  NormattivaActDetail,
  NormattivaActType,
  NormattivaSearchHit,
  NormattivaSearchPage,
} from "./types.js";
export { buildActUrn } from "./urn.js";
export type { BuildActUrnResult, UrnField } from "./urn.js";
