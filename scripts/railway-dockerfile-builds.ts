import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * A BuildKit mount of any type, whatever its spelling. Railway parses every
 * Dockerfile it builds and accepts only cache mounts whose id names the
 * building service (`id=s/<service id>-<path>`); a template cannot know that
 * id, and secret, bind, ssh and tmpfs mounts are refused outright. So a
 * Dockerfile the template builds mounts nothing. Read broadly (any `--mount`
 * flag on a line, in any case) so no form BuildKit accepts slips past.
 */
const MOUNT = /(?:^|\s)--mount[=\s]/iu;
const COMMENT = /^\s*#/u;

/** The committed pin a source build without submodules fetches the content at. */
export const TEMPLATE_PACKS_CONTENT_PATH = "packages/template-packs/content";
export const TEMPLATE_PACKS_PIN_PATH = "packages/template-packs/content.ref";
const COMMIT = /^[0-9a-f]{40}$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Each line of a Dockerfile that mounts anything into a build step. */
export const dockerfileMountViolations = (file: string, text: string) =>
  text
    .split("\n")
    .flatMap((line, index) =>
      !COMMENT.test(line) && MOUNT.test(line)
        ? [
            `${file}:${index + 1} mounts into a build step; Railway builds this Dockerfile and refuses every mount a template can declare`,
          ]
        : [],
    );

/** The Dockerfiles the Railway template builds, from its manifest. */
export const railwayTemplateDockerfiles = (manifest: unknown) => {
  const services =
    isRecord(manifest) && isRecord(manifest["services"])
      ? Object.values(manifest["services"])
      : [];
  return [
    ...new Set(
      services.flatMap((service) => {
        const build = isRecord(service) ? service["build"] : undefined;
        const dockerfile = isRecord(build)
          ? build["dockerfilePath"]
          : undefined;
        return typeof dockerfile === "string" ? [dockerfile] : [];
      }),
    ),
  ].toSorted();
};

/**
 * Mounts in every Dockerfile the template builds. A manifest that names no
 * Dockerfile, or a Dockerfile that is missing, is itself a violation.
 */
export const railwayDockerfileMountViolations = (
  root: string,
  manifest: unknown,
) => {
  const dockerfiles = railwayTemplateDockerfiles(manifest);
  if (dockerfiles.length === 0) {
    return ["The Railway template manifest names no Dockerfile builds"];
  }
  return dockerfiles.flatMap((file) => {
    const absolute = path.join(root, file);
    return existsSync(absolute) && statSync(absolute).isFile()
      ? dockerfileMountViolations(file, readFileSync(absolute, "utf-8"))
      : [`${file} is named by the Railway template manifest but is missing`];
  });
};

/**
 * Build arguments a Railway web build must receive: each client variable the
 * web schema requires comes from the argument the build contract names, which
 * the template sets or the Dockerfile defaults to a value.
 */
export const railwayWebBuildVariableViolations = ({
  requiredClientVariables,
  contract,
  templateVariables,
  dockerfile,
}: {
  requiredClientVariables: readonly string[];
  contract: Readonly<Record<string, string>>;
  templateVariables: Readonly<Record<string, string>>;
  dockerfile: string;
}) => {
  // Only the stage that runs the web build sees its own ARG defaults; an
  // empty, quoted-empty or expanded default can still leave the value empty.
  // Docker strips the quotes of a quoted default, and expands `$` only
  // inside double quotes or unquoted.
  const buildStage =
    dockerfile
      .split(/^(?=FROM\s)/mu)
      .find((stage) => stage.includes("bun --filter @stll/web build")) ?? "";
  const defaulted = new Set(
    [
      ...buildStage.matchAll(
        /^ARG ([A-Z0-9_]+)=(?:"[^"$]+"|'[^']+'|[^\s"'$])/gmu,
      ),
    ].flatMap((match) => match[1] ?? []),
  );
  return requiredClientVariables.flatMap((variable) => {
    const argument = contract[variable];
    if (argument === undefined) {
      return [
        `web client variable ${variable} has no build argument in the build contract`,
      ];
    }
    return (templateVariables[argument] ?? "") !== "" || defaulted.has(argument)
      ? []
      : [
          `web template variables must set ${argument}: the web build requires ${variable} from it`,
        ];
  });
};

/**
 * The submodule commit `git ls-files --stage` records for the template-pack
 * content, or undefined when the path is not a submodule.
 */
export const gitlinkCommit = (stageLine: string) => {
  const match = /^160000 ([0-9a-f]{40}) 0\t(.+)$/u.exec(stageLine.trim());
  return match?.[2] === TEMPLATE_PACKS_CONTENT_PATH ? match[1] : undefined;
};

/**
 * Railway clones a repository without its submodules, so the API image
 * fetches the template-pack content at the commit the pin file names. The pin
 * must equal the submodule's gitlink, or a submodule bump would leave Railway
 * builds on the old content.
 */
export const templatePacksPinViolations = ({
  stageLine,
  pin,
}: {
  stageLine: string;
  pin: string | undefined;
}) => {
  const gitlink = gitlinkCommit(stageLine);
  if (gitlink === undefined) {
    return [
      `${TEMPLATE_PACKS_CONTENT_PATH} must be a git submodule; the index records ${JSON.stringify(stageLine.trim())}`,
    ];
  }
  if (pin === undefined) {
    return [
      `${TEMPLATE_PACKS_PIN_PATH} is missing; it must hold the submodule commit ${gitlink}`,
    ];
  }
  const pinned = pin.trim();
  if (!COMMIT.test(pinned) || pin !== `${pinned}\n`) {
    return [
      `${TEMPLATE_PACKS_PIN_PATH} must hold one full lowercase commit SHA and a newline`,
    ];
  }
  return pinned === gitlink
    ? []
    : [
        `${TEMPLATE_PACKS_PIN_PATH} names ${pinned}, but the submodule is at ${gitlink}; write the submodule commit into the pin`,
      ];
};

/** The pin check against this checkout's index. */
export const checkoutTemplatePacksPinViolations = (root: string) => {
  const staged = Bun.spawnSync(
    ["git", "ls-files", "--stage", "--", TEMPLATE_PACKS_CONTENT_PATH],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  if (staged.exitCode !== 0) {
    return [
      `git ls-files failed for ${TEMPLATE_PACKS_CONTENT_PATH}: ${staged.stderr.toString().trim()}`,
    ];
  }
  const pinPath = path.join(root, TEMPLATE_PACKS_PIN_PATH);
  return templatePacksPinViolations({
    stageLine: staged.stdout.toString(),
    pin: existsSync(pinPath) ? readFileSync(pinPath, "utf-8") : undefined,
  });
};
