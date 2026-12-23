/**
 * End this process with `refusal`, whatever its script makes of the failed
 * read: the exit code is set as the process leaves, so neither a caller that
 * swallowed the error nor a `process.exit(0)` can report the run as complete.
 * A code the script already failed with stays.
 */
export const failRunAtExit = (refusal: Error): void => {
  process.once("exit", (code) => {
    process.stderr.write(`${refusal.message}\n`);
    process.exitCode = code === 0 ? 1 : code;
  });
};
