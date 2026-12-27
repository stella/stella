import getSkillCitationCheck from "@/api/handlers/skill-builds/citation-check";
import createSkillBuild from "@/api/handlers/skill-builds/create";
import getSkillBuildByThread from "@/api/handlers/skill-builds/get-by-thread";
import {
  decideCitation,
  readCitationReview,
} from "@/api/handlers/skill-builds/review";
import updateSkillBuild from "@/api/handlers/skill-builds/update";
import { routes } from "@/api/http/route";

export const skillBuildsRoute = routes(
  {
    "/": { POST: createSkillBuild },
    "/:skillBuildId": { PATCH: updateSkillBuild },
    "/threads/:threadId": { GET: getSkillBuildByThread },
    "/skills/:skillId/citation-review": {
      GET: readCitationReview,
      POST: decideCitation,
    },
    "/skills/:skillId/citation-check": { GET: getSkillCitationCheck },
  },
  { prefix: "/skill-builds" },
);
