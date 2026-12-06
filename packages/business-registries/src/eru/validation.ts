import { normalizeIco, validateIco } from "../ares/validation.js";
import { ERU_LICENCE_TYPES, type EruLicenceTypeCode } from "./types.js";

export { normalizeIco, validateIco };

const LICENCE_NUMBER_RE = /^\d{9}$/u;
const SEPARATORS_RE = /[\s./-]/gu;

const isLicenceTypeCode = (code: string): code is EruLicenceTypeCode =>
  Object.hasOwn(ERU_LICENCE_TYPES, code);

/** Strip the spaces, dots, slashes and dashes people type into a number. */
export const normalizeLicenceNumber = (input: string): string =>
  input.replaceAll(SEPARATORS_RE, "");

/** True for nine digits. Whether the type prefix is known is checked apart. */
export const isLicenceNumberShape = (input: string): boolean =>
  LICENCE_NUMBER_RE.test(normalizeLicenceNumber(input));

/** The licence type a number starts with, or `null` for an unknown prefix. */
export const licenceTypeCodeOf = (
  licenceNumber: string,
): EruLicenceTypeCode | null => {
  const code = normalizeLicenceNumber(licenceNumber).slice(0, 2);
  return isLicenceTypeCode(code) ? code : null;
};

/** A licence number is nine digits starting with a licence type code. */
export const validateLicenceNumber = (input: string): boolean =>
  isLicenceNumberShape(input) && licenceTypeCodeOf(input) !== null;
