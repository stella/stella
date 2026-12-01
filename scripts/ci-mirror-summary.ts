/**
 * Counts the CI mirror lookups of a run, per job, from the `ci-mirror-lookup`
 * lines scripts/ci-service-images.ts writes. A "fallback" pulled the image's
 * pinned source (for a Docker Hub image, against its pull limit) because the
 * mirror did not serve it.
 *
 *   gh run view <run-id> --log | bun scripts/ci-mirror-summary.ts
 */

const DECISIONS = [
  "mirror",
  "fallback",
  "disabled",
  "not-in-inventory",
] as const;
type Decision = (typeof DECISIONS)[number];
type Counts = Record<Decision, number>;

const MARKER = "ci-mirror-lookup ";

const isDecision = (value: unknown): value is Decision =>
  typeof value === "string" && DECISIONS.some((decision) => decision === value);

export const summarizeLookups = (log: string) => {
  const jobs = new Map<string, Counts>();
  const fallbacks = new Map<string, number>();
  for (const line of log.split("\n")) {
    const start = line.indexOf(MARKER);
    if (start === -1) {
      continue;
    }
    let entry: unknown;
    try {
      entry = JSON.parse(line.slice(start + MARKER.length));
    } catch {
      continue;
    }
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("decision" in entry) ||
      !isDecision(entry.decision)
    ) {
      continue;
    }
    const job =
      "job" in entry && typeof entry.job === "string" && entry.job !== ""
        ? entry.job
        : "unknown";
    const counts = jobs.get(job) ?? {
      mirror: 0,
      fallback: 0,
      disabled: 0,
      "not-in-inventory": 0,
    };
    counts[entry.decision] += 1;
    jobs.set(job, counts);
    if (
      entry.decision === "fallback" &&
      "image" in entry &&
      typeof entry.image === "string"
    ) {
      fallbacks.set(entry.image, (fallbacks.get(entry.image) ?? 0) + 1);
    }
  }
  return { jobs, fallbacks };
};

export const formatSummary = ({
  jobs,
  fallbacks,
}: ReturnType<typeof summarizeLookups>) => {
  const rows = [...jobs]
    .toSorted(([left], [right]) => (left < right ? -1 : Number(left > right)))
    .map(
      ([job, counts]) =>
        `| ${job} | ${DECISIONS.map((decision) => counts[decision]).join(" | ")} |`,
    );
  const images = [...fallbacks]
    .toSorted(([, left], [, right]) => right - left)
    .map(([image, count]) => `- ${count} × ${image}`);
  return [
    `| Job | ${DECISIONS.join(" | ")} |`,
    `| --- |${" --- |".repeat(DECISIONS.length)}`,
    ...rows,
    "",
    images.length > 0 ? "Fallbacks by image:" : "No fallbacks.",
    ...images,
    "",
  ].join("\n");
};

if (import.meta.main) {
  process.stdout.write(
    formatSummary(summarizeLookups(await new Response(Bun.stdin).text())),
  );
}
