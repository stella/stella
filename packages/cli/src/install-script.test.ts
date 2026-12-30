import { describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { sha256Hex } from "./sha256.js";

const INSTALL_SCRIPT = fileURLToPath(
  new URL("../../../apps/landing/public/install.sh", import.meta.url),
);
const POWERSHELL_SCRIPT = fileURLToPath(
  new URL("../../../apps/landing/public/install.ps1", import.meta.url),
);
const PAYLOAD = "#!/bin/sh\nprintf 'fixture\\n'\n";

type FixtureOptions = {
  readonly platform?: string;
  readonly arch?: string;
  readonly shell?: string;
  readonly onPath?: boolean;
  readonly noModifyPath?: boolean;
  /** What npm names as the latest version. */
  readonly latest?: string;
  readonly version?: string;
  readonly unreleased?: boolean;
  readonly mismatch?: boolean;
  readonly customInstallDir?: boolean;
};

async function withInstaller(
  options: FixtureOptions,
  check: (fixture: {
    readonly home: string;
    readonly installDir: string;
    readonly run: () => Bun.SyncSubprocess<"pipe", "pipe">;
  }) => Promise<void>,
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "stella-install-"));
  try {
    const home = path.join(root, "home");
    const installDir = path.join(
      home,
      options.customInstallDir ? "custom install" : ".local/bin",
    );
    const commands = path.join(root, "commands");
    await mkdir(home);
    await mkdir(commands);
    const platform = options.platform ?? "Linux";
    const arch = options.arch ?? "x86_64";
    const asset = `stella-${platform === "Darwin" ? "darwin" : "linux"}-${arch === "aarch64" || arch === "arm64" ? "arm64" : "x64"}`;
    const releases = path.join(root, "releases");
    const latest = options.latest ?? "12.1.0";
    const release = path.join(
      releases,
      `download/cli-v${options.version ?? latest}`,
    );
    const registry = path.join(root, "registry");
    const tags = path.join(registry, "-/package/@stll/cli/dist-tags");
    await mkdir(path.dirname(tags), { recursive: true });
    await writeFile(tags, JSON.stringify({ beta: "13.0.0-rc.1", latest }));
    await mkdir(release, { recursive: true });
    const publishedScript = await readFile(INSTALL_SCRIPT, "utf-8");
    const releaseBase = "base=https://github.com/stella/stella/releases";
    const registryBase = "registry=https://registry.npmjs.org";
    expect(publishedScript.split(registryBase)).toHaveLength(2);
    const transport = "--proto '=https' --proto-redir '=https'";
    expect(publishedScript.split(releaseBase)).toHaveLength(2);
    expect(publishedScript.split(transport)).toHaveLength(2);
    // Only the temporary test copy can read fixture files; the published script has no alternate transport.
    const fixtureScript = path.join(root, "install-fixture.sh");
    await writeFile(
      fixtureScript,
      publishedScript
        .replace(releaseBase, () => `base=${pathToFileURL(releases).href}`)
        .replace(registryBase, () => `registry=${pathToFileURL(registry).href}`)
        .replace(transport, "--proto '=file' --proto-redir '=file'"),
    );
    if (!options.unreleased) {
      await writeFile(path.join(release, asset), PAYLOAD);
    }
    const checksum = options.mismatch ? "0".repeat(64) : sha256Hex(PAYLOAD);
    await writeFile(
      path.join(release, "checksums.txt"),
      `${checksum}  ${asset}\n`,
    );
    await writeFile(
      path.join(commands, "uname"),
      `#!/bin/sh\ncase "$1" in -s) printf '${platform}\\n';; -m) printf '${arch}\\n';; esac\n`,
      { mode: 0o755 },
    );
    const run = () =>
      Bun.spawnSync({
        cmd: ["/bin/sh", fixtureScript],
        env: {
          HOME: home,
          PATH: `${options.onPath ? `${installDir}:` : ""}${commands}:/usr/bin:/bin`,
          SHELL: options.shell ?? "/bin/bash",
          XDG_CONFIG_HOME: path.join(home, ".config"),
          STELLA_NO_MODIFY_PATH: options.noModifyPath ? "1" : "0",
          ...(options.customInstallDir
            ? { STELLA_INSTALL_DIR: installDir }
            : {}),
          ...(options.version ? { STELLA_VERSION: options.version } : {}),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
    await check({ home, installDir, run });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

describe("native install script", () => {
  for (const platform of ["Linux", "Darwin"]) {
    for (const arch of ["x86_64", "aarch64", "arm64"]) {
      test(`selects the ${platform} ${arch} binary and records its channel`, async () => {
        await withInstaller(
          { platform, arch },
          async ({ home, installDir, run }) => {
            const result = run();
            expect(result.stderr.toString()).toBe("");
            expect(result.exitCode).toBe(0);
            expect(
              await readFile(path.join(installDir, "stella"), "utf-8"),
            ).toBe(PAYLOAD);
            expect(
              (await stat(path.join(installDir, "stella"))).mode % 512,
            ).toBe(0o755);
            expect(
              await readFile(
                path.join(home, ".config/stella/install-channel"),
                "utf-8",
              ),
            ).toBe("native\n");
            expect(
              await readFile(
                path.join(home, ".config/stella/install-path"),
                "utf-8",
              ),
            ).toBe(`${path.join(installDir, "stella")}\n`);
            expect(result.stdout.toString()).toContain("stella auth login");
          },
        );
      });
    }
  }
  test("checksum mismatch refuses without installing or recording a channel", async () => {
    await withInstaller(
      { mismatch: true },
      async ({ home, installDir, run }) => {
        const result = run();
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain("Checksum mismatch");
        expect(await Bun.file(path.join(installDir, "stella")).exists()).toBe(
          false,
        );
        expect(
          await Bun.file(
            path.join(home, ".config/stella/install-channel"),
          ).exists(),
        ).toBe(false);
        expect(
          await Bun.file(
            path.join(home, ".config/stella/install-path"),
          ).exists(),
        ).toBe(false);
      },
    );
  });
  test("preserves the installed binary on checksum mismatch", async () => {
    await withInstaller({ mismatch: true }, async ({ installDir, run }) => {
      await mkdir(installDir, { recursive: true });
      await writeFile(path.join(installDir, "stella"), "existing");
      expect(run().exitCode).toBe(1);
      expect(await readFile(path.join(installDir, "stella"), "utf-8")).toBe(
        "existing",
      );
    });
  });
  for (const { shell, profile, platform } of [
    { shell: "/bin/zsh", profile: ".zshrc", platform: "Darwin" },
    { shell: "/bin/bash", profile: ".bashrc", platform: "Linux" },
    { shell: "/bin/bash", profile: ".bash_profile", platform: "Darwin" },
    {
      shell: "/usr/bin/fish",
      profile: ".config/fish/conf.d/stella.fish",
      platform: "Linux",
    },
  ]) {
    test(`adds exactly one PATH line to ${profile} across repeated installs`, async () => {
      await withInstaller({ shell, platform }, async ({ home, run }) => {
        expect(run().exitCode).toBe(0);
        expect(run().exitCode).toBe(0);
        const contents = await readFile(path.join(home, profile), "utf-8");
        expect(
          contents.split("\n").filter((line) => line.includes("# stella PATH")),
        ).toHaveLength(1);
      });
    });
    test(`leaves ${profile} untouched when the directory is on PATH`, async () => {
      await withInstaller(
        { shell, platform, onPath: true },
        async ({ home, run }) => {
          expect(run().exitCode).toBe(0);
          expect(await Bun.file(path.join(home, profile)).exists()).toBe(false);
        },
      );
    });
  }
  test("prints the profile line without editing when PATH modification is disabled", async () => {
    await withInstaller({ noModifyPath: true }, async ({ home, run }) => {
      const result = run();
      expect(result.exitCode).toBe(0);
      expect(await Bun.file(path.join(home, ".bashrc")).exists()).toBe(false);
      expect(result.stdout.toString()).toContain("# stella PATH");
    });
  });
  test("uses the pinned version instead of latest", async () => {
    for (const version of ["12.0.0", "12.0.10"]) {
      await withInstaller({ version, latest: "" }, async ({ run }) => {
        expect(run().exitCode).toBe(0);
      });
    }
  });
  for (const { name, options, says } of [
    {
      name: "a version without standalone files names the npm way",
      options: { unreleased: true },
      says: "npm install -g @stll/cli@12.1.0",
    },
    {
      name: "a stella release is not taken for a CLI version",
      options: { version: "0.9.147" },
      says: "STELLA_VERSION takes a version of the CLI",
    },
    {
      name: "a pin outside X.Y.Z is refused",
      options: { version: "12.0.0/../x" },
      says: "Invalid CLI version",
    },
    {
      name: "a malformed npm answer is refused",
      options: { latest: "" },
      says: "Invalid CLI version",
    },
  ]) {
    test(`${name} and changes nothing`, async () => {
      await withInstaller(options, async ({ home, installDir, run }) => {
        await mkdir(installDir, { recursive: true });
        await writeFile(path.join(installDir, "stella"), "existing");
        const result = run();
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain(says);
        expect(await readFile(path.join(installDir, "stella"), "utf-8")).toBe(
          "existing",
        );
        expect(
          await Bun.file(
            path.join(home, ".config/stella/install-channel"),
          ).exists(),
        ).toBe(false);
      });
    });
  }
  test("installs to the overridden directory", async () => {
    await withInstaller(
      { customInstallDir: true },
      async ({ home, installDir, run }) => {
        expect(run().exitCode).toBe(0);
        expect(await readFile(path.join(installDir, "stella"), "utf-8")).toBe(
          PAYLOAD,
        );
        expect(await readFile(path.join(home, ".bashrc"), "utf-8")).toContain(
          installDir,
        );
        expect(
          await readFile(
            path.join(home, ".config/stella/install-path"),
            "utf-8",
          ),
        ).toBe(`${path.join(installDir, "stella")}\n`);
      },
    );
  });
  test("requires no privilege elevation and enforces verified transport", async () => {
    const script = await readFile(INSTALL_SCRIPT, "utf-8");
    expect(script).not.toMatch(/\bsudo\b|--insecure|\s-k\b/u);
    expect(script).toContain("--proto-redir");
    expect(script).toContain("--tlsv1.2");
    expect(script).toContain("--max-time");
  });
});

test("published installers expose only the canonical HTTPS release source", async () => {
  for (const filename of [INSTALL_SCRIPT, POWERSHELL_SCRIPT]) {
    const script = await readFile(filename, "utf-8");
    expect(script).toContain("https://github.com/stella/stella/releases");
    expect(script).toContain("https://registry.npmjs.org");
    expect(script).toContain("$base/download/cli-v$version");
    expect(script).not.toContain("latest/download");
    expect(script).not.toMatch(
      /STELLA_INSTALL_TEST|STELLA_RELEASE_BASE_URL|file:\/\//u,
    );
  }
});

describe("Windows install script", () => {
  test("verifies the checksum before installation without elevation", async () => {
    const script = await readFile(POWERSHELL_SCRIPT, "utf-8");
    expect(script.indexOf("Get-FileHash")).toBeLessThan(
      script.indexOf("Move-Item"),
    );
    expect(script.indexOf("Checksum mismatch")).toBeLessThan(
      script.indexOf("[System.IO.File]::Replace"),
    );
    expect(script).not.toMatch(
      /RunAs|Start-Process|SkipCertificateCheck|sudo/iu,
    );
    expect(script).toContain("[Microsoft.Win32.Registry]::CurrentUser");
    expect(script).toContain("STELLA_NO_MODIFY_PATH");
    expect(script).toContain("[TimeSpan]::FromSeconds(300)");
    expect(script).toContain("$handler.AllowAutoRedirect = $false");
    expect(script).toContain("$uri.Scheme -ne 'https'");
    expect(script).toContain(
      "(Join-Path $configDir 'install-path'), \"$destination`n\"",
    );
  });
  // PowerShell turns a bare $null into "" for a .NET string parameter.
  test("passes no bare $null to a .NET method", async () => {
    const script = await readFile(POWERSHELL_SCRIPT, "utf-8");
    expect(script).not.toMatch(/\]::\w+\([^\n]*\$null\b/u);
    expect(script).toContain("[NullString]::Value)");
  });
  test("preserves unexpanded PATH references in storage and the printed command", async () => {
    const script = await readFile(POWERSHELL_SCRIPT, "utf-8");
    expect(script).toContain(
      "[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames",
    );
    expect(script).toContain(
      "[Microsoft.Win32.RegistryValueKind]::ExpandString",
    );
    expect(script).toContain("Set-StellaUserPath $installDir");
    expect(script).toContain(
      `Write-Output \${function:Set-StellaUserPath}.ToString()`,
    );
    expect(script).toContain(
      "Write-Output \"Set-StellaUserPath '$quotedDir'\"",
    );
    expect(script).not.toContain("SetEnvironmentVariable");
  });
  // timeout: a cold PowerShell start can take longer than the default five
  // seconds; the test checks parsing, not speed.
  test.skipIf(!Bun.which("pwsh"))(
    "PowerShell parses the script when available",
    () => {
      const result = Bun.spawnSync({
        cmd: [
          "pwsh",
          "-NoProfile",
          "-Command",
          "$parseErrors = $null; [System.Management.Automation.Language.Parser]::ParseFile($env:STELLA_SCRIPT_TO_PARSE, [ref]$null, [ref]$parseErrors) | Out-Null; if ($parseErrors.Count) { $parseErrors | Out-String | Write-Error; exit 1 }",
        ],
        env: { ...process.env, STELLA_SCRIPT_TO_PARSE: POWERSHELL_SCRIPT },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
    },
    30_000,
  );
});
