import { APIError } from "@/lib/errors/api";

// The API decides whether a token is one stella signed; the page only refuses
// what cannot be a token at all before asking.
const TOKEN_SHAPE = /^[A-Za-z0-9_.-]{1,512}$/u;

/** The link's token from the URL fragment, or null when it cannot be one. */
export const unsubscribeTokenFromHash = (hash: string): string | null => {
  const token = hash.startsWith("#") ? hash.slice(1) : hash;
  return TOKEN_SHAPE.test(token) ? token : null;
};

/**
 * What a failed request means for the page: the API refuses a link it did
 * not sign with 404, which no retry changes; anything else may pass.
 */
export const unsubscribeFailure = (error: unknown): "invalid" | "retry" =>
  error instanceof APIError && error.status === 404 ? "invalid" : "retry";
