import confirmSkillBlindTestPoints from "@/api/handlers/skill-blind-tests/confirm-points";
import startSkillBlindTest from "@/api/handlers/skill-blind-tests/create";
import decideSkillBlindTestPoint from "@/api/handlers/skill-blind-tests/decide";
import deleteSkillBlindTest from "@/api/handlers/skill-blind-tests/delete";
import getSkillBlindTest from "@/api/handlers/skill-blind-tests/get";
import listSkillBlindTests from "@/api/handlers/skill-blind-tests/list";
import runSkillBlindTestAgain from "@/api/handlers/skill-blind-tests/run-again";
import stopSkillBlindTest from "@/api/handlers/skill-blind-tests/stop";
import { routes } from "@/api/http/route";

export const skillBlindTestsRoute = routes(
  {
    "/": { POST: startSkillBlindTest },
    "/skills/:skillId": { GET: listSkillBlindTests },
    "/:testId": { GET: getSkillBlindTest, DELETE: deleteSkillBlindTest },
    "/:testId/points": { PUT: confirmSkillBlindTestPoints },
    "/:testId/run-again": { POST: runSkillBlindTestAgain },
    "/:testId/stop": { POST: stopSkillBlindTest },
    "/:testId/decisions": { POST: decideSkillBlindTestPoint },
  },
  { prefix: "/skill-blind-tests" },
);
