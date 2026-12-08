// Lines the API test runner prints around a batch's replayed output, read
// back by the CI failure digest. Kept free of imports: the digest runs from
// sparse checkouts without an install.

/** The first line of a batch's replayed output when its head was cut. */
export const TRUNCATED_BATCH_OUTPUT =
  "[API batch output truncated; see rolling raw logs]";
