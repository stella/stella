import { panic, Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";

import { filterCatalogueByKind, isGithubSkillEntry } from "@stll/catalogue";
import { rejectionOf } from "@stll/property-testing/rejection";

import { resolveCatalogueSkillPackage } from "@/api/handlers/catalogue/catalogue-skill-package";
import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { registerSkillSourceFetch } from "@/api/lib/skills/skill-package";

import { answerSkillSources } from "./mock-skill-source";

const skills = filterCatalogueByKind("skill").filter(isGithubSkillEntry);
const elsewhere = async () => await Promise.resolve(panic("Sent elsewhere"));

afterEach(() => {
  registerSkillSourceFetch(safeOutboundFetchBytes);
});

describe("the test skill source", () => {
  // The catalogue decides which skills exist, so a new one is served as well.
  test("holds every skill the catalogue keeps on GitHub", async () => {
    expect(skills.length).toBeGreaterThan(0);
    registerSkillSourceFetch(answerSkillSources(elsewhere));
    for (const { license, slug } of skills) {
      const resolved = await resolveCatalogueSkillPackage(slug, {
        permit: grantThirdPartyOutboundPermit(),
      });
      if (Result.isError(resolved)) {
        throw resolved.error;
      }
      expect(resolved.value.package).toMatchObject({
        name: slug,
        license,
        resources: [
          {
            path: "references/checklist.md",
            content: `Invented checklist of ${slug}.`,
          },
        ],
      });
    }
  });

  test("answers an unknown file as missing and leaves other hosts alone", async () => {
    const answer = answerSkillSources(elsewhere);
    const missing = await answer({
      url: `https://raw.githubusercontent.com/example/none/${"a".repeat(40)}/SKILL.md`,
    });
    expect(Result.isOk(missing) && missing.value.status).toBe(404);
    const refused = await rejectionOf(
      answer({ url: "https://publisher.example/" }),
    );
    expect(String(refused)).toContain("Sent elsewhere");
  });
});
