import * as v from "valibot";

// Older calls only have the provider's JSON. Never replace the server's
// normalized input with a second, possibly different, copy.
export const storedToolInput = (call: {
  input?: unknown;
  arguments?: string | undefined;
}): unknown => {
  if (call.input !== undefined) {
    return call.input;
  }
  const parsed = v.safeParse(v.pipe(v.string(), v.parseJson()), call.arguments);
  return parsed.success ? parsed.output : undefined;
};
