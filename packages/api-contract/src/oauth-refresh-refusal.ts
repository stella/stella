import * as v from "valibot";

/**
 * Beside `invalid_grant`, in the token endpoint's answer to a refresh: the
 * sign-in ran out by itself, because its refresh token is past its time or
 * the answer that renewed it never arrived. Nobody ended it. A refusal for
 * any other reason carries nothing, so a client that reads no code treats
 * the sign-in as ended.
 */
export const SIGN_IN_LAPSED = "sign_in_lapsed";

const lapsedAnswerSchema = v.object({
  error: v.literal("invalid_grant"),
  stella_refusal: v.literal(SIGN_IN_LAPSED),
});

/** Whether a token endpoint's refusal says that the sign-in ran out by itself. */
export const isSignInLapsed = (answer: unknown): boolean =>
  v.is(lapsedAnswerSchema, answer);
