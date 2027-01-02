// This module runs before the maintenance lane and its dependencies load.
// Even conflicting or malformed flags must give the same offline refusal.
if (
  process.argv[2] === "sweep-legacy" &&
  process.argv
    .slice(3)
    .some(
      (argument) => argument === "--apply" || argument.startsWith("--apply="),
    )
) {
  console.error(
    "sweep-legacy --apply is disabled; run sweep-legacy without --apply to list older-layout objects.",
  );
  process.exit(2);
}
