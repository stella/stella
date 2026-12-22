/**
 * Decides whether `release-npm-catch-up.yml` dispatches the manual CLI
 * publication for a final release tag.
 *
 * The release's own publication (`publish-npm.yml`, started by the final
 * Release Artifacts run) publishes nothing while the release pull request is
 * open. The catch-up covers only that wait: it acts once that publication has
 * finished waiting, the pull request has merged, and npm still lacks the tag's
 * CLI version. While the release run or its publication is still going, the
 * publication itself is the one path; it passes its source check once the pull
 * request is on main, and its completion runs this decision again.
 *
 * @typedef {{ status: string | null, conclusion: string | null, created_at: string, updated_at: string, event: string, id: number, display_title?: string }} WorkflowRun
 * @typedef {{ name: string, conclusion: string | null }} WorkflowJob
 * @typedef {{
 *   releasePullMerged: boolean,
 *   releaseRun: WorkflowRun | null,
 *   publications: readonly (WorkflowRun & { awaitedReleasePull: boolean, publishedCli: boolean })[],
 *   npmStatus: number,
 * }} CatchUpState
 * @typedef {{ dispatch: boolean, reason: string }} CatchUpDecision
 */

/** The `publish-npm.yml` job that runs only when the release is not on main yet. */
export const PENDING_JOB = "Wait for the release pull request";

/**
 * The `publish-npm.yml` job that publishes the CLI. It calls a reusable
 * workflow, so the API lists its jobs as `<name> / <inner job>`. A dry run or
 * a run for other packages skips it.
 */
export const CLI_PUBLISH_JOB = "Publish @stll/cli";

/** @param {string} name */
const isCliPublishJob = (name) =>
  name === CLI_PUBLISH_JOB || name.startsWith(`${CLI_PUBLISH_JOB} / `);

/** Events whose `publish-npm.yml` runs publish a final release's CLI. */
const RELEASE_PUBLICATION_EVENTS = new Set([
  "workflow_run",
  "workflow_dispatch",
]);

class ReleaseCatchUpError extends Error {
  /** @override */
  name = "ReleaseCatchUpError";
}

const STABLE_TAG = /^v\d+\.\d+\.\d+$/u;

/** `run-name` of release.yml, before the tag. */
const RELEASE_RUN_TITLE = "Release Artifacts ";

/**
 * @param {CatchUpState} state
 * @returns {CatchUpDecision}
 */
export const decideCatchUp = ({
  releasePullMerged,
  releaseRun,
  publications,
  npmStatus,
}) => {
  if (!releasePullMerged) {
    return {
      dispatch: false,
      reason: "The release pull request has not merged.",
    };
  }
  if (releaseRun === null) {
    return {
      dispatch: false,
      reason:
        "The final release run has not started; its publication follows it.",
    };
  }
  if (releaseRun.status !== "completed") {
    return {
      dispatch: false,
      reason:
        "The final release run is still going; its publication follows it.",
    };
  }
  if (publications.some(({ status }) => status !== "completed")) {
    return {
      dispatch: false,
      reason:
        "A publication for this release is still going; its completion decides again.",
    };
  }
  // Publications arrive oldest first; the first started by the release run
  // is the release's own.
  const own = publications.find(({ event }) => event === "workflow_run");
  if (own === undefined) {
    return {
      dispatch: false,
      reason:
        "The release's own publication has not started; its completion decides again.",
    };
  }
  if (!own.awaitedReleasePull) {
    return {
      dispatch: false,
      reason:
        "The release's own publication passed its source check, so it was the publication path.",
    };
  }
  // A successful manual run is evidence only when its CLI publication job
  // succeeded: a dry run or a run for other packages publishes no CLI.
  if (
    publications.some(
      ({ event, publishedCli }) =>
        event === "workflow_dispatch" && publishedCli,
    )
  ) {
    return {
      dispatch: false,
      reason: "A manual CLI publication for this release already succeeded.",
    };
  }
  if (npmStatus === 200) {
    return { dispatch: false, reason: "npm already serves this CLI version." };
  }
  if (npmStatus !== 404) {
    throw new ReleaseCatchUpError(
      `npm did not answer for the CLI version (status ${String(npmStatus)}).`,
    );
  }
  return {
    dispatch: true,
    reason:
      "The release's own publication waited for its pull request, which has merged, and npm lacks the version.",
  };
};

/**
 * The stable tag a Release Artifacts run releases: its branch for a tag push,
 * its run title for a dispatch on main.
 *
 * @param {WorkflowRun & { head_branch: string | null, display_title?: string }} run
 * @returns {string | null}
 */
const tagOfReleaseRun = ({ event, head_branch, display_title }) => {
  const tag =
    event === "push"
      ? head_branch
      : display_title?.replace(RELEASE_RUN_TITLE, "");
  return typeof tag === "string" && STABLE_TAG.test(tag) ? tag : null;
};

/**
 * The final release tag whose publication just completed: the newest stable
 * tag whose Release Artifacts run completed before that publication started.
 *
 * @param {readonly (WorkflowRun & { head_branch: string | null, display_title?: string })[]} releaseRuns
 * @param {string} publicationCreatedAt
 * @returns {string | null}
 */
export const tagForPublication = (releaseRuns, publicationCreatedAt) => {
  const started = Date.parse(publicationCreatedAt);
  const candidates = releaseRuns
    .filter(
      (run) =>
        tagOfReleaseRun(run) !== null &&
        run.status === "completed" &&
        run.conclusion !== "skipped" &&
        Date.parse(run.updated_at) <= started,
    )
    .toSorted((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  const newest = candidates.at(0);
  return newest === undefined ? null : tagOfReleaseRun(newest);
};

/**
 * The final release tag of a completed publication, read from the release
 * runs the API lists.
 *
 * @param {{ github: any, context: { repo: { owner: string, repo: string } }, createdAt: string }} options
 * @returns {Promise<string | null>}
 */
export const resolvePublicationTag = async ({ github, context, createdAt }) => {
  const runs = [];
  for (const event of ["push", "workflow_dispatch"]) {
    const { data } = await github.rest.actions.listWorkflowRuns({
      ...context.repo,
      workflow_id: "release.yml",
      event,
      status: "completed",
      per_page: 30,
    });
    for (const item of data.workflow_runs) {
      runs.push(item);
    }
  }
  return tagForPublication(runs, createdAt);
};

/**
 * Reads the state `decideCatchUp` needs from the GitHub API and npm.
 *
 * @param {{
 *   github: any,
 *   context: { repo: { owner: string, repo: string } },
 *   tag: string,
 *   fetchStatus: (url: string) => Promise<number>,
 * }} options
 * @returns {Promise<CatchUpState & { version: string }>}
 */
export const collectCatchUpState = async ({
  github,
  context,
  tag,
  fetchStatus,
}) => {
  const repo = context.repo;
  const { data: pulls } = await github.rest.pulls.list({
    ...repo,
    state: "closed",
    base: "main",
    head: `${repo.owner}:release/${tag}`,
    per_page: 10,
  });
  const releasePullMerged = pulls.some(
    (/** @type {{ merged_at: string | null }} */ pull) =>
      typeof pull.merged_at === "string",
  );

  // A final release runs from its tag push, or from a dispatch on main that
  // names the tag in its run title. A skipped run starts no publication.
  const { data: pushedData } = await github.rest.actions.listWorkflowRuns({
    ...repo,
    workflow_id: "release.yml",
    branch: tag,
    event: "push",
    per_page: 10,
  });
  const { data: dispatchedData } = await github.rest.actions.listWorkflowRuns({
    ...repo,
    workflow_id: "release.yml",
    event: "workflow_dispatch",
    per_page: 30,
  });
  /** @type {WorkflowRun[]} */
  const releaseRuns = [
    ...pushedData.workflow_runs,
    ...dispatchedData.workflow_runs.filter(
      (/** @type {WorkflowRun} */ run) =>
        run.display_title === `${RELEASE_RUN_TITLE}${tag}`,
    ),
  ].filter(({ conclusion }) => conclusion !== "skipped");
  const releaseRun =
    releaseRuns.toSorted(
      (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
    )[0] ?? null;

  /** @type {(WorkflowRun & { awaitedReleasePull: boolean, publishedCli: boolean })[]} */
  const publications = [];
  if (releaseRun !== null && releaseRun.status === "completed") {
    const finished = Date.parse(releaseRun.updated_at);
    const { data: publishData } = await github.rest.actions.listWorkflowRuns({
      ...repo,
      workflow_id: "publish-npm.yml",
      created: `>=${new Date(finished - 60_000).toISOString()}`,
      per_page: 50,
    });
    for (const run of /** @type {WorkflowRun[]} */ (
      publishData.workflow_runs
    )) {
      if (!RELEASE_PUBLICATION_EVENTS.has(run.event)) {
        continue;
      }
      let awaitedReleasePull = false;
      let publishedCli = false;
      const evidence =
        run.status === "completed" &&
        (run.event === "workflow_run" || run.conclusion === "success");
      if (evidence) {
        const { data: jobs } = await github.rest.actions.listJobsForWorkflowRun(
          {
            ...repo,
            run_id: run.id,
            per_page: 100,
          },
        );
        /** @type {WorkflowJob[]} */
        const listed = jobs.jobs;
        awaitedReleasePull =
          run.event === "workflow_run" &&
          listed.some(
            (job) => job.name === PENDING_JOB && job.conclusion === "success",
          );
        publishedCli = listed.some(
          (job) => isCliPublishJob(job.name) && job.conclusion === "success",
        );
      }
      publications.push({ ...run, awaitedReleasePull, publishedCli });
    }
    // The earliest publication after the release run is the release's own.
    publications.sort(
      (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at),
    );
  }

  const { data: manifest } = await github.rest.repos.getContent({
    ...repo,
    path: "packages/cli/package.json",
    ref: `refs/tags/${tag}`,
  });
  const { version } = JSON.parse(
    Buffer.from(manifest.content, manifest.encoding).toString("utf8"),
  );
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version)) {
    throw new ReleaseCatchUpError(`${tag} carries no stable CLI version.`);
  }
  const npmStatus = await fetchStatus(
    `https://registry.npmjs.org/@stll%2fcli/${version}`,
  );
  return { releasePullMerged, releaseRun, publications, npmStatus, version };
};
