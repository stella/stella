import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

import { trackedPaths } from "../packages/scripts/src/git-tracked-paths";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const dependencyFields = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readStringArray = (value: unknown, field: string) => {
  if (!Array.isArray(value)) {
    throw new TypeError(`${field} must be an array of strings`);
  }
  const strings = value.flatMap((item) =>
    typeof item === "string" ? [item] : [],
  );
  if (strings.length !== value.length) {
    throw new TypeError(`${field} must be an array of strings`);
  }
  return strings;
};

const CARGO_DEPENDENCY_TABLES = [
  "dependencies",
  "dev-dependencies",
  "build-dependencies",
];

// The `path` of every dependency and `[patch]` entry in a Cargo manifest, not
// of the targets (`[lib]`, `[[bin]]`, `[[example]]`) that also carry one.
const cargoPathDependencies = (manifest: unknown): string[] => {
  if (!isRecord(manifest)) {
    throw new TypeError("Cargo manifest must be a table");
  }
  const tablesOf = (value: unknown) =>
    isRecord(value) ? Object.values(value).filter(isRecord) : [];
  const scopes = [manifest, ...tablesOf(manifest["target"])];
  return [
    ...scopes.flatMap((scope) =>
      CARGO_DEPENDENCY_TABLES.flatMap((table) => tablesOf(scope[table])),
    ),
    ...tablesOf(manifest["patch"]).flatMap(tablesOf),
  ].flatMap(({ path: location }) =>
    typeof location === "string" ? [location] : [],
  );
};

const parseBunIgnores = (source: string) => {
  const dependabot: unknown = Bun.YAML.parse(source);
  if (!isRecord(dependabot) || !Array.isArray(dependabot["updates"])) {
    throw new TypeError("Dependabot config must contain an updates array");
  }
  const bunUpdate = dependabot["updates"].find(
    (update) => isRecord(update) && update["package-ecosystem"] === "bun",
  );
  if (!isRecord(bunUpdate) || !Array.isArray(bunUpdate["ignore"])) {
    throw new TypeError("Dependabot Bun config must contain ignore rules");
  }
  return bunUpdate["ignore"];
};

type IgnorePolicy =
  | {
      readonly blocker: string;
      readonly type: "upstream_blocker";
    }
  | {
      readonly reason: string;
      readonly type: "documented_policy";
    }
  | {
      readonly type: "expo_sdk";
    };

const ignorePolicies = {
  "@expo/*": {
    reason:
      "Expo packages ship as one SDK-coordinated major and are upgraded together.",
    type: "documented_policy",
  },
  "@formatjs/icu-messageformat-parser": {
    blocker: "intl-messageformat",
    type: "upstream_blocker",
  },
  expo: {
    reason:
      "Expo packages ship as one SDK-coordinated major and are upgraded together.",
    type: "documented_policy",
  },
  "expo-*": {
    reason:
      "Expo packages ship as one SDK-coordinated major and are upgraded together.",
    type: "documented_policy",
  },
  "react-native": {
    type: "expo_sdk",
  },
  "react-native-screens": {
    type: "expo_sdk",
  },
  "react-native-web": {
    type: "expo_sdk",
  },
  "react-native-svg": {
    type: "expo_sdk",
  },
  turbo: {
    reason:
      "2.11.11 re-runs cached API typecheck tasks whose inputs did not change.",
    type: "documented_policy",
  },
  typescript: {
    reason:
      "`astro check` in apps/landing needs the compiler API, which TypeScript 7 does not ship.",
    type: "documented_policy",
  },
  "prosemirror-inputrules": {
    reason:
      "1.6.0 and 1.7.0 import prosemirror-model without declaring it; the isolated linker cannot resolve it.",
    type: "documented_policy",
  },
} as const satisfies Record<string, IgnorePolicy>;

type IgnorePolicyDependency = keyof typeof ignorePolicies;

const hasIgnorePolicy = (
  dependency: string,
): dependency is IgnorePolicyDependency => dependency in ignorePolicies;

type BunIgnore = {
  readonly dependency: string;
  readonly updateTypes: readonly string[];
  readonly versions: readonly string[];
};

const readBunIgnore = (value: unknown): BunIgnore => {
  if (!isRecord(value) || typeof value["dependency-name"] !== "string") {
    throw new TypeError("Each Dependabot ignore must name a dependency");
  }
  return {
    dependency: value["dependency-name"],
    updateTypes:
      value["update-types"] === undefined
        ? []
        : readStringArray(value["update-types"], "ignore update-types"),
    versions:
      value["versions"] === undefined
        ? []
        : readStringArray(value["versions"], "ignore versions"),
  };
};

const normalizeVersion = (version: string) => {
  const parts = version.split(".");
  return [...parts, ...Array.from({ length: 3 - parts.length }, () => "0")]
    .slice(0, 3)
    .join(".");
};

const nextVersion = (version: string, part: "major" | "minor" | "patch") => {
  const [major, minor, patch] = normalizeVersion(version)
    .split(".")
    .map(Number);
  if (major === undefined || minor === undefined || patch === undefined) {
    throw new TypeError(`Cannot increment invalid version ${version}`);
  }
  switch (part) {
    case "major":
      return `${major + 1}.0.0`;
    case "minor":
      return `${major}.${minor + 1}.0`;
    case "patch":
      return `${major}.${minor}.${patch + 1}`;
    default: {
      const unknownPart: never = part;
      throw new TypeError(`Unknown version part: ${String(unknownPart)}`);
    }
  }
};

const ignoredVersionForRange = (range: string) => {
  const match = /^(>=|>)(\d+(?:\.\d+){0,2})$/u.exec(range);
  if (match === null) {
    throw new TypeError(`Unsupported Dependabot ignore range: ${range}`);
  }
  const operator = match.at(1);
  const boundary = match.at(2);
  if (operator === undefined || boundary === undefined) {
    throw new TypeError(`Unsupported Dependabot ignore range: ${range}`);
  }
  return operator === ">"
    ? nextVersion(boundary, "patch")
    : normalizeVersion(boundary);
};

// Blocker ranges are single intervals (caret, tilde or exact), so the ignore
// is stale exactly when the highest lower bound satisfies every blocker.
const rangeLowerBound = (range: string) => {
  const match = /^[\^~]?(\d+\.\d+\.\d+)$/u.exec(range);
  const lowerBound = match?.at(1);
  if (lowerBound === undefined) {
    throw new TypeError(`Unsupported blocker range: ${range}`);
  }
  return lowerBound;
};

type FirstUnblockedIgnoredVersionArgs = {
  blockerRanges: readonly string[];
  // Exclusive; undefined when the ignore covers every later version.
  ignoredCeiling: string | undefined;
  ignoredFloor: string;
};

const firstUnblockedIgnoredVersion = ({
  blockerRanges,
  ignoredCeiling,
  ignoredFloor,
}: FirstUnblockedIgnoredVersionArgs) => {
  let candidate = ignoredFloor;
  for (const range of blockerRanges) {
    const lowerBound = rangeLowerBound(range);
    if (Bun.semver.order(lowerBound, candidate) > 0) {
      candidate = lowerBound;
    }
  }
  if (
    ignoredCeiling !== undefined &&
    Bun.semver.order(candidate, ignoredCeiling) >= 0
  ) {
    return undefined;
  }
  return blockerRanges.every((range) => Bun.semver.satisfies(candidate, range))
    ? candidate
    : undefined;
};

const readManifest = async (path: string) => {
  const manifest: unknown = await Bun.file(path).json();
  if (!isRecord(manifest)) {
    throw new TypeError(`${path} must contain a JSON object`);
  }
  return manifest;
};

const readDeclaredRange = (
  manifest: Record<string, unknown>,
  dependency: string,
  manifestPath: string,
) => {
  for (const field of dependencyFields) {
    const dependencies = manifest[field];
    if (
      isRecord(dependencies) &&
      typeof dependencies[dependency] === "string"
    ) {
      return dependencies[dependency];
    }
  }
  throw new TypeError(`${manifestPath} must declare ${dependency}`);
};

const ignoredVersion = async ({
  dependency,
  updateTypes,
  versions,
}: BunIgnore) => {
  if (versions.length === 1 && updateTypes.length === 0) {
    return ignoredVersionForRange(versions.at(0) ?? "");
  }
  const updateType = updateTypes.length === 1 ? updateTypes.at(0) : undefined;
  let part: "major" | "minor" | undefined;
  if (updateType === "version-update:semver-major") {
    part = "major";
  } else if (updateType === "version-update:semver-minor") {
    part = "minor";
  }
  if (part === undefined) {
    throw new TypeError(`Unsupported Dependabot ignore rule for ${dependency}`);
  }
  const mobileManifestPath = `${repositoryRoot}/apps/mobile/package.json`;
  const mobileManifest = await readManifest(mobileManifestPath);
  const declared = readDeclaredRange(
    mobileManifest,
    dependency,
    mobileManifestPath,
  );
  const match = /\d+(?:\.\d+){0,2}/u.exec(declared);
  if (match === null) {
    throw new TypeError(`Cannot derive the installed ${dependency} version`);
  }
  return nextVersion(match.at(0) ?? "", part);
};

describe("Dependabot dependency groups", () => {
  test("keeps every Bun ignore tied to a live policy", async () => {
    const source = await Bun.file(
      new URL("../.github/dependabot.yml", import.meta.url),
    ).text();
    const ignores = parseBunIgnores(source).map(readBunIgnore);
    const dependencies = ignores.map(({ dependency }) => dependency);

    expect(dependencies.toSorted()).toEqual(
      Object.keys(ignorePolicies).toSorted(),
    );

    for (const ignore of ignores) {
      const { dependency } = ignore;
      if (!hasIgnorePolicy(dependency)) {
        throw new TypeError(
          `${dependency} has no stale-ignore policy; add one or delete the ignore`,
        );
      }
      const policy = ignorePolicies[dependency];
      switch (policy.type) {
        case "documented_policy":
          // Pinned by "keeps Expo packages on one SDK major".
          break;
        case "expo_sdk": {
          const candidate = await ignoredVersion(ignore);
          const bundledModulesPath = `${repositoryRoot}/node_modules/expo/bundledNativeModules.json`;
          const bundledModules = await readManifest(bundledModulesPath);
          const supportedRange = bundledModules[dependency];
          if (typeof supportedRange !== "string") {
            throw new TypeError(
              `${bundledModulesPath} must declare ${dependency}`,
            );
          }
          const unblocked = firstUnblockedIgnoredVersion({
            blockerRanges: [supportedRange],
            ignoredCeiling: ignore.updateTypes.includes(
              "version-update:semver-minor",
            )
              ? nextVersion(candidate, "major")
              : undefined,
            ignoredFloor: candidate,
          });
          expect(
            unblocked,
            `Expo now admits ${dependency} ${String(unblocked)}; narrow or delete the Dependabot ignore.`,
          ).toBeUndefined();
          break;
        }
        case "upstream_blocker": {
          const candidate = await ignoredVersion(ignore);
          if (ignore.versions.length !== 1) {
            throw new TypeError(
              `${dependency} upstream blockers require one ignored version range`,
            );
          }
          expect(
            Bun.semver.satisfies(candidate, ignore.versions.at(0) ?? ""),
          ).toBe(true);

          const blockerPath = `${repositoryRoot}/node_modules/${policy.blocker}/package.json`;
          const blockerRanges = [
            readDeclaredRange(
              await readManifest(blockerPath),
              dependency,
              blockerPath,
            ),
          ];
          const unblocked = firstUnblockedIgnoredVersion({
            blockerRanges,
            ignoredCeiling: undefined,
            ignoredFloor: candidate,
          });
          expect(
            unblocked,
            `Every blocker now admits ${dependency} ${String(unblocked)}; narrow or delete the ${dependency} ignore.`,
          ).toBeUndefined();
          break;
        }
      }
    }
  });

  test.each([
    {
      blockerRanges: ["^6.41.0"],
      expected: undefined,
      name: "blocker below the ignored floor",
    },
    {
      blockerRanges: ["0.13.20"],
      ignoredFloor: "0.14.0",
      expected: undefined,
      name: "exact blocker below the ignored floor",
    },
    {
      blockerRanges: ["^7.2.0"],
      expected: "7.2.0",
      name: "blocker admits the ignored floor's major",
    },
    {
      blockerRanges: ["^8.0.0"],
      expected: "8.0.0",
      name: "blocker skips past the floor to a higher ignored major",
    },
    {
      blockerRanges: ["^7.0.0", "^6.0.0"],
      expected: undefined,
      name: "only one of two blockers has lifted",
    },
    {
      blockerRanges: ["^6.0.0", "^7.1.0"],
      expected: undefined,
      name: "only the other of two blockers has lifted",
    },
    {
      blockerRanges: ["^7.0.0", "^7.1.0"],
      expected: "7.1.0",
      name: "both blockers have lifted",
    },
    {
      blockerRanges: ["~4.18.0"],
      expected: "4.18.0",
      ignoredCeiling: "5.0.0",
      ignoredFloor: "4.17.0",
      name: "Expo skips the first ignored minor but admits a later one",
    },
    {
      blockerRanges: ["~4.16.0"],
      expected: undefined,
      ignoredCeiling: "5.0.0",
      ignoredFloor: "4.17.0",
      name: "Expo still pins the installed minor",
    },
    {
      blockerRanges: ["~5.0.0"],
      expected: undefined,
      ignoredCeiling: "5.0.0",
      ignoredFloor: "4.17.0",
      name: "Expo admits only versions past the minor ignore's ceiling",
    },
  ])(
    "finds the first ignored version every blocker admits: $name",
    ({ blockerRanges, expected, ignoredCeiling, ignoredFloor = "7.0.0" }) => {
      expect(
        firstUnblockedIgnoredVersion({
          blockerRanges,
          ignoredCeiling,
          ignoredFloor,
        }),
      ).toBe(expected);
    },
  );

  test("keeps Expo packages on one SDK major", async () => {
    const source = await Bun.file(
      new URL("../.github/dependabot.yml", import.meta.url),
    ).text();
    const ignores = parseBunIgnores(source);
    const expoMajorIgnores = ignores.filter(
      (entry) =>
        isRecord(entry) &&
        ["expo", "expo-*", "@expo/*"].includes(
          typeof entry["dependency-name"] === "string"
            ? entry["dependency-name"]
            : "",
        ),
    );

    expect(expoMajorIgnores).toEqual([
      {
        "dependency-name": "expo",
        "update-types": ["version-update:semver-major"],
      },
      {
        "dependency-name": "expo-*",
        "update-types": ["version-update:semver-major"],
      },
      {
        "dependency-name": "@expo/*",
        "update-types": ["version-update:semver-major"],
      },
    ]);
  });

  test("keeps Expo-native screens on the SDK-supported minor", async () => {
    const source = await Bun.file(
      new URL("../.github/dependabot.yml", import.meta.url),
    ).text();
    const ignores = parseBunIgnores(source);
    const reactNativeScreens = ignores.find(
      (entry) =>
        isRecord(entry) && entry["dependency-name"] === "react-native-screens",
    );

    expect(reactNativeScreens).toEqual({
      "dependency-name": "react-native-screens",
      "update-types": ["version-update:semver-minor"],
    });
  });

  // A Dockerfile outside the list never gets base image updates, and a
  // directory without one fails every update run.
  test("watches the directory of every tracked Dockerfile", async () => {
    const dependabot: unknown = Bun.YAML.parse(
      await Bun.file(
        new URL("../.github/dependabot.yml", import.meta.url),
      ).text(),
    );
    if (!isRecord(dependabot) || !Array.isArray(dependabot["updates"])) {
      throw new TypeError("Dependabot config must contain an updates array");
    }
    const updates = dependabot["updates"].filter(isRecord);
    const dockerUpdates = updates.filter(
      (update) => update["package-ecosystem"] === "docker",
    );
    expect(dockerUpdates).toHaveLength(1);
    const watched = readStringArray(
      dockerUpdates[0]?.["directories"],
      "docker directories",
    );

    const files = trackedPaths(repositoryRoot);
    expect(files).toContain("package.json");
    const dockerfileDirectories = [
      ...new Set(
        files
          .filter((file) => {
            const name = file.split("/").at(-1) ?? "";
            return (
              /^Dockerfile(\.[^.]+)?$|\.Dockerfile$/u.test(name) &&
              !name.endsWith(".dockerignore")
            );
          })
          .map((file) => `/${file.split("/").slice(0, -1).join("/")}`),
      ),
    ].toSorted();

    expect(watched).toEqual(dockerfileDirectories);

    const composeFiles = files.filter((file) =>
      /(^|\/)(docker-)?compose[^/]*\.ya?ml$/u.test(file),
    );
    const composeDirectories = updates
      .filter((update) => update["package-ecosystem"] === "docker-compose")
      .map((update) => update["directory"]);
    for (const file of composeFiles) {
      expect(composeDirectories).toContain(
        `/${file.split("/").slice(0, -1).join("/")}`,
      );
    }
  });

  // A Cargo workspace outside the list never gets crate updates. A directory
  // without a lockfile, or with a path dependency that is not tracked, fails
  // the update run of every directory in the entry.
  test("watches every tracked Cargo.lock Dependabot can fetch", async () => {
    const dependabot: unknown = Bun.YAML.parse(
      await Bun.file(
        new URL("../.github/dependabot.yml", import.meta.url),
      ).text(),
    );
    if (!isRecord(dependabot) || !Array.isArray(dependabot["updates"])) {
      throw new TypeError("Dependabot config must contain an updates array");
    }
    const cargoUpdates = dependabot["updates"]
      .filter(isRecord)
      .filter((update) => update["package-ecosystem"] === "cargo");
    expect(cargoUpdates).toHaveLength(1);
    expect(cargoUpdates[0]).not.toHaveProperty("directory");
    const watched = readStringArray(
      cargoUpdates[0]?.["directories"],
      "cargo directories",
    );

    const tracked = new Set(trackedPaths(repositoryRoot));
    const fetchable: string[] = [];
    for (const lockfile of tracked) {
      if (nodePath.posix.basename(lockfile) !== "Cargo.lock") {
        continue;
      }
      const directory = nodePath.posix.dirname(lockfile);
      const manifest: unknown = Bun.TOML.parse(
        await Bun.file(`${repositoryRoot}${directory}/Cargo.toml`).text(),
      );
      const isFetchable = cargoPathDependencies(manifest).every((dependency) =>
        tracked.has(nodePath.posix.join(directory, dependency, "Cargo.toml")),
      );
      if (isFetchable) {
        fetchable.push(`/${directory}`);
      }
    }

    expect(fetchable.length).toBeGreaterThan(0);
    expect(watched).toEqual(fetchable.toSorted());
  });

  // "/" covers only .github/workflows, so composite actions need their own
  // entry; without it their action pins never move. Dependabot opens one pull
  // request per listed directory, so only the "/" entry may move a
  // stella/.github pin: the stella-shared group then moves every call at once.
  test("updates every composite action's pins and shared pins only from /", async () => {
    const dependabot: unknown = Bun.YAML.parse(
      await Bun.file(
        new URL("../.github/dependabot.yml", import.meta.url),
      ).text(),
    );
    if (!isRecord(dependabot) || !Array.isArray(dependabot["updates"])) {
      throw new TypeError("Dependabot config must contain an updates array");
    }
    const actionUpdates = dependabot["updates"]
      .filter(isRecord)
      .filter((update) => update["package-ecosystem"] === "github-actions");
    expect(actionUpdates).toHaveLength(2);
    const workflows = actionUpdates.find(
      (update) => update["directory"] === "/" && !("directories" in update),
    );
    const actions = actionUpdates.find(
      (update) => "directories" in update && !("directory" in update),
    );
    expect(workflows).toBeDefined();
    expect(actions).toBeDefined();
    expect(workflows).toHaveProperty("groups.stella-shared");
    // The same cadence and minor-and-patch grouping as the workflows entry,
    // so composite actions are never updated on a different footing.
    for (const setting of ["schedule", "cooldown"] as const) {
      expect(workflows).toHaveProperty(setting);
      expect(actions?.[setting], setting).toEqual(workflows?.[setting]);
    }
    expect(actions).toHaveProperty(
      "groups.minor-and-patch",
      isRecord(workflows?.["groups"])
        ? workflows["groups"]["minor-and-patch"]
        : undefined,
    );
    expect(workflows).toHaveProperty("groups.minor-and-patch");
    const watched = readStringArray(
      actions?.["directories"],
      "composite action directories",
    ).map((directory) => new Bun.Glob(directory));
    const covered = (directory: string) =>
      watched.some((glob) => glob.match(directory));
    expect(covered("/")).toBe(false);

    const tracked = trackedPaths(repositoryRoot, {
      pathspecs: [".github/actions"],
    });
    expect(tracked.length).toBeGreaterThan(0);
    const pinning = tracked
      .filter((file) => /(^|\/)action\.ya?ml$/u.test(file))
      .filter((file) => {
        const action: unknown = Bun.YAML.parse(
          readFileSync(`${repositoryRoot}${file}`, "utf-8"),
        );
        const steps =
          isRecord(action) && isRecord(action["runs"])
            ? action["runs"]["steps"]
            : undefined;
        return (
          Array.isArray(steps) &&
          steps.some(
            (step) =>
              isRecord(step) &&
              typeof step["uses"] === "string" &&
              !step["uses"].startsWith("./") &&
              !step["uses"].startsWith("docker://"),
          )
        );
      })
      .map((file) => `/${file.split("/").slice(0, -1).join("/")}`);
    // Actions known to pin one, so an empty scan cannot pass.
    expect(pinning).toEqual(
      expect.arrayContaining([
        "/.github/actions/build-web-image",
        "/.github/actions/ci-install",
        "/.github/actions/provenance",
      ]),
    );
    expect(pinning.filter((directory) => !covered(directory))).toEqual([]);

    // The patterns that gather every shared call into the stella-shared
    // group, so this entry ignores exactly what that group moves.
    const sharedPatterns = readStringArray(
      isRecord(workflows?.["groups"]) &&
        isRecord(workflows["groups"]["stella-shared"])
        ? workflows["groups"]["stella-shared"]["patterns"]
        : undefined,
      "stella-shared patterns",
    );
    expect(sharedPatterns.length).toBeGreaterThan(0);
    const ignored = Array.isArray(actions?.["ignore"])
      ? actions["ignore"].flatMap((rule) =>
          isRecord(rule) && typeof rule["dependency-name"] === "string"
            ? [rule["dependency-name"]]
            : [],
        )
      : [];
    expect(ignored).toEqual(expect.arrayContaining(sharedPatterns));
  });

  test("leaves prod-mirrored image majors to the infrastructure change", async () => {
    const dependabot: unknown = Bun.YAML.parse(
      await Bun.file(`${repositoryRoot}.github/dependabot.yml`).text(),
    );
    if (!isRecord(dependabot) || !Array.isArray(dependabot["updates"])) {
      throw new TypeError("Dependabot config must contain an updates array");
    }
    const expected = {
      docker: ["postgres"],
      "docker-compose": ["postgres", "gotenberg/gotenberg"],
    } as const;
    for (const [ecosystem, names] of Object.entries(expected)) {
      const update = dependabot["updates"].find(
        (entry) => isRecord(entry) && entry["package-ecosystem"] === ecosystem,
      );
      if (!isRecord(update) || !Array.isArray(update["ignore"])) {
        throw new TypeError(
          `Dependabot ${ecosystem} config needs ignore rules`,
        );
      }
      const majorIgnored = update["ignore"].flatMap((rule) =>
        isRecord(rule) &&
        typeof rule["dependency-name"] === "string" &&
        Array.isArray(rule["update-types"]) &&
        rule["update-types"].includes("version-update:semver-major")
          ? [rule["dependency-name"]]
          : [],
      );
      expect(majorIgnored).toEqual(expect.arrayContaining([...names]));
    }
  });

  // Every checked-in Android module manifest lives under
  // apps/mobile/modules/*/android/build.gradle without requiring a generated
  // android/ app directory.
  test("watches every tracked mobile Android Gradle manifest", async () => {
    const dependabot: unknown = Bun.YAML.parse(
      await Bun.file(
        new URL("../.github/dependabot.yml", import.meta.url),
      ).text(),
    );
    if (!isRecord(dependabot) || !Array.isArray(dependabot["updates"])) {
      throw new TypeError("Dependabot config must contain an updates array");
    }
    const updates = dependabot["updates"].filter(isRecord);
    const gradleUpdates = updates.filter(
      (update) => update["package-ecosystem"] === "gradle",
    );
    expect(gradleUpdates).toHaveLength(1);
    const gradle = gradleUpdates[0];
    expect(gradle).not.toHaveProperty("directory");

    const watched = readStringArray(
      gradle?.["directories"],
      "gradle directories",
    );
    const tracked = trackedPaths(repositoryRoot, {
      pathspecs: ["apps/mobile/modules"],
    });
    const moduleDirectories = [
      ...new Set(
        tracked
          .filter((file) =>
            /^apps\/mobile\/modules\/[^/]+\/android\/build\.gradle$/u.test(
              file,
            ),
          )
          .map((file) => `/${nodePath.posix.dirname(file)}`),
      ),
    ].toSorted();
    expect(moduleDirectories.length).toBeGreaterThan(0);
    expect(watched).toEqual(moduleDirectories);

    const cargo = updates.find(
      (update) => update["package-ecosystem"] === "cargo",
    );
    for (const setting of ["schedule", "cooldown", "labels"] as const) {
      expect(gradle?.[setting], setting).toEqual(cargo?.[setting]);
    }
    // AndroidX is not on Maven Central, the only repository read by default.
    expect(gradle).toHaveProperty("registries", ["google-maven"]);
    expect(dependabot["registries"]).toEqual({
      "google-maven": {
        type: "maven-repository",
        url: "https://dl.google.com/dl/android/maven2/",
      },
    });
    expect(gradle).toHaveProperty("commit-message.prefix", "chore");
    expect(gradle).toHaveProperty("groups.androidx-core-ktx.patterns", [
      "androidx.core:core-ktx",
    ]);
    expect(gradle).toHaveProperty("groups.minor-and-patch.exclude-patterns", [
      "androidx.core:core-ktx",
    ]);
  });
});
