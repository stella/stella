import { VerifyError } from "./verify-error";

export const SHFMT_FLAGS = ["-i", "2", "-ci"] as const;
/** The shell files scripts/ci/check-sources.sh gives to shfmt. */
export const isShellSource = (file: string): boolean =>
  file.endsWith(".sh") || file === "apps/api/docker/collab";

export const SOURCE_TOOLS_FILE = "scripts/ci/source-tools.sh";

/** The shfmt release CI installs. */
export const ciShfmtVersion = (source: string): string => {
  const version =
    /mvdan\/sh\/releases\/download\/v(?<version>[\d.]+)\/shfmt_/u.exec(source)
      ?.groups?.["version"];
  if (version === undefined) {
    throw new VerifyError(`${SOURCE_TOOLS_FILE} names no shfmt release`);
  }
  return version;
};

/** The version of the shfmt on this machine; null without a working one. */
export const readLocalShfmtVersion = (): string | null => {
  const command = Bun.which("shfmt");
  if (command === null) {
    return null;
  }
  const result = Bun.spawnSync([command, "--version"], { stderr: "ignore" });
  const version = result.stdout.toString().trim().replace(/^v/u, "");
  return result.exitCode === 0 && version !== "" ? version : null;
};
