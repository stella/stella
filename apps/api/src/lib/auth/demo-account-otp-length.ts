import { AUTH_EMAIL_CODE_LENGTH } from "@stll/auth-model";

/**
 * Lengths a configured demo sign-in code may have while deployments move to
 * the current emailed code length: `current` is the shared code length,
 * `previous` the length deployed configuration may still carry. Both are
 * accepted at boot; a code at `previous` cannot be typed into the sign-in
 * form and is reported at boot until it is replaced.
 */
export const DEMO_ACCOUNT_OTP_LENGTH_TRANSITION = {
  current: AUTH_EMAIL_CODE_LENGTH,
  previous: 6,
} as const;

type DemoAccountOtpLength =
  (typeof DEMO_ACCOUNT_OTP_LENGTH_TRANSITION)[keyof typeof DEMO_ACCOUNT_OTP_LENGTH_TRANSITION];

const ACCEPTED_LENGTHS: ReadonlySet<number> = new Set<DemoAccountOtpLength>([
  DEMO_ACCOUNT_OTP_LENGTH_TRANSITION.current,
  DEMO_ACCOUNT_OTP_LENGTH_TRANSITION.previous,
]);

/** Whether a configured demo code has a length the transition accepts. */
export const isAcceptedDemoAccountOtpLength = (code: string): boolean =>
  ACCEPTED_LENGTHS.has(code.length);

/** Whether a configured demo code has the current emailed code length. */
export const hasCurrentDemoAccountOtpLength = (code: string): boolean =>
  code.length === DEMO_ACCOUNT_OTP_LENGTH_TRANSITION.current;
