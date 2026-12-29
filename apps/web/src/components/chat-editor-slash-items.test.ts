import { describe, expect, test } from "bun:test";

import { AGENT_SKILLS_CHAT_METADATA_MAX } from "@stll/api-contract";

import {
  buildChatSlashItems,
  SKILL_CHIP_CATALOG,
  skillLastChange,
  skillPagesForChips,
  suggestedSkillsFromPages,
} from "@/components/chat-editor-slash-items";
import {
  slashItemChipAttrs,
  slashItemSearchFields,
} from "@/components/chat/prompt-slash-extension";
import type { InstalledSkillListRow } from "@/lib/knowledge/queries";

const NONE_UNAVAILABLE: ReadonlySet<string> = new Set();
const SEEDED_AT = "2026-01-01T00:00:00.000Z";
const CHANGED_AT = "2026-02-01T09:30:00.000Z";

describe("skillLastChange", () => {
  const editor = { id: "user-1", name: "Jana Novak", image: null };

  test("names the member who last changed the skill, and when", () => {
    expect(
      skillLastChange({
        createdAt: SEEDED_AT,
        origin: "default",
        updatedAt: CHANGED_AT,
        updatedBy: editor,
      }),
    ).toEqual({ type: "member", user: editor, at: CHANGED_AT });
  });

  test("signs a starter skill no one has changed as stella", () => {
    expect(
      skillLastChange({
        createdAt: SEEDED_AT,
        origin: "default",
        updatedAt: SEEDED_AT,
        updatedBy: null,
      }),
    ).toEqual({ type: "stella" });
  });

  test("names no one for a changed starter skill or another skill without an editor", () => {
    expect(
      skillLastChange({
        createdAt: SEEDED_AT,
        origin: "default",
        updatedAt: CHANGED_AT,
        updatedBy: null,
      }),
    ).toEqual({ type: "unknown" });
    expect(
      skillLastChange({
        createdAt: SEEDED_AT,
        origin: "bundled",
        updatedAt: SEEDED_AT,
        updatedBy: null,
      }),
    ).toEqual({ type: "unknown" });
  });
});

describe("buildChatSlashItems", () => {
  test("includes reserved commands only for chat composers that support them", () => {
    const withoutReserved = buildChatSlashItems({
      unavailableSkillIds: NONE_UNAVAILABLE,
      skillPages: [],
    });
    const withReserved = buildChatSlashItems({
      unavailableSkillIds: NONE_UNAVAILABLE,
      skillPages: [],
      reservedCommands: {
        hasSentMessages: true,
        hasSentOrQueuedMessages: true,
      },
    });

    expect(withoutReserved).toEqual([]);
    expect(withReserved).toEqual([
      {
        kind: "command",
        command: {
          command: "/new",
          descriptionKey: "chat.newChat",
          id: "new",
          name: "new",
        },
      },
      {
        kind: "command",
        command: {
          command: "/rename-chat",
          descriptionKey: "chat.renameThread",
          id: "rename-chat",
          name: "rename-chat",
        },
      },
      {
        kind: "command",
        command: {
          command: "/make-skill",
          descriptionKey: "chat.makeSkill.command",
          id: "make-skill",
          name: "make-skill",
        },
      },
    ]);
  });

  test("offers /rename-chat only when the composer has a persisted thread", () => {
    const items = buildChatSlashItems({
      unavailableSkillIds: NONE_UNAVAILABLE,
      skillPages: [],
      reservedCommands: {
        hasSentMessages: false,
        hasSentOrQueuedMessages: false,
      },
    });

    expect(
      items.map((item) => (item.kind === "command" ? item.command.id : "")),
    ).toEqual(["new"]);
  });

  test("includes built-in skills when no installed skill shadows them", () => {
    const items = buildChatSlashItems({
      unavailableSkillIds: NONE_UNAVAILABLE,
      skillPages: [
        {
          builtIn: [
            {
              description: "Review a clause.",
              enabled: true,
              id: "review-clause",
              name: "review-clause",
              scope: "built-in",
              slug: "review-clause",
            },
          ],
          installed: [],
        },
      ],
    });

    expect(items).toEqual([
      {
        kind: "skill",
        skill: {
          icon: "cap",
          description: "Review a clause.",
          id: "review-clause",
          name: "review-clause",
          scope: "built-in",
          slug: "review-clause",
          command: null,
        },
      },
    ]);
  });

  test("includes installed skills from every fetched page", () => {
    const items = buildChatSlashItems({
      unavailableSkillIds: NONE_UNAVAILABLE,
      skillPages: [
        {
          builtIn: [],
          installed: [
            {
              description: "First page.",
              enabled: true,
              id: "installed-1",
              name: "Installed 1",
              scope: "team",
              slug: "installed-1",
            },
          ],
        },
        {
          builtIn: [],
          installed: [
            {
              description: "Second page.",
              enabled: true,
              id: "installed-2",
              name: "Installed 2",
              scope: "team",
              slug: "installed-2",
            },
          ],
        },
      ],
    });

    expect(
      items.map((item) => (item.kind === "skill" ? item.skill.slug : "")),
    ).toEqual(["installed-1", "installed-2"]);
  });

  test("excludes installed skills outside the backend chat metadata cap", () => {
    const visibleInstalled = Array.from(
      { length: AGENT_SKILLS_CHAT_METADATA_MAX },
      (_, index) =>
        skillRow({
          id: `installed-${index.toString().padStart(3, "0")}`,
          slug: `allowed-${index.toString().padStart(3, "0")}`,
        }),
    );
    const items = buildChatSlashItems({
      unavailableSkillIds: NONE_UNAVAILABLE,
      skillPages: [
        {
          builtIn: [
            skillRow({
              description: "Built-in fallback.",
              id: "zz-over-limit",
              scope: "built-in",
              slug: "zz-over-limit",
            }),
          ],
          installed: [
            ...visibleInstalled,
            skillRow({
              description: "Outside chat metadata cap.",
              command: "outside",
              id: "installed-over-limit",
              slug: "zz-over-limit",
            }),
          ],
        },
      ],
    });

    expect(
      items.some(
        (item) =>
          item.kind === "skill" && item.skill.id === "installed-over-limit",
      ),
    ).toBe(false);
    expect(items).toContainEqual({
      kind: "skill",
      skill: {
        icon: "cap",
        description: "Built-in fallback.",
        id: "zz-over-limit",
        name: "zz-over-limit",
        scope: "built-in",
        slug: "zz-over-limit",
        command: null,
      },
    });
    expect(
      suggestedSkillsFromPages(
        [
          {
            installed: [
              ...visibleInstalled,
              skillRow({
                command: "outside",
                id: "installed-over-limit",
                slug: "zz-over-limit",
              }),
            ],
          },
        ],
        NONE_UNAVAILABLE,
      ).some((skill) => skill.id === "installed-over-limit"),
    ).toBe(false);
  });

  test("uses the private installed skill when private and team skills share a slug", () => {
    const items = buildChatSlashItems({
      unavailableSkillIds: NONE_UNAVAILABLE,
      skillPages: [
        {
          builtIn: [],
          installed: [
            skillRow({
              description: "Team version.",
              command: "team-summarize",
              id: "team-summarize",
              scope: "team",
              slug: "summarize",
            }),
            skillRow({
              description: "Private version.",
              command: "private-summarize",
              id: "private-summarize",
              scope: "private",
              slug: "summarize",
            }),
          ],
        },
      ],
    });

    expect(items).toEqual([
      {
        kind: "skill",
        skill: {
          icon: "cap",
          description: "Private version.",
          id: "private-summarize",
          name: "summarize",
          scope: "private",
          slug: "summarize",
          command: "private-summarize",
        },
      },
    ]);
    expect(
      suggestedSkillsFromPages(
        [
          {
            installed: [
              skillRow({
                command: "team-summarize",
                id: "team-summarize",
                scope: "team",
                slug: "summarize",
              }),
              skillRow({
                command: "private-summarize",
                id: "private-summarize",
                scope: "private",
                slug: "summarize",
              }),
            ],
          },
        ],
        NONE_UNAVAILABLE,
      ).map((skill) => skill.id),
    ).toEqual(["private-summarize"]);
  });

  test("hides built-in skills shadowed by enabled installed skills", () => {
    const items = buildChatSlashItems({
      unavailableSkillIds: NONE_UNAVAILABLE,
      skillPages: [
        {
          builtIn: [
            {
              description: "Built-in.",
              enabled: true,
              id: "summarize",
              name: "summarize",
              scope: "built-in",
              slug: "summarize",
            },
          ],
          installed: [
            {
              description: "Team override.",
              enabled: true,
              id: "installed-summarize",
              name: "Summarize",
              scope: "team",
              slug: "summarize",
            },
          ],
        },
      ],
    });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "skill",
      skill: { id: "installed-summarize", slug: "summarize" },
    });
  });

  test("command-bearing installed skill still shadows a same-slug built-in", () => {
    // Without shadowing, the built-in row would render its own
    // description while load-skill resolves the slug to the installed
    // (custom) skill — misleading the user about what they invoke.
    const items = buildChatSlashItems({
      unavailableSkillIds: NONE_UNAVAILABLE,
      skillPages: [
        {
          builtIn: [
            {
              description: "Built-in summarise.",
              enabled: true,
              id: "summarize",
              name: "summarize",
              scope: "built-in",
              slug: "summarize",
            },
          ],
          installed: [
            {
              description: "Custom summarise — shadows the built-in.",
              enabled: true,
              id: "summarize-default",
              name: "Custom summarise",
              scope: "private",
              slug: "summarize",
              command: "summarize",
            },
          ],
        },
      ],
    });

    expect(items).toEqual([
      {
        kind: "skill",
        skill: {
          icon: "cap",
          description: "Custom summarise — shadows the built-in.",
          id: "summarize-default",
          name: "Custom summarise",
          scope: "private",
          slug: "summarize",
          command: "summarize",
        },
      },
    ]);
  });

  test("keeps command skills in the same skill-chip item shape", () => {
    const items = buildChatSlashItems({
      unavailableSkillIds: NONE_UNAVAILABLE,
      skillPages: [
        {
          builtIn: [],
          installed: [
            {
              description: "Same skill that backs /summarize.",
              enabled: true,
              id: "summarize-default",
              name: "Summarise a document",
              scope: "private",
              slug: "summarize-default",
              command: "summarize",
            },
          ],
        },
      ],
    });

    expect(items).toEqual([
      {
        kind: "skill",
        skill: {
          icon: "cap",
          description: "Same skill that backs /summarize.",
          id: "summarize-default",
          scope: "private",
          name: "Summarise a document",
          command: "summarize",
          slug: "summarize-default",
        },
      },
    ]);
  });

  test("every offered installed skill is a body-free chip item", () => {
    const items = buildChatSlashItems({
      unavailableSkillIds: NONE_UNAVAILABLE,
      skillPages: [
        {
          builtIn: [],
          installed: [
            skillRow({ id: "plain-id", slug: "plain-skill" }),
            skillRow({
              command: "review",
              id: "review-id",
              slug: "review-skill",
            }),
          ],
        },
      ],
    });

    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.kind).toBe("skill");
      if (item.kind === "skill") {
        expect(item.skill).not.toHaveProperty("body");
        expect(slashItemSearchFields(item)).toEqual([
          item.skill.name,
          item.skill.slug,
          item.skill.command,
          item.skill.description,
        ]);
        expect(slashItemChipAttrs(item)).toEqual({
          label: item.skill.name,
          source: "skill",
          text: item.skill.slug,
        });
      }
    }
    expect(
      items.map((item) => (item.kind === "skill" ? item.skill.slug : "")),
    ).toEqual(["review-skill", "plain-skill"]);
  });

  test("command skills keep the shared slug order across display-name pages", () => {
    const pages = [
      {
        builtIn: [],
        installed: [
          skillRow({
            command: "alpha",
            id: "alpha-id",
            name: "Alpha",
            slug: "z-last",
          }),
        ],
      },
      {
        builtIn: [],
        installed: [
          skillRow({
            command: "zulu",
            id: "zulu-id",
            name: "Zulu",
            slug: "a-first",
          }),
        ],
      },
    ];

    expect(
      buildChatSlashItems({
        skillPages: pages,
        unavailableSkillIds: NONE_UNAVAILABLE,
      }).map((item) => (item.kind === "skill" ? item.skill.name : "")),
    ).toEqual(["Zulu", "Alpha"]);
    expect(
      suggestedSkillsFromPages(pages, NONE_UNAVAILABLE).map(
        (skill) => skill.name,
      ),
    ).toEqual(["Zulu", "Alpha"]);
  });

  test("suggestions reuse installed row usage and omit skill bodies", () => {
    const usage = {
      uses: 7,
      people: 3,
      weekly: [1],
      allTime: { uses: 12, lastUsedAt: CHANGED_AT },
    } satisfies InstalledSkillListRow["usage"];
    const suggestions = suggestedSkillsFromPages(
      [
        {
          installed: [
            skillRow({
              command: "review",
              description: "Review a contract.",
              id: "review",
              slug: "review",
              usage,
            }),
          ],
        },
      ],
      NONE_UNAVAILABLE,
    );

    expect(suggestions).toEqual([
      {
        id: "review",
        scope: "private",
        slug: "review",
        name: "review",
        icon: "cap",
        command: "review",
        description: "Review a contract.",
        lastChange: { type: "unknown" },
        usage,
      },
    ]);
    expect(suggestions.at(0)).not.toHaveProperty("body");
  });

  test("omits skills chat cannot offer", () => {
    const pages = [
      {
        builtIn: [],
        installed: [
          skillRow({ id: "offered", slug: "offered" }),
          skillRow({ id: "playbook-builder", slug: "playbook-builder" }),
          skillRow({
            command: "playbook",
            id: "playbook-command",
            slug: "playbook-command",
          }),
        ],
      },
    ];
    const unavailableSkillIds = new Set([
      "playbook-builder",
      "playbook-command",
    ]);

    const items = buildChatSlashItems({
      skillPages: pages,
      unavailableSkillIds,
    });

    expect(
      items.map((item) =>
        item.kind === "skill" ? item.skill.slug : item.kind,
      ),
    ).toEqual(["offered"]);
    expect(suggestedSkillsFromPages(pages, unavailableSkillIds)).toEqual([]);
  });

  test("offers no skill before chat availability is known", () => {
    const pages = [
      {
        builtIn: [],
        installed: [
          skillRow({ id: "plain", slug: "plain" }),
          skillRow({
            command: "summarize",
            id: "summarize",
            slug: "summarize",
          }),
        ],
      },
    ];

    expect(suggestedSkillsFromPages(pages, undefined)).toEqual([]);
    expect(
      buildChatSlashItems({
        skillPages: pages,
        unavailableSkillIds: undefined,
      }),
    ).toEqual([]);
  });

  test("keeps built-in skills shadowed only by disabled installed skills", () => {
    const items = buildChatSlashItems({
      unavailableSkillIds: NONE_UNAVAILABLE,
      skillPages: [
        {
          builtIn: [
            {
              description: "Built-in.",
              enabled: true,
              id: "draft",
              name: "draft",
              scope: "built-in",
              slug: "draft",
            },
          ],
          installed: [
            {
              description: "Disabled override.",
              enabled: false,
              id: "installed-draft",
              name: "Draft",
              scope: "private",
              slug: "draft",
            },
          ],
        },
      ],
    });

    expect(items).toEqual([
      {
        kind: "skill",
        skill: {
          icon: "cap",
          description: "Built-in.",
          id: "draft",
          name: "draft",
          scope: "built-in",
          slug: "draft",
          command: null,
        },
      },
    ]);
  });
});

describe("skillPagesForChips", () => {
  const chipPages = () => [
    {
      builtIn: [
        skillRow({ id: "bundled", slug: "bundled", scope: "built-in" }),
      ],
      installed: [
        skillRow({ id: "mine", slug: "mine", scope: "private" }),
        skillRow({ id: "shared", slug: "shared", scope: "team" }),
      ],
    },
    {
      builtIn: [],
      installed: [
        skillRow({
          command: "summary",
          id: "command",
          slug: "command",
          scope: "private",
        }),
      ],
    },
  ];

  test("a team-only prompt offers team and built-in skill chips alone", () => {
    const items = buildChatSlashItems({
      unavailableSkillIds: NONE_UNAVAILABLE,
      skillPages: skillPagesForChips(chipPages(), SKILL_CHIP_CATALOG.team),
    });

    expect(
      items.map((item) => (item.kind === "skill" ? item.skill.slug : "")),
    ).toEqual(["bundled", "shared"]);
  });

  test("a caller-catalog prompt offers every skill the caller has", () => {
    const pages = chipPages();

    expect(skillPagesForChips(pages, SKILL_CHIP_CATALOG.caller)).toBe(pages);
  });
});

type SkillRowInput = {
  command?: string | null;
  description?: string;
  enabled?: boolean;
  id: string;
  name?: string;
  scope?: "built-in" | "private" | "team";
  slug: string;
  usage?: InstalledSkillListRow["usage"];
};

const skillRow = ({
  command,
  description = "Skill description.",
  enabled = true,
  id,
  name,
  scope = "private",
  slug,
  usage = {
    uses: 0,
    people: 0,
    weekly: [],
    allTime: { uses: 0, lastUsedAt: null },
  },
}: SkillRowInput) => ({
  ...(command === undefined ? {} : { command }),
  body: "Instructions only the server resolves.",
  description,
  enabled,
  id,
  name: name ?? slug,
  scope,
  slug,
  createdAt: SEEDED_AT,
  origin: "authored" as const,
  updatedAt: SEEDED_AT,
  updatedBy: null,
  usage,
});
