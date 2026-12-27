import listSkillAccess from "@/api/handlers/skills/access/list";
import removeSkillAccess from "@/api/handlers/skills/access/remove";
import updateSkillAccess from "@/api/handlers/skills/access/update";
import listSkillCommands from "@/api/handlers/skills/commands/list";
import createSkillComment from "@/api/handlers/skills/comments/create";
import deleteSkillComment from "@/api/handlers/skills/comments/delete";
import listSkillComments from "@/api/handlers/skills/comments/list";
import updateSkillComment from "@/api/handlers/skills/comments/update";
import createSkill from "@/api/handlers/skills/create";
import deleteSkill from "@/api/handlers/skills/delete";
import discoverSkillUrl from "@/api/handlers/skills/discover";
import discardSkillDraft from "@/api/handlers/skills/draft/delete";
import getSkillDraftFile from "@/api/handlers/skills/draft/files/get";
import reviewSkillDraft from "@/api/handlers/skills/draft/get";
import generateSkillDraft from "@/api/handlers/skills/drafts/generate";
import saveSkillDraft from "@/api/handlers/skills/drafts/save";
import exportSkill from "@/api/handlers/skills/export";
import fromBlueprint from "@/api/handlers/skills/from-blueprint/create";
import draftSkillFromChat from "@/api/handlers/skills/from-chat/draft";
import importSkillFromUrl from "@/api/handlers/skills/from-url/import";
import getSkill from "@/api/handlers/skills/get";
import importSkillsFromUrls from "@/api/handlers/skills/import";
import listSkills from "@/api/handlers/skills/list";
import getSkillMonitor from "@/api/handlers/skills/monitor/get";
import previewShare from "@/api/handlers/skills/preview-share";
import updateSkillProposalBase from "@/api/handlers/skills/proposals/base/update";
import createSkillProposal from "@/api/handlers/skills/proposals/create";
import deleteSkillProposal from "@/api/handlers/skills/proposals/delete";
import createSkillProposalFromComments from "@/api/handlers/skills/proposals/from-comments/create";
import getSkillProposal from "@/api/handlers/skills/proposals/get";
import listSkillProposals from "@/api/handlers/skills/proposals/list";
import reviewSkillProposal from "@/api/handlers/skills/proposals/review";
import suggestSkillImprovements from "@/api/handlers/skills/proposals/suggest-improvements/create";
import updateSkillProposal from "@/api/handlers/skills/proposals/update";
import publishSkill from "@/api/handlers/skills/publish";
import archiveSkillResources from "@/api/handlers/skills/resources/archive";
import applySkillChanges from "@/api/handlers/skills/resources/changes/create";
import createSkillResource from "@/api/handlers/skills/resources/create";
import deleteSkillResource from "@/api/handlers/skills/resources/delete";
import downloadSkillResource from "@/api/handlers/skills/resources/download";
import renameSkillResource from "@/api/handlers/skills/resources/rename";
import rewriteSkillResource from "@/api/handlers/skills/resources/rewrite";
import updateSkillResource from "@/api/handlers/skills/resources/update";
import uploadSkillResource from "@/api/handlers/skills/resources/upload";
import getSkillRevision from "@/api/handlers/skills/revisions/get";
import listSkillRevisions from "@/api/handlers/skills/revisions/list";
import shareSkill from "@/api/handlers/skills/share";
import { skillSourceBudget } from "@/api/handlers/skills/source-rate-limit";
import updateSkill from "@/api/handlers/skills/update";
import uploadSkill from "@/api/handlers/skills/upload";
import { mount, routes } from "@/api/http/route";

export const skillsRoute = mount(
  [
    // Fetching a skill from a URL reaches out to the internet.
    routes(
      {
        "/import-url": { POST: importSkillFromUrl },
        "/discover-url": { POST: discoverSkillUrl },
        "/import-urls": { POST: importSkillsFromUrls },
      },
      { middleware: [skillSourceBudget] },
    ),
    routes({
      "/": { GET: listSkills, POST: createSkill },
      "/access/list": { GET: listSkillAccess },
      "/access/set": { POST: updateSkillAccess },
      "/access/remove": { POST: removeSkillAccess },
      "/commands": { GET: listSkillCommands },
      "/:skillId": { GET: getSkill, PATCH: updateSkill, DELETE: deleteSkill },
      "/:skillId/share": { GET: previewShare, POST: shareSkill },
      "/:skillId/publish": { POST: publishSkill },
      "/:skillId/draft": { GET: reviewSkillDraft, DELETE: discardSkillDraft },
      "/:skillId/draft/files/:fileId": { GET: getSkillDraftFile },
      "/:skillId/export": { GET: exportSkill },
      "/:skillId/monitor": { GET: getSkillMonitor },
      "/from-blueprint": { POST: fromBlueprint },
      "/from-chat": { POST: draftSkillFromChat },
      "/upload": { POST: uploadSkill },
      "/generate-draft": { POST: generateSkillDraft },
      "/save-draft": { POST: saveSkillDraft },
      "/:skillId/resources": {
        PATCH: updateSkillResource,
        POST: createSkillResource,
        DELETE: deleteSkillResource,
      },
      "/:skillId/resources/archive": { POST: archiveSkillResources },
      "/:skillId/resources/download": { GET: downloadSkillResource },
      "/:skillId/resources/rename": { POST: renameSkillResource },
      "/:skillId/resources/upload": { POST: uploadSkillResource },
      "/:skillId/resources/changes": { POST: applySkillChanges },
      "/:skillId/resources/rewrite": { POST: rewriteSkillResource },
      "/:skillId/revisions": { GET: listSkillRevisions },
      "/:skillId/revisions/:revisionId": { GET: getSkillRevision },
      "/:skillId/proposals": {
        GET: listSkillProposals,
        POST: createSkillProposal,
      },
      "/:skillId/proposals/:proposalId": {
        GET: getSkillProposal,
        PATCH: updateSkillProposal,
        DELETE: deleteSkillProposal,
      },
      "/:skillId/proposals/from-comments": {
        POST: createSkillProposalFromComments,
      },
      "/:skillId/proposals/suggest-improvements": {
        POST: suggestSkillImprovements,
      },
      "/:skillId/proposals/:proposalId/review": { POST: reviewSkillProposal },
      "/:skillId/proposals/:proposalId/base": {
        PUT: updateSkillProposalBase,
      },
      "/:skillId/comments": {
        GET: listSkillComments,
        POST: createSkillComment,
      },
      "/:skillId/comments/:commentId": {
        PATCH: updateSkillComment,
        DELETE: deleteSkillComment,
      },
    }),
  ],
  { prefix: "/skills" },
);
