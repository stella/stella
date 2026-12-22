import { Result } from "better-result";

export const settleTimestamp = async <T, E extends Error>(
  pending: Promise<Result<T, E>>,
): Promise<T> => {
  const settled = await pending;
  if (Result.isError(settled)) {
    throw settled.error;
  }
  return settled.value;
};
