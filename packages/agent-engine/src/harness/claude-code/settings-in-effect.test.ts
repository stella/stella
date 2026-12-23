import { describe, expect, test } from "bun:test";

import { settingsNotInEffect } from "./settings-in-effect";

const SKILL = "/skills/fixture-skill";
const OTHER_CHATS = "/data/agent-runs";

/** A full auto turn's settings with a skill, as `--settings` hands them. */
const SENT = {
  sandbox: {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: true,
    filesystem: {
      allowWrite: ["/cache"],
      denyWrite: [SKILL],
      denyRead: [OTHER_CHATS],
      allowRead: ["/workspace"],
    },
  },
  permissions: {
    allow: [`Read(/${SKILL}/**)`],
    deny: [`Edit(/${SKILL}/**)`],
  },
} as const;

/** `get_settings` with `effective` as given and the rest as 2.1.341 sends it. */
const answer = (effective: Record<string, unknown>) => ({
  effective,
  sources: [{ source: "flagSettings", settings: SENT }],
  applied: { model: "claude-test-2", effort: null },
});

const check = (effective: Record<string, unknown>) =>
  settingsNotInEffect(SENT, answer(effective), "darwin");

describe("full auto settings in effect", () => {
  test("the settings as sent hold", () => {
    expect(check(SENT)).toBeNull();
  });

  test("managed settings that add rules or make the sandbox stricter still hold", () => {
    expect(
      check({
        sandbox: {
          ...SENT.sandbox,
          autoAllowBashIfSandboxed: false,
          allowUnsandboxedCommands: false,
          enabledPlatforms: ["macos", "linux"],
          filesystem: {
            ...SENT.sandbox.filesystem,
            denyWrite: ["/etc", SKILL],
            denyRead: [OTHER_CHATS, "/home/member/.ssh"],
          },
        },
        permissions: {
          deny: ["Bash(curl:*)", ...SENT.permissions.deny],
        },
      }),
    ).toBeNull();
  });

  test("a sandbox that is off, absent, may run without itself or skips this platform does not hold", () => {
    const off = [
      {},
      { sandbox: { ...SENT.sandbox, enabled: false } },
      { sandbox: { ...SENT.sandbox, failIfUnavailable: false } },
      { sandbox: { ...SENT.sandbox, enabledPlatforms: ["linux"] } },
      { sandbox: { ...SENT.sandbox, enabledPlatforms: [] } },
    ];
    for (const effective of off) {
      expect(check(effective)).toContain("did not turn on the sandbox");
    }
    // A platform the CLI has no name for is not taken on trust.
    expect(settingsNotInEffect(SENT, answer(SENT), "aix")).toContain(
      "did not turn on the sandbox",
    );
  });

  test("a file rule missing from the sandbox does not hold", () => {
    for (const filesystem of [
      { ...SENT.sandbox.filesystem, denyWrite: [] },
      { ...SENT.sandbox.filesystem, denyRead: undefined },
    ]) {
      expect(
        check({ ...SENT, sandbox: { ...SENT.sandbox, filesystem } }),
      ).toContain("file rules");
    }
  });

  test("filesystem confinement disabled in the sandbox does not hold even when deny rules are present", () => {
    expect(
      check({
        ...SENT,
        sandbox: {
          ...SENT.sandbox,
          filesystem: { ...SENT.sandbox.filesystem, disabled: true },
        },
      }),
    ).toContain("file rules");
    expect(
      check({
        ...SENT,
        sandbox: {
          ...SENT.sandbox,
          filesystem: { ...SENT.sandbox.filesystem, disabled: false },
        },
      }),
    ).toBeNull();
  });

  test("skill folder rules that are missing or overruled by managed-only rules do not hold", () => {
    expect(check({ ...SENT, permissions: { deny: [] } })).toContain(
      "editing your skills",
    );
    expect(check({ sandbox: SENT.sandbox })).toContain("editing your skills");
    expect(check({ ...SENT, allowManagedPermissionRulesOnly: true })).toContain(
      "editing your skills",
    );
    // Without skills nothing about rules is asked of the CLI.
    expect(
      settingsNotInEffect(
        { sandbox: SENT.sandbox },
        answer({
          sandbox: SENT.sandbox,
          allowManagedPermissionRulesOnly: true,
        }),
        "darwin",
      ),
    ).toBeNull();
  });

  test("a turn at auto needs the rule that asks before stella's tools", () => {
    const rules = { permissions: { ask: ["mcp__stella"] } };
    const atAuto = (effective: Record<string, unknown>) =>
      settingsNotInEffect(
        { stellaWrites: { ...rules.permissions, approvals: "auto" } },
        answer(effective),
        "darwin",
      );
    expect(atAuto(rules)).toBeNull();
    for (const effective of [
      {},
      { permissions: { ask: ["mcp__other"] } },
      { ...rules, allowManagedPermissionRulesOnly: true },
    ]) {
      expect(atAuto(effective)).toContain("auto did not start");
    }
  });

  test("below auto, a missing rule matters only where an allow rule could pass stella's tools", () => {
    for (const approvals of ["plan", "ask"] as const) {
      const held = (allow: readonly string[], ask: readonly string[] = []) =>
        settingsNotInEffect(
          { stellaWrites: { ask: ["mcp__stella"], approvals } },
          answer({ permissions: { allow, ask } }),
          "darwin",
        );
      for (const rule of [
        "mcp__stella",
        "mcp__stella__*",
        "mcp__stella__save_document",
        "mcp__stella__save_*",
        "mcp__stella__save_document(title:*)",
        "mcp__st*",
        "mcp__*",
        "*",
      ]) {
        expect(held([rule])).toContain(`so ${approvals} did not start`);
        expect(held([rule], ["mcp__stella"])).toBeNull();
      }
      expect(
        held(["Bash(*)", "mcp__stella_browser", "mcp__other__*", "WebFetch"]),
      ).toBeNull();
    }
  });

  test("a turn with skills and no sandbox needs only the skill folder rules", () => {
    const rules = { permissions: SENT.permissions };
    const skillsOnly = (effective: Record<string, unknown>) =>
      settingsNotInEffect(rules, answer(effective), "darwin");
    // No sandbox is asked for, so none needs to be on, on any platform.
    expect(skillsOnly(rules)).toBeNull();
    expect(settingsNotInEffect(rules, answer(rules), "aix")).toBeNull();
    for (const effective of [
      {},
      { permissions: { deny: [] } },
      { ...rules, allowManagedPermissionRulesOnly: true },
    ]) {
      expect(skillsOnly(effective)).toContain("editing your skills");
      expect(skillsOnly(effective)).not.toContain("full auto");
    }
    expect(settingsNotInEffect(rules, undefined, "darwin")).toContain(
      "did not say which settings",
    );
  });

  test("an answer cut short or of another shape holds nothing", () => {
    for (const malformed of [
      null,
      {},
      { effective: [] },
      { ...answer(SENT), withheld: true },
      answer({ ...SENT, sandbox: { ...SENT.sandbox, enabled: "true" } }),
      answer({ ...SENT, permissions: { deny: "Edit(/**)" } }),
    ]) {
      expect(settingsNotInEffect(SENT, malformed, "darwin")).not.toBeNull();
    }
  });
});

describe("network limit in effect", () => {
  /** A limited turn's settings, as `--settings` hands them. */
  const LIMITED = {
    sandbox: {
      ...SENT.sandbox,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      network: {
        allowedDomains: ["registry.npmjs.org", "*.example.com"],
        strictAllowlist: true,
      },
    },
    permissions: {
      allow: SENT.permissions.allow,
      deny: [...SENT.permissions.deny, "WebFetch", "WebSearch"],
    },
  } as const;
  const limited = (effective: Record<string, unknown>) =>
    settingsNotInEffect(LIMITED, answer(effective), "darwin");
  const withNetwork = (network: Record<string, unknown>) => ({
    ...LIMITED,
    sandbox: {
      ...LIMITED.sandbox,
      network: { ...LIMITED.sandbox.network, ...network },
    },
  });

  test("the limit as sent holds, and fewer hosts hold too", () => {
    expect(limited(LIMITED)).toBeNull();
    expect(
      limited(withNetwork({ allowedDomains: ["registry.npmjs.org"] })),
    ).toBeNull();
    expect(
      limited({
        ...LIMITED,
        permissions: {
          ...LIMITED.permissions,
          deny: [...LIMITED.permissions.deny, "Bash(curl:*)"],
        },
      }),
    ).toBeNull();
  });

  test("anything that would reach past the limit does not hold", () => {
    const widened = [
      withNetwork({ allowedDomains: ["registry.npmjs.org", "example.org"] }),
      withNetwork({ strictAllowlist: false }),
      withNetwork({ strictAllowlist: undefined }),
      withNetwork({ allowAllUnixSockets: true }),
      withNetwork({ allowUnixSockets: ["/var/run/docker.sock"] }),
      withNetwork({ allowMachLookup: ["com.apple.fixture"] }),
      withNetwork({ httpProxyPort: 8080 }),
      withNetwork({ socksProxyPort: 1080 }),
      {
        ...LIMITED,
        sandbox: { ...LIMITED.sandbox, allowUnsandboxedCommands: true },
      },
      // Each of these, set in the managed settings, loosens the sandbox's
      // egress in the pinned release.
      {
        ...LIMITED,
        sandbox: { ...LIMITED.sandbox, excludedCommands: ["git"] },
      },
      {
        ...LIMITED,
        sandbox: { ...LIMITED.sandbox, enableWeakerNetworkIsolation: true },
      },
      { ...LIMITED, sandbox: { ...LIMITED.sandbox, allowAppleEvents: true } },
      {
        ...LIMITED,
        permissions: {
          ...LIMITED.permissions,
          allow: [...LIMITED.permissions.allow, "WebFetch(domain:example.org)"],
        },
      },
      { ...LIMITED, permissions: { ...LIMITED.permissions, deny: [] } },
      { ...LIMITED, sandbox: { ...LIMITED.sandbox, enabled: false } },
      {},
    ];
    for (const effective of widened) {
      expect(limited(effective)).toContain(
        "limit on what it may reach on the internet",
      );
    }
    expect(settingsNotInEffect(LIMITED, undefined, "darwin")).toContain(
      "so the turn did not start",
    );
  });

  describe("under an ask network", () => {
    /** An ask turn's settings: the proxy asks about every other host. */
    const ASKING = withNetwork({ strictAllowlist: false });
    const asking = (effective: Record<string, unknown>) =>
      settingsNotInEffect(ASKING, answer(effective), "darwin");

    test("the proxy asking, or refusing outright, holds", () => {
      expect(asking(ASKING)).toBeNull();
      expect(asking(withNetwork({ strictAllowlist: undefined }))).toBeNull();
      expect(asking(LIMITED)).toBeNull();
    });

    test("a command that could run unasked, naming its own hosts, does not hold", () => {
      const widened = [
        {
          ...ASKING,
          sandbox: { ...ASKING.sandbox, autoAllowBashIfSandboxed: true },
        },
        {
          ...ASKING,
          permissions: {
            ...ASKING.permissions,
            allow: [...ASKING.permissions.allow, "Bash"],
          },
        },
        {
          ...ASKING,
          permissions: {
            ...ASKING.permissions,
            allow: [...ASKING.permissions.allow, "Bash(git fetch:*)"],
          },
        },
        {
          ...ASKING,
          sandbox: {
            ...ASKING.sandbox,
            network: {
              ...ASKING.sandbox.network,
              allowedDomains: ["registry.npmjs.org", "example.org"],
            },
          },
        },
      ];
      for (const effective of widened) {
        expect(asking(effective)).toContain(
          "limit on what it may reach on the internet",
        );
      }
    });
  });
});
