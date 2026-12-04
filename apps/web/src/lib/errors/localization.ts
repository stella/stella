import { ACTION_ADMISSION_CODES } from "@stll/api-contract/action-admission";
import type { ActionAdmissionCode } from "@stll/api-contract/action-admission";

import {
  coreTranslationKeyOf,
  getCoreTranslator,
  getTranslator,
} from "@/i18n/translator";
import type { CoreTranslationKey, TranslationKey } from "@/i18n/types";

export const STATUS_ERROR_KEYS = {
  badRequest: "errors.api.badRequest",
  conflict: "errors.api.conflict",
  forbidden: "errors.api.forbidden",
  notFound: "errors.api.notFound",
  payloadTooLarge: "errors.api.payloadTooLarge",
  rateLimited: "errors.api.rateLimited",
  server: "errors.api.server",
  serviceUnavailable: "errors.api.serviceUnavailable",
  unauthorized: "errors.api.unauthorized",
  unknown: "errors.api.unknown",
  validation: "errors.api.validation",
} as const satisfies Record<string, CoreTranslationKey>;

export type StatusErrorKey =
  (typeof STATUS_ERROR_KEYS)[keyof typeof STATUS_ERROR_KEYS];

export const STATUS_TO_KEY: Readonly<
  Record<number, StatusErrorKey | undefined>
> = {
  400: STATUS_ERROR_KEYS.badRequest,
  401: STATUS_ERROR_KEYS.unauthorized,
  403: STATUS_ERROR_KEYS.forbidden,
  404: STATUS_ERROR_KEYS.notFound,
  409: STATUS_ERROR_KEYS.conflict,
  413: STATUS_ERROR_KEYS.payloadTooLarge,
  422: STATUS_ERROR_KEYS.validation,
  429: STATUS_ERROR_KEYS.rateLimited,
  500: STATUS_ERROR_KEYS.server,
  502: STATUS_ERROR_KEYS.serviceUnavailable,
  503: STATUS_ERROR_KEYS.serviceUnavailable,
};

/**
 * A `core` message resolves before the root has loaded a locale, so a
 * transport or session failure can reach the reader then; any other domain
 * needs the whole catalog.
 */
export const translateError = (key: TranslationKey): string => {
  const coreKey = coreTranslationKeyOf(key);
  return coreKey === null ? getTranslator()(key) : getCoreTranslator()(coreKey);
};

export const ACTION_ADMISSION_ERROR_KEYS = {
  [ACTION_ADMISSION_CODES.periodExhausted]:
    "errors.actionAdmission.periodExhausted",
  [ACTION_ADMISSION_CODES.concurrencyBusy]:
    "errors.actionAdmission.concurrencyBusy",
  [ACTION_ADMISSION_CODES.notEnabled]: "errors.actionAdmission.notEnabled",
  [ACTION_ADMISSION_CODES.storeUnavailable]:
    "errors.actionAdmission.storeUnavailable",
  [ACTION_ADMISSION_CODES.configurationIncomplete]:
    "errors.actionAdmission.configurationIncomplete",
  [ACTION_ADMISSION_CODES.organizationStateUnreadable]:
    "errors.actionAdmission.organizationStateUnreadable",
  [ACTION_ADMISSION_CODES.leaseLost]: "errors.actionAdmission.leaseLost",
  [ACTION_ADMISSION_CODES.featureDisabled]:
    "errors.actionAdmission.featureDisabled",
} as const satisfies Record<ActionAdmissionCode, CoreTranslationKey>;
