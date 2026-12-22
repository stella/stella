import { SIGN_IN_ATTEMPT_HEADER } from "@stll/api-contract/email-delivery";

const SIGN_IN_ATTEMPT_BYTES = 32;

/**
 * A fresh random id for one code request. The request carries it, and only
 * a caller holding it can later ask whether that request's code mail
 * bounced.
 */
export const newSignInAttempt = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(SIGN_IN_ATTEMPT_BYTES));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCodePoint(byte);
  }
  return (
    btoa(binary)
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      // Padding only ever ends a base64 string.
      .replaceAll("=", "")
  );
};

/** The request headers that name a code request's attempt. */
export const signInAttemptHeaders = (attempt: string) => ({
  [SIGN_IN_ATTEMPT_HEADER]: attempt,
});

/** The domain part of an address, as a recipient's mail server serves it. */
export const emailDomain = (email: string): string =>
  email.slice(email.lastIndexOf("@") + 1);
