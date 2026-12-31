import createAgentPermission from "@/api/handlers/chat/agent-permissions/create";
import deleteAgentPermission from "@/api/handlers/chat/agent-permissions/delete";
import listAgentPermissions from "@/api/handlers/chat/agent-permissions/list";
import fileChatThreadBrowserDownload from "@/api/handlers/chat/browser-downloads/chat-thread";
import createBrowserSiteGrant from "@/api/handlers/chat/browser-site-grants/create";
import deleteBrowserSiteGrant from "@/api/handlers/chat/browser-site-grants/delete";
import listBrowserSiteGrants from "@/api/handlers/chat/browser-site-grants/list";
import deleteBrowserSiteNote from "@/api/handlers/chat/browser-site-notes/delete";
import listBrowserSiteNotes from "@/api/handlers/chat/browser-site-notes/list";
import deleteBrowserSiteNotesSite from "@/api/handlers/chat/browser-site-notes/sites/delete";
import createThreadComment from "@/api/handlers/chat/comments/create";
import createThreadCommentSharing from "@/api/handlers/chat/comments/create-sharing";
import deleteThreadComment from "@/api/handlers/chat/comments/delete";
import listThreadComments from "@/api/handlers/chat/comments/list";
import listThreadPeople from "@/api/handlers/chat/comments/people";
import updateThreadComment from "@/api/handlers/chat/comments/update";
import getDecisionChatThread from "@/api/handlers/chat/decision-threads/get";
import answerDocumentCall from "@/api/handlers/chat/document-calls/answer";
import claimDocumentCall from "@/api/handlers/chat/document-calls/claim";
import createMessageExport from "@/api/handlers/chat/export/create";
import saveChatFileDocument from "@/api/handlers/chat/file-documents/create";
import listChatFileDocuments from "@/api/handlers/chat/file-documents/list";
import forkThread from "@/api/handlers/chat/fork/create";
import getModelOptions from "@/api/handlers/chat/get-model-options";
import getSuggestedPrompts from "@/api/handlers/chat/get-suggested-prompts";
import getThreadRecap from "@/api/handlers/chat/get-thread-recap";
import getThreadTitle from "@/api/handlers/chat/get-thread-title";
import improvePrompt from "@/api/handlers/chat/improve-prompt";
import cancelChatLimitReminder from "@/api/handlers/chat/limit-reminder/cancel";
import getChatLimitReminder from "@/api/handlers/chat/limit-reminder/get";
import setChatLimitReminder from "@/api/handlers/chat/limit-reminder/set";
import getLinkIcon from "@/api/handlers/chat/link-icons/get";
import getExactIcon from "@/api/handlers/chat/link-icons/get-exact";
import approveLocalFolder from "@/api/handlers/chat/local-folder-approval";
import getLocalRunStepContent from "@/api/handlers/chat/local-run-step-content";
import getLocalRunners from "@/api/handlers/chat/local-runners";
import downloadMessageFilesZip from "@/api/handlers/chat/messages/files-zip";
import getMessage from "@/api/handlers/chat/messages/get";
import getMessages from "@/api/handlers/chat/messages/list";
import {
  readLocalFilesUndo,
  undoLocalFiles,
} from "@/api/handlers/chat/messages/local-files-undo";
import acceptMessageRevision from "@/api/handlers/chat/messages/revisions/accept";
import getMessageRevisions from "@/api/handlers/chat/messages/revisions/list";
import revertMessageRevision from "@/api/handlers/chat/messages/revisions/revert";
import proposeMessageSpanEdit from "@/api/handlers/chat/messages/revisions/span-edit";
import getMessageRewrite from "@/api/handlers/chat/messages/rewrites/get";
import getOlderMessages from "@/api/handlers/chat/older-messages/list";
import cancelQueuedChatMessage from "@/api/handlers/chat/queue/cancel";
import enqueueChatMessage from "@/api/handlers/chat/queue/enqueue";
import moveQueuedChatMessage from "@/api/handlers/chat/queue/move";
import pauseChatQueue from "@/api/handlers/chat/queue/pause";
import readChatQueue from "@/api/handlers/chat/queue/read";
import readQueuedChatMessage from "@/api/handlers/chat/queue/read-message";
import replaceQueuedChatMessage from "@/api/handlers/chat/queue/replace";
import resumeChatQueue from "@/api/handlers/chat/queue/resume";
import sendQueuedChatMessageNow from "@/api/handlers/chat/queue/send-now";
import readFileThread from "@/api/handlers/chat/read-file-thread";
import resolveFileThread from "@/api/handlers/chat/resolve-file-thread";
import resolveTemplateThread from "@/api/handlers/chat/resolve-template-thread";
import rotateTemplateThread from "@/api/handlers/chat/rotate-template-thread";
import listActiveChatRuns from "@/api/handlers/chat/runs/list";
import savedSecret from "@/api/handlers/chat/saved-secret";
import sendMessage from "@/api/handlers/chat/send-message";
import listUnavailableChatSkills from "@/api/handlers/chat/skill-availability/list";
import submitConnector from "@/api/handlers/chat/submit-connector";
import submitSecret from "@/api/handlers/chat/submit-secret";
import suggestThreadTitle from "@/api/handlers/chat/suggest-thread-title";
import tableChart from "@/api/handlers/chat/table-chart";
import leaveChatThread from "@/api/handlers/chat/thread-shares/leave";
import listChatThreadShares from "@/api/handlers/chat/thread-shares/list";
import removeChatThreadMatterShare from "@/api/handlers/chat/thread-shares/matter-share-remove";
import setChatThreadMatterShare from "@/api/handlers/chat/thread-shares/matter-share-set";
import removeChatThreadParticipant from "@/api/handlers/chat/thread-shares/remove";
import changeChatThreadParticipantRole from "@/api/handlers/chat/thread-shares/role";
import shareChatThread from "@/api/handlers/chat/thread-shares/share";
import readBackgroundTasks from "@/api/handlers/chat/threads/background-tasks";
import deleteThread from "@/api/handlers/chat/threads/delete";
import getThreads from "@/api/handlers/chat/threads/list";
import updateChatThreadPinState from "@/api/handlers/chat/threads/pin-state/update";
import updateChatThreadReadState from "@/api/handlers/chat/threads/read-state/update";
import renameThread from "@/api/handlers/chat/threads/rename";
import stopBackgroundTasks from "@/api/handlers/chat/threads/stop-background-tasks";
import updateThread from "@/api/handlers/chat/threads/update";
import readChatToolGrantCoverage from "@/api/handlers/chat/tool-grants/coverage";
import createChatToolGrant from "@/api/handlers/chat/tool-grants/create";
import deleteChatToolGrant from "@/api/handlers/chat/tool-grants/delete";
import listChatToolGrants from "@/api/handlers/chat/tool-grants/list";
import answerTurnRequest from "@/api/handlers/chat/turns/answer-request";
import cancelTurn from "@/api/handlers/chat/turns/cancel";
import { joinChatTurn, probeChatTurn } from "@/api/handlers/chat/turns/resume";
import steerTurn from "@/api/handlers/chat/turns/steer";
import updateThreadModel from "@/api/handlers/chat/update-thread-model";
import getWaitingCallInput from "@/api/handlers/chat/waiting-call-input";
import { routes } from "@/api/http/route";

export const chatRoute = routes(
  {
    "/link-icons/exact": { POST: getExactIcon },
    "/link-icons/:hostname": { GET: getLinkIcon },
    "/": { POST: sendMessage },
    "/threads/:threadId/secrets/:toolCallId": { POST: submitSecret },
    "/threads/:threadId/connectors/:toolCallId": { POST: submitConnector },
    "/threads/:threadId/saved-secret": { GET: savedSecret },
    "/tool-grants": { GET: listChatToolGrants, POST: createChatToolGrant },
    "/tool-grants/coverage": { GET: readChatToolGrantCoverage },
    "/tool-grants/:grantId": { DELETE: deleteChatToolGrant },
    "/agent-permissions": {
      GET: listAgentPermissions,
      POST: createAgentPermission,
    },
    "/agent-permissions/:permissionId": { DELETE: deleteAgentPermission },
    "/browser-site-grants": {
      GET: listBrowserSiteGrants,
      POST: createBrowserSiteGrant,
    },
    "/browser-site-grants/:grantId": { DELETE: deleteBrowserSiteGrant },
    "/browser-site-notes": { GET: listBrowserSiteNotes },
    "/browser-site-notes/sites": { DELETE: deleteBrowserSiteNotesSite },
    "/browser-site-notes/:noteId": { DELETE: deleteBrowserSiteNote },
    "/workspaces/:workspaceId/file-thread": {
      POST: resolveFileThread,
      GET: readFileThread,
    },
    "/template-thread": { POST: resolveTemplateThread },
    "/template-thread/rotate": { POST: rotateTemplateThread },
    "/threads": { GET: getThreads },
    "/runs/active": { GET: listActiveChatRuns },
    "/decision-threads/:decisionId": { GET: getDecisionChatThread },
    "/model-options": { GET: getModelOptions },
    "/local-runners": { GET: getLocalRunners },
    "/local-runners/:desktopId/folders/:linkId/approval": {
      PUT: approveLocalFolder,
    },
    "/skill-availability": { POST: listUnavailableChatSkills },
    "/table-chart": { POST: tableChart },
    "/improve-prompt": { POST: improvePrompt },
    "/threads/:threadId": { DELETE: deleteThread, PATCH: updateThread },
    "/threads/:threadId/local-run-steps/:callId/content": {
      GET: getLocalRunStepContent,
    },
    "/threads/:threadId/waiting-calls/:toolCallId/input": {
      GET: getWaitingCallInput,
    },
    "/threads/:threadId/model": { PATCH: updateThreadModel },
    "/threads/:threadId/limit-reminder": {
      GET: getChatLimitReminder,
      PUT: setChatLimitReminder,
      DELETE: cancelChatLimitReminder,
    },
    "/threads/:threadId/read-state": { PATCH: updateChatThreadReadState },
    "/threads/:threadId/pin-state": { PATCH: updateChatThreadPinState },
    "/threads/:threadId/shares": {
      GET: listChatThreadShares,
      POST: shareChatThread,
    },
    "/threads/:threadId/shares/members/:userId": {
      PATCH: changeChatThreadParticipantRole,
      DELETE: removeChatThreadParticipant,
    },
    "/threads/:threadId/shares/matter": {
      PUT: setChatThreadMatterShare,
      DELETE: removeChatThreadMatterShare,
    },
    "/threads/:threadId/shares/me": { DELETE: leaveChatThread },
    "/threads/:threadId/shares/messages/:messageId/comments": {
      POST: createThreadCommentSharing,
    },
    "/threads/:threadId/people": { GET: listThreadPeople },
    "/threads/:threadId/comments": { GET: listThreadComments },
    "/threads/:threadId/comments/:commentId": {
      PATCH: updateThreadComment,
      DELETE: deleteThreadComment,
    },
    "/threads/:threadId/messages/:messageId/comments": {
      POST: createThreadComment,
    },
    "/threads/:threadId/title": { PATCH: renameThread, GET: getThreadTitle },
    "/threads/:threadId/title/suggest": { POST: suggestThreadTitle },
    "/threads/:threadId/messages": { GET: getMessages },
    "/threads/:threadId/messages/:messageId/span-edit": {
      POST: proposeMessageSpanEdit,
    },
    "/threads/:threadId/messages/:messageId": { GET: getMessage },
    "/threads/:threadId/messages/:messageId/files.zip": {
      GET: downloadMessageFilesZip,
    },
    "/threads/:threadId/messages/:messageId/revisions": {
      POST: acceptMessageRevision,
      GET: getMessageRevisions,
    },
    "/threads/:threadId/messages/:messageId/rewrites/:rewriteId": {
      GET: getMessageRewrite,
    },
    "/threads/:threadId/messages/:messageId/revisions/:revision/revert": {
      POST: revertMessageRevision,
    },
    "/threads/:threadId/messages/older": { GET: getOlderMessages },
    "/threads/:threadId/recap": { POST: getThreadRecap },
    "/threads/:threadId/suggested-prompts": { POST: getSuggestedPrompts },
    "/threads/:threadId/turns/:turnId/resume": { GET: probeChatTurn },
    "/threads/:threadId/turns/:turnId/join": { GET: joinChatTurn },
    "/threads/:threadId/turns/:turnId/cancel": { POST: cancelTurn },
    "/threads/:threadId/turns/:turnId/steer": { POST: steerTurn },
    "/threads/:threadId/turns/:turnId/requests/:requestId/answer": {
      POST: answerTurnRequest,
    },
    "/threads/:threadId/document-calls/:callId/claim": {
      POST: claimDocumentCall,
    },
    "/threads/:threadId/document-calls/:callId/answer": {
      POST: answerDocumentCall,
    },
    "/threads/:threadId/messages/:messageId/local-files/undo": {
      GET: readLocalFilesUndo,
      POST: undoLocalFiles,
    },
    "/threads/:threadId/background-tasks": { GET: readBackgroundTasks },
    "/threads/:threadId/background-tasks/stop": { POST: stopBackgroundTasks },
    "/threads/:threadId/queue": {
      GET: readChatQueue,
      POST: enqueueChatMessage,
    },
    "/threads/:threadId/queue/hold": {
      PUT: pauseChatQueue,
      DELETE: resumeChatQueue,
    },
    "/threads/:threadId/queue/:messageId": {
      GET: readQueuedChatMessage,
      PUT: replaceQueuedChatMessage,
      DELETE: cancelQueuedChatMessage,
    },
    "/threads/:threadId/queue/:messageId/move": {
      POST: moveQueuedChatMessage,
    },
    "/threads/:threadId/queue/:messageId/send-now": {
      POST: sendQueuedChatMessageNow,
    },
    "/threads/:threadId/browser-downloads": {
      POST: fileChatThreadBrowserDownload,
    },
    "/threads/:threadId/file-documents": { GET: listChatFileDocuments },
    "/threads/:threadId/files/:fileId/document": {
      POST: saveChatFileDocument,
    },
    "/threads/:threadId/fork": { POST: forkThread },
    "/threads/:threadId/export": { POST: createMessageExport },
  },
  { prefix: "/chat" },
);
