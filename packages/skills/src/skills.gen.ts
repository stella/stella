// oxlint-disable-next-line typescript/triple-slash-reference -- loads the ambient "*.md" module declaration; no ES import equivalent
/// <reference path="./markdown.d.ts" />

import skill0 from "../skills/playbook-builder/SKILL.md" with { type: "text" };
import skill1 from "../skills/skill-builder/SKILL.md" with { type: "text" };
import skill1Resource0 from "../skills/skill-builder/references/skill-library.md" with { type: "text" };
import skill1Resource1 from "../skills/skill-builder/references/skill-sources.md" with { type: "text" };
import skill1Resource2 from "../skills/skill-builder/references/skill-structure.md" with { type: "text" };
import skill1Resource3 from "../skills/skill-builder/references/skill-verification.md" with { type: "text" };

export type BuiltInSkillId = "playbook-builder" | "skill-builder";

type GeneratedSkillEntry = {
  id: BuiltInSkillId;
  source: string;
  resources: readonly {
    path: string;
    source: string;
  }[];
};

export const GENERATED_SKILLS: readonly GeneratedSkillEntry[] = [
  {
    id: "playbook-builder",
    source: skill0,
    resources: [],
  },
  {
    id: "skill-builder",
    source: skill1,
    resources: [
      { path: "references/skill-library.md", source: skill1Resource0 },
      { path: "references/skill-sources.md", source: skill1Resource1 },
      { path: "references/skill-structure.md", source: skill1Resource2 },
      { path: "references/skill-verification.md", source: skill1Resource3 }
    ],
  }
];
