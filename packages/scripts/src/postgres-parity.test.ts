import { describe, expect, test } from "bun:test";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../../..");
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const record = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw new TypeError("Expected a configuration object");
  }
  return value;
};

const testDatabases = (compose: string) => {
  const services = record(record(Bun.YAML.parse(compose))["services"]);
  const databases = new Map<string, string>();
  for (const [name, rawService] of Object.entries(services)) {
    const service = record(rawService);
    const env = service["environment"];
    if (!isRecord(env) || env["POSTGRES_DB"] === undefined) {
      continue;
    }
    const image = service["image"];
    const key =
      typeof image === "string"
        ? /^\$\{([A-Z_]+):-unused\}$/u.exec(image)?.at(1)
        : undefined;
    if (key === undefined) {
      throw new TypeError(`Expected an image input for ${name}`);
    }
    databases.set(key, name);
  }
  return databases;
};

const missingWorkflowParity = (
  source: string,
  databases: ReadonlyMap<string, string>,
): string[] => {
  const workflow: unknown = Bun.YAML.parse(source);
  const failures: string[] = [];
  for (const [jobName, value] of Object.entries(
    record(record(workflow)["jobs"]),
  )) {
    const steps = record(value)["steps"];
    if (!Array.isArray(steps)) {
      continue;
    }
    const setupIndex = steps.findIndex((step: unknown) => {
      const run = record(step)["run"];
      return (
        typeof run === "string" && run.endsWith("/start-service-containers.sh")
      );
    });
    const setup = steps.at(setupIndex);
    if (setupIndex === -1) {
      continue;
    }
    const serviceInputs = record(record(setup)["env"]);
    const firstConsumer = steps.findIndex((step: unknown) => {
      const env = record(step)["env"];
      return isRecord(env) && typeof env["DATABASE_URL"] === "string";
    });
    for (const [imageKey, service] of databases) {
      if (
        typeof serviceInputs[imageKey] !== "string" ||
        serviceInputs[imageKey] === ""
      ) {
        continue;
      }
      const parityIndex = steps.findIndex((step: unknown) => {
        const run = record(step)["run"];
        return (
          typeof run === "string" &&
          run.includes("scripts/configure-test-postgres.sh") &&
          run.includes(`steps.test-services.outputs.${service}`) &&
          run.includes("stella_owner")
        );
      });
      if (
        parityIndex <= setupIndex ||
        (firstConsumer !== -1 && parityIndex >= firstConsumer)
      ) {
        failures.push(`${jobName}/${service}`);
      }
    }
  }
  return failures;
};

// A helper runs where a command names it; a path pattern that only lists it
// (a changed-file scope, say) runs nothing.
const invokesHelper = (run: string, helper: string) =>
  new RegExp(
    `(?:^|[\\s;&(])(?:bash\\s+|sh\\s+)?${helper.replaceAll(".", "\\.")}(?=[\\s;&)"']|$)`,
    "mu",
  ).test(run);

const missingPostgresRuntime = (
  source: string,
  helpers: string[],
): string[] => {
  const workflow: unknown = Bun.YAML.parse(source);
  const failures: string[] = [];
  for (const [jobName, value] of Object.entries(
    record(record(workflow)["jobs"]),
  )) {
    const steps = record(value)["steps"];
    if (!Array.isArray(steps)) {
      continue;
    }
    const runtime = steps.findIndex((step: unknown) => {
      const uses = record(step)["uses"];
      return typeof uses === "string" && uses.includes("setup-bun");
    });
    const install = steps.findIndex((step: unknown) => {
      const { run, uses } = record(step);
      // The ci-install composite action runs scripts/ci-install.ts.
      return (
        (typeof uses === "string" &&
          uses.endsWith("/.github/actions/ci-install")) ||
        (typeof run === "string" &&
          (run.includes("ci-install.ts") ||
            /\bbun (?:ci|install)\b/u.test(run)))
      );
    });
    for (const [index, step] of steps.entries()) {
      const run = record(step)["run"];
      if (
        typeof run !== "string" ||
        !helpers.some((helper) => invokesHelper(run, helper))
      ) {
        continue;
      }
      if (
        runtime === -1 ||
        install === -1 ||
        runtime >= index ||
        install >= index
      ) {
        failures.push(`${jobName}: Postgres runtime/dependency prerequisite`);
      }
    }
  }
  return failures;
};

describe("Postgres execution and owner parity", () => {
  test("workflow Postgres helpers run after their runtime and dependency setup", async () => {
    const helpers = ["scripts/configure-test-postgres.sh"];
    const scripts = [];
    for (const file of new Bun.Glob("scripts/**/*.sh").scanSync({
      cwd: root,
    })) {
      scripts.push({
        file,
        source: await readFile(path.join(root, file), "utf-8"),
      });
    }
    for (let previous = -1; previous !== helpers.length;) {
      previous = helpers.length;
      for (const script of scripts) {
        if (
          !helpers.includes(script.file) &&
          helpers.some((helper) => script.source.includes(helper))
        ) {
          helpers.push(script.file);
        }
      }
    }
    let definitions = 0;
    for (const file of new Bun.Glob(".github/workflows/*.{yml,yaml}").scanSync({
      cwd: root,
      dot: true,
    })) {
      const source = await readFile(path.join(root, file), "utf-8");
      expect(missingPostgresRuntime(source, helpers)).toEqual([]);
      const removed = source
        .replaceAll("setup-bun", "removed-runtime")
        .replaceAll("ci-install.ts", "removed-install.ts")
        .replaceAll(
          "/.github/actions/ci-install",
          "/.github/actions/removed-install",
        )
        .replaceAll("bun ci", "removed-ci");
      const failures = missingPostgresRuntime(removed, helpers);
      definitions += failures.length;
      if (helpers.some((helper) => invokesHelper(source, helper))) {
        expect(failures.length).toBeGreaterThan(0);
      }
    }
    expect(definitions).toBeGreaterThan(0);
    const helper = "scripts/configure-test-postgres.sh";
    expect(invokesHelper(`bash ${helper} "$ID" stella_owner`, helper)).toBe(
      true,
    );
    expect(invokesHelper(`cd x && ${helper}`, helper)).toBe(true);
    expect(invokesHelper(`  case "$f" in\n    a|${helper}|b)`, helper)).toBe(
      false,
    );
    expect(invokesHelper(`bash ${helper}.bak`, helper)).toBe(false);
  });
  test("every workflow database is configured before its first consumer", async () => {
    const databases = testDatabases(
      await readFile(path.join(root, ".github/ci-test-services.yml"), "utf-8"),
    );
    const files = [
      ...new Bun.Glob(".github/workflows/*.{yml,yaml}").scanSync({
        cwd: root,
        dot: true,
      }),
    ];
    let definitions = 0;
    for (const file of files) {
      const source = await readFile(path.join(root, file), "utf-8");
      expect(missingWorkflowParity(source, databases)).toEqual([]);
      // Removing the setup must expose every service in the census.
      const removed = source.replaceAll(
        "scripts/configure-test-postgres.sh",
        "scripts/removed-parity.sh",
      );
      const missing = missingWorkflowParity(removed, databases);
      definitions += missing.length;
      if (
        source.includes("start-service-containers.sh") &&
        [...databases.keys()].some((key) => source.includes(`${key}:`))
      ) {
        expect(missing.length).toBeGreaterThan(0);
      }
    }
    expect(definitions).toBeGreaterThan(0);
  });

  test("development servers build the shared image without host config binds", async () => {
    let definitions = 0;
    for (const file of new Bun.Glob("docker-compose*.{yml,yaml}").scanSync({
      cwd: root,
    })) {
      const parsed: unknown = Bun.YAML.parse(
        await readFile(path.join(root, file), "utf-8"),
      );
      for (const value of Object.values(record(record(parsed)["services"]))) {
        const service = record(value);
        const env = service["environment"];
        if (!isRecord(env) || env["POSTGRES_DB"] === undefined) {
          continue;
        }
        definitions++;
        expect(service["build"]).toEqual({
          context: ".",
          dockerfile: "docker/postgres/Dockerfile",
        });
        expect(JSON.stringify(service["volumes"])).not.toContain(
          "./docker/postgres/",
        );
      }
    }
    expect(definitions).toBeGreaterThan(0);
    const dockerfile = await readFile(
      path.join(root, "docker/postgres/Dockerfile"),
      "utf-8",
    );
    expect(dockerfile).toContain(
      "COPY docker/postgres/prod-parity.conf /etc/postgresql/prod-parity.conf",
    );
    expect(dockerfile).toContain(
      "COPY docker/postgres/init.sql /docker-entrypoint-initdb.d/init.sql",
    );
    expect(dockerfile).toContain("config_file=/etc/postgresql/server.conf");
    expect(
      await readFile(path.join(root, "docker/postgres/server.conf"), "utf-8"),
    ).toContain("include = '/etc/postgresql/prod-parity.conf'");
  });

  test("the dev runner checks reused databases before migrations", async () => {
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- running the dev runner starts the Docker services
    const source = await readFile(
      path.join(root, "packages/scripts/src/dev-runner.ts"),
      "utf-8",
    );
    const setup = source.indexOf('"scripts/configure-test-postgres.sh"');
    expect(setup).toBeGreaterThan(
      source.indexOf("await ensureDockerServices({"),
    );
    expect(setup).toBeLessThan(
      source.indexOf(
        "for (const step of preparationSteps)",
        source.indexOf("const main = async () => {"),
      ),
    );
  });

  test.each([
    { posture: "t|t", mode: "resolve" },
    { posture: "t|f", mode: "resolve" },
    { posture: "f|t", mode: "resolve" },
    { posture: "t|t", mode: "captured" },
  ])(
    "demotes a reused owner once and preserves the database on replay: %j",
    async ({ posture, mode }) => {
      const fixture = await mkdtemp(path.join(tmpdir(), "postgres-parity-"));
      try {
        const docker = path.join(fixture, "docker");
        await writeFile(path.join(fixture, "posture"), posture);
        await writeFile(
          path.join(fixture, "data"),
          "existing database content",
        );
        await writeFile(
          docker,
          `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == context && "$2" == inspect ]]; then
  printf '%s\\n' '{"Name":"default","Endpoints":{"docker":{"Host":"unix:///tmp/test-docker.sock"}}}'
  exit
fi
[[ "$1" == --host && "$2" == unix:///tmp/test-docker.sock ]] || exit 1
[[ -z "\${DOCKER_HOST+x}" && -z "\${DOCKER_CONTEXT+x}" ]] || exit 1
if [[ "$*" == *"SELECT rolsuper, rolbypassrls"* ]]; then
  cat "$PARITY_FIXTURE/posture"
  exit
fi
[[ "$*" == *psql* ]] || { echo 'Unexpected container mutation' >&2; exit 1; }
payload=$(cat)
if [[ "$payload" == *"ALTER ROLE %I NOSUPERUSER NOBYPASSRLS"* ]]; then
  printf '%s\\n' "$*" >> "$PARITY_FIXTURE/demotions"
  printf 'f|f' > "$PARITY_FIXTURE/posture"
elif [[ "$payload" == *'DO $$ BEGIN'* ]]; then
  [[ "$(cat "$PARITY_FIXTURE/posture")" == 'f|f' ]] || exit 1
fi
`,
        );
        await chmod(docker, 0o700);
        await symlink(process.execPath, path.join(fixture, "bun"));
        for (let replay = 0; replay < 2; replay++) {
          const child = Bun.spawn(
            [
              "bash",
              path.join(root, "scripts/configure-test-postgres.sh"),
              "fixture-postgres",
              "postgres",
              "stella",
              "unix:///tmp/test-docker.sock",
              mode,
            ],
            {
              env: {
                PATH: `${fixture}:/usr/bin:/bin`,
                PARITY_FIXTURE: fixture,
                DOCKER_HOST: "unix:///tmp/other-docker.sock",
                DOCKER_CONTEXT: "other-context",
              },
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          const stderr = await new Response(child.stderr).text();
          expect(await child.exited, stderr).toBe(0);
        }
        expect(await readFile(path.join(fixture, "posture"), "utf-8")).toBe(
          "f|f",
        );
        expect(await readFile(path.join(fixture, "data"), "utf-8")).toBe(
          "existing database content",
        );
        const demotions = (
          await readFile(path.join(fixture, "demotions"), "utf-8")
        )
          .trim()
          .split("\n");
        expect(demotions).toHaveLength(1);
        expect(demotions.at(0)).toContain(
          posture.startsWith("t|")
            ? "-U postgres"
            : "--user postgres fixture-postgres psql -U stella_maintenance",
        );
        expect(demotions.at(0)).toContain("owner=postgres");
      } finally {
        await rm(fixture, { recursive: true, force: true });
      }
    },
  );

  test("standalone smoke databases use the same configuration before migrations", async () => {
    let definitions = 0;
    for (const file of new Bun.Glob("scripts/**/*.sh").scanSync({
      cwd: root,
    })) {
      const source = await readFile(path.join(root, file), "utf-8");
      if (!/\b\w*postgres\w*_image=.*postgres:/u.test(source)) {
        continue;
      }
      definitions++;
      const setup = source.indexOf(
        'scripts/configure-test-postgres.sh" "$postgres" postgres',
      );
      expect(setup).toBeGreaterThan(0);
      expect(source.indexOf("\nmigrate\n")).toBeGreaterThan(setup);
    }
    expect(definitions).toBeGreaterThan(0);
  });
});

test.each([
  "unix:///tmp/socket \n",
  "unix:///tmp/socket\r\n",
  "unix:///tmp/socket\0\n",
  "unix://./socket\n",
  "unix:///tmp/first\nunix:///tmp/second\n",
  "unix:///tmp/.colima/default/docker.sock\n",
])(
  "Postgres helper refuses unsafe Docker endpoint %j before mutations",
  async (endpoint) => {
    const fixture = await mkdtemp(path.join(tmpdir(), "postgres-endpoint-"));
    try {
      await writeFile(
        path.join(fixture, "endpoint"),
        JSON.stringify({
          Name: "default",
          Endpoints: { docker: { Host: endpoint.replace(/\n$/u, "") } },
        }),
      );
      await symlink(process.execPath, path.join(fixture, "bun"));
      const docker = path.join(fixture, "docker");
      await writeFile(
        docker,
        `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == context && "$2" == inspect ]]; then
  cat "$PARITY_FIXTURE/endpoint"
  exit
fi
printf '%s\\n' "$@" > "$PARITY_FIXTURE/mutation"
exit 99
`,
      );
      await chmod(docker, 0o700);
      const child = Bun.spawn(
        [
          "bash",
          path.join(root, "scripts/configure-test-postgres.sh"),
          "fixture-postgres",
          "postgres",
        ],
        {
          env: {
            PATH: `${fixture}:/usr/bin:/bin`,
            PARITY_FIXTURE: fixture,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const stderr = await new Response(child.stderr).text();
      expect(await child.exited, stderr).toBe(1);
      expect(stderr).toContain("endpoint");
      expect(await Bun.file(path.join(fixture, "mutation")).exists()).toBe(
        false,
      );
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  },
);

test("standalone Postgres configuration requires the workspace runtime", async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), "postgres-runtime-"));
  try {
    const docker = path.join(fixture, "docker");
    await writeFile(
      docker,
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == context && "$2" == inspect ]]; then
  printf 'selected\\tunix:///tmp/selected.sock\\n'
  exit
fi
printf '%s\\n' "$@" > "$PARITY_FIXTURE/mutation"
exit 99
`,
    );
    await chmod(docker, 0o700);
    const child = Bun.spawn(
      [
        "bash",
        path.join(root, "scripts/configure-test-postgres.sh"),
        "fixture-postgres",
        "postgres",
      ],
      {
        env: { PATH: `${fixture}:/usr/bin:/bin`, PARITY_FIXTURE: fixture },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited, stderr).toBe(1);
    expect(stderr).toContain("Bun and installed workspace dependencies");
    expect(await Bun.file(path.join(fixture, "mutation")).exists()).toBe(false);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("Postgres configuration validates configured keeper labels before database commands", async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), "postgres-keeper-"));
  try {
    await symlink(process.execPath, path.join(fixture, "bun"));
    await writeFile(
      path.join(fixture, "docker"),
      `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$PARITY_FIXTURE/mutation"
exit 99
`,
    );
    await chmod(path.join(fixture, "docker"), 0o700);
    const env = {
      PATH: `${fixture}:/usr/bin:/bin`,
      PARITY_FIXTURE: fixture,
      STELLA_DOCKER_KEEPER_LABEL: "org.example.dev-docker",
    };
    const command = [
      "bash",
      path.join(root, "scripts/configure-test-postgres.sh"),
      "fixture-postgres",
      "postgres",
      "stella",
      "unix:///tmp/test-docker.sock",
      "captured",
    ];
    const refused = Bun.spawn(command, { env, stdout: "pipe", stderr: "pipe" });
    const refusal = await new Response(refused.stderr).text();
    expect(await refused.exited, refusal).toBe(1);
    expect(refusal).toContain("keeper resolver is required");
    expect(await Bun.file(path.join(fixture, "mutation")).exists()).toBe(false);
    await writeFile(
      path.join(fixture, "docker-keeper"),
      `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$PARITY_FIXTURE/keeper-arguments"
exit 1
`,
    );
    await chmod(path.join(fixture, "docker-keeper"), 0o700);
    const checked = Bun.spawn(command, { env, stdout: "pipe", stderr: "pipe" });
    const error = await new Response(checked.stderr).text();
    expect(await checked.exited, error).toBe(1);
    expect(
      await readFile(path.join(fixture, "keeper-arguments"), "utf-8"),
    ).toBe(
      "--purpose\ndev\n--host\nunix:///tmp/test-docker.sock\n--keeper-label\norg.example.dev-docker\n",
    );
    expect(await Bun.file(path.join(fixture, "mutation")).exists()).toBe(false);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
