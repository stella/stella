import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * A BuildKit cache mount, whatever the order of its options. Railway rejects
 * a cache mount unless its id names the building service
 * (`id=s/<service id>-<path>`), and a template cannot know that id, so a
 * Dockerfile the template builds carries none. Read broadly (any later
 * `type=cache` on a mounting line, quoted or not, in any case) so no spelling
 * BuildKit accepts slips past.
 */
const CACHE_MOUNT = /--mount[=\s].*\btype=["']?cache(?![\w-])/iu;
const COMMENT = /^\s*#/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Each line of a Dockerfile that mounts a BuildKit cache. */
export const dockerfileCacheMountViolations = (file: string, text: string) =>
  text
    .split("\n")
    .flatMap((line, index) =>
      !COMMENT.test(line) && CACHE_MOUNT.test(line)
        ? [
            `${file}:${index + 1} mounts a BuildKit cache; Railway builds this Dockerfile and rejects cache mounts without a service-specific id`,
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
 * Cache mounts in every Dockerfile the template builds. A manifest that names
 * no Dockerfile, or a Dockerfile that is missing, is itself a violation.
 */
export const railwayDockerfileCacheMountViolations = (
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
      ? dockerfileCacheMountViolations(file, readFileSync(absolute, "utf-8"))
      : [`${file} is named by the Railway template manifest but is missing`];
  });
};
