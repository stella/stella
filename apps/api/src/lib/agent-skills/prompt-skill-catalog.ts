import { compareSkillMenuPosition } from "@stll/api-contract/skill-menu";
import { type listSkillMetadata, readSkillRequiredTools } from "@stll/skills";

import {
  type SkillBinding,
  skillBindingAllows,
  type SkillBindingScope,
} from "@/api/lib/agent-skills/binding";
import { LIMITS } from "@/api/lib/limits";

type CatalogRow = SkillBinding & {
  enabled: boolean;
  id: string;
  metadata: Readonly<Record<string, string>> | null;
  scope: "private" | "team";
  slug: string;
};

type CatalogInput = {
  binding: SkillBindingScope;
  builtIn: ReturnType<typeof listSkillMetadata>;
  installed: readonly CatalogRow[];
  catalog: "caller" | "team";
};

/** Match the reader's binding and ordered window before resolving slug collisions. */
export const boundSkillCatalog = ({
  binding,
  builtIn,
  installed,
  catalog,
}: CatalogInput) => {
  const outsideBinding: string[] = [];
  const eligible = installed
    .filter((row) => {
      if (!row.enabled || (catalog === "team" && row.scope !== "team")) {
        return false;
      }
      if (skillBindingAllows(binding, row)) {
        return true;
      }
      outsideBinding.push(row.id);
      return false;
    })
    .toSorted(compareSkillMenuPosition);
  // Property extraction looks up referenced team slugs directly.
  const window =
    catalog === "team"
      ? eligible
      : eligible.slice(0, LIMITS.agentSkillsChatMetadataMax);
  const bySlug = new Map<string, CatalogRow>();
  for (const row of window) {
    if (!bySlug.has(row.slug)) {
      bySlug.set(row.slug, row);
    }
  }
  return {
    outsideBinding,
    installed: [...bySlug.values()],
    builtIn: builtIn.filter((skill) => !bySlug.has(skill.name)),
  };
};

export const promptSkillCatalog = (input: CatalogInput) => {
  const { installed, builtIn } = boundSkillCatalog(input);
  return [
    ...installed,
    ...builtIn.map(({ name, metadata }) => ({
      id: name,
      slug: name,
      metadata,
    })),
  ]
    .filter((row) => readSkillRequiredTools(row.metadata).length === 0)
    .map(({ id, slug }) => ({ id, slug }));
};
