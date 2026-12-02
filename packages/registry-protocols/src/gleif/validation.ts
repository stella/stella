import { validate } from "@stll/stdnum/lei";

/** Route identifier-shaped input to exact lookup, even when its checksum fails. */
export const isGleifLei = (value: string): boolean =>
  /^[0-9A-Za-z]{18}[0-9]{2}$/u.test(value.trim());

export const validateGleifLei = (value: string): boolean =>
  isGleifLei(value) && validate(value.trim().toUpperCase()).valid;
