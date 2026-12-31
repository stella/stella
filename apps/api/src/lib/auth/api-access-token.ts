/**
 * OAuth access tokens on the REST API.
 *
 * The API is an OAuth resource of its own (`@stll/api-contract/api-oauth-
 * resource`) that only stella's own native apps are linked to. A token for it
 * opens a route only when the route is listed in `API_OAUTH_ROUTES`
 * with the scope it requires and the token carries that scope. Every other
 * route refuses it, so the API's surface for these tokens grows one reviewed
 * entry at a time and nothing reaches it by default.
 *
 * Verification is the provider's own: signature against the JWKS, expiry,
 * issuer, and the API resource as the exact audience. A token minted for an
 * MCP audience therefore never verifies here, and a token minted for the API
 * never verifies on MCP.
 *
 * The lazy provider verifier is shared with the MCP resource boundary.
 */

import { Result, TaggedError } from "better-result";
import type { JWTPayload } from "jose";
import * as v from "valibot";

import type { ApiOAuthResourceScope } from "@stll/api-contract/api-oauth-resource";
import { declareFingerprintFields } from "@stll/errors";

import { getAuthIssuerUrl } from "@/api/lib/auth/auth-paths";
import type { AdmittedOAuthCredential } from "@/api/lib/auth/oauth-grant-admission";
import { verifyOAuthToken } from "@/api/lib/auth/oauth-token-verification";
import type {
  TokenIssuer,
  VerifyBearerToken,
} from "@/api/lib/auth/oauth-token-verification";
import { narrowReviewOrganizationScopes } from "@/api/lib/auth/review-account-policy";
import type { ReviewAccountConfig } from "@/api/lib/auth/review-account-policy";
import {
  SERVICE_CLIENT_PRINCIPAL,
  SERVICE_CLIENT_PRINCIPAL_CLAIM,
} from "@/api/lib/db/service-client-contract";
import { getApiOAuthResourceIdentifier } from "@/api/lib/oauth-resource-policy";
import { McpTokenVerificationError } from "@/api/mcp/errors";

/**
 * Every REST route an API access token may open, by route pattern,
 * with the scope it requires and the handler module that serves it.
 * `api-oauth-routes.test.ts` proves each entry: the live route serves that
 * handler, the handler is not account control, and the capability catalog
 * assigns its capability exactly this scope. A realtime, file-delivery or
 * search-screen handler has no capability; its entry names that reason and the
 * scope its domain carries, and the test holds the handler to that reason
 * instead, or to being a member plumbing endpoint. Account-control routes
 * (sign-in methods, keys, connections, deletion) never belong here: a lost
 * phone must not be able to keep itself connected.
 */
/** An app of stella's own that a route can be bound to. */
export type ApiTokenClient = "mobile";

export const API_OAUTH_ROUTES = {
  "GET /v1/desktop/pin-sync": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/pin-sync/read.ts",
    uncataloged: "native_tool_ui",
    client: "mobile",
  },
  "POST /v1/dictation/transcribe": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/dictation/transcribe.ts",
  },
  // The phone app's dictation: the models its picker offers, labelled where
  // they leave the region or keep the audio, and the cleanup of a dictated
  // transcript or of a part of a recording's transcript. Each sends only the request's own text to a model and
  // stores nothing; they are app plumbing, not agent capabilities.
  "GET /v1/dictation/models": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/dictation/models.ts",
    uncataloged: "native_tool_ui",
    client: "mobile",
  },
  "GET /v1/dictation/cleanup-models": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/dictation/member-cleanup-models.ts",
    uncataloged: "native_tool_ui",
    client: "mobile",
  },
  "GET /v1/dictation/preferences": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/dictation/preferences/read.ts",
    uncataloged: "native_tool_ui",
    client: "mobile",
  },
  "PUT /v1/dictation/preferences": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/dictation/preferences/update.ts",
    uncataloged: "native_tool_ui",
    client: "mobile",
  },
  "POST /v1/dictation/cleanup": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/dictation/member-cleanup.ts",
    uncataloged: "native_tool_ui",
    client: "mobile",
  },
  // The phone's learned dictation fixes: the member's own spellings, synced
  // between their devices; nothing is sent to a model.
  "GET /v1/dictation/learned-fixes": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/dictation/learned-fixes/list.ts",
    uncataloged: "native_tool_ui",
    client: "mobile",
  },
  "POST /v1/dictation/learned-fixes": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/dictation/learned-fixes/change.ts",
    uncataloged: "native_tool_ui",
    client: "mobile",
  },
  "DELETE /v1/dictation/learned-fixes": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/dictation/learned-fixes/clear.ts",
    uncataloged: "native_tool_ui",
    client: "mobile",
  },
  "POST /v1/dictation/recording-cleanup": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/dictation/member-recording-cleanup.ts",
    uncataloged: "native_tool_ui",
    client: "mobile",
  },
  // The Outlook add-in's email helpers: a summary of the open email and a
  // reply draft. Each sends only the email text in its body to the model and
  // stores nothing; they are add-in buttons, not agent capabilities.
  "POST /v1/ai/summarize": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/ai/summarize.ts",
    uncataloged: "native_tool_ui",
  },
  "POST /v1/ai/draft-email": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/ai/draft-email.ts",
    uncataloged: "native_tool_ui",
  },
  // A question about the open email. Naming a matter adds that matter's
  // search results, read under the token's own scopes, so a token without
  // `stella:read` gets an answer from the email alone.
  "POST /v1/ai/ask-email": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/ai/ask-email.ts",
    uncataloged: "native_tool_ui",
  },
  // The skills the person may use on the open email: names and descriptions.
  // A skill's instructions never leave the server; the routes that carry them
  // stay closed.
  "GET /v1/ai/email-skills": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/ai/email-skills.ts",
    uncataloged: "native_tool_ui",
  },
  "GET /v1/workspaces/:workspaceId/vocabulary": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/workspaces/vocabulary/get.ts",
  },
  "GET /v1/workspaces": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/workspaces/list.ts",
  },
  "POST /v1/entities/:workspaceId/query": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/entities/list.ts",
  },
  "GET /v1/entities/:workspaceId/folders": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/entities/folders/list.ts",
    client: "mobile",
  },
  "PATCH /v1/entities/:workspaceId/rename": {
    scope: "stella:documents_write",
    handler: "apps/api/src/handlers/entities/rename.ts",
    client: "mobile",
  },
  "PATCH /v1/entities/:workspaceId/move": {
    scope: "stella:documents_write",
    handler: "apps/api/src/handlers/entities/move.ts",
    client: "mobile",
  },
  "GET /v1/entities/:workspaceId/entity/:entityId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/entities/get.ts",
  },
  "GET /v1/tasks": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/tasks/list.ts",
  },
  // Writes act as the person: each handler keeps the permission and matter
  // access checks a browser session gets, so the token reaches no further.
  "PUT /v1/workspaces": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/workspaces/create.ts",
  },
  // A new matter's client and team, as the web's create dialog offers them:
  // an address-book contact found by name or created on the spot, and the
  // organization's people to share the matter with.
  "GET /v1/contacts/search": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/contacts/search.ts",
  },
  "PUT /v1/contacts": {
    scope: "stella:contacts_write",
    handler: "apps/api/src/handlers/contacts/create.ts",
  },
  "GET /v1/workspaces/member-candidates": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/workspaces/member-candidates/list.ts",
  },
  // The organization's matter-number convention, so a number typed for a
  // matter is checked against it as the web's hint does. Only the pattern and
  // its padding; the organization's settings stay closed.
  "GET /v1/workspaces/matter-numbering": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/workspaces/matter-numbering/get.ts",
  },
  // The caller's own role, which a browser reads from its auth session: the
  // app leaves out what the role cannot do (`@stll/permissions/role-grants`).
  // Every request is still decided by the server.
  "GET /v1/me/role": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/me/role/get.ts",
    uncataloged: "auth_plumbing",
  },
  // A matter's own settings, as the web's matter info keeps them: its name,
  // number, client and lead, its archive state, a copy of it, and deleting
  // it, each under the matter permission a browser session needs.
  "GET /v1/workspaces/:workspaceId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/workspaces/get.ts",
  },
  "POST /v1/workspaces/:workspaceId": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/workspaces/update.ts",
  },
  "DELETE /v1/workspaces/:workspaceId": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/workspaces/delete.ts",
  },
  // Whose unpublished changes would go with it, asked before the deletion and
  // opened by the same scope.
  "POST /v1/entities/:workspaceId/ending-text": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/entities/ending-text/get.ts",
    uncataloged: "document_processing",
    client: "mobile",
  },
  "POST /v1/workspaces/:workspaceId/archive": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/workspaces/archive.ts",
  },
  "POST /v1/workspaces/:workspaceId/unarchive": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/workspaces/unarchive.ts",
  },
  "POST /v1/workspaces/:workspaceId/duplicate": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/workspaces/duplicate.ts",
  },
  // Who works on the matter: a matter edit, gated by the same matter update
  // permission the web's members section needs.
  "PUT /v1/workspaces/:workspaceId/members": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/workspaces/members/add.ts",
  },
  "DELETE /v1/workspaces/:workspaceId/members/:userId": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/workspaces/members/remove.ts",
  },
  // The matter's other parties, each a contact in a role.
  "GET /v1/workspaces/:workspaceId/contacts": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/workspaces/contacts/list.ts",
  },
  "PUT /v1/workspaces/:workspaceId/contacts": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/workspaces/contacts/create.ts",
  },
  "DELETE /v1/workspaces/:workspaceId/contacts/:workspaceContactId": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/workspaces/contacts/delete.ts",
  },
  "PUT /v1/tasks/:workspaceId": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/tasks/create.ts",
  },
  "GET /v1/tasks/:workspaceId/:taskId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/tasks/get.ts",
  },
  "PATCH /v1/tasks/:workspaceId": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/tasks/update.ts",
  },
  // Deleting a task opens at the tasks consent, as `delete_task` does; the
  // matter's entity delete beside it, which reaches documents, stays closed.
  "DELETE /v1/tasks/:workspaceId/:taskId": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/tasks/delete.ts",
  },
  // Who works on a task: the people it can go to are the matter's members.
  "GET /v1/workspaces/:workspaceId/members": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/workspaces/members/list.ts",
  },
  "POST /v1/tasks/:workspaceId/assignees": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/tasks/assignees/add.ts",
  },
  "DELETE /v1/tasks/:workspaceId/assignees": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/tasks/assignees/remove.ts",
  },
  // What people say on a task, whom a comment can name, and silencing it.
  "GET /v1/tasks/:workspaceId/people": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/tasks/people/list.ts",
    client: "mobile",
  },
  "GET /v1/tasks/:workspaceId/:taskId/comments": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/tasks/comments/list.ts",
    client: "mobile",
  },
  "POST /v1/tasks/:workspaceId/:taskId/comments": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/tasks/comments/create.ts",
    client: "mobile",
  },
  "PATCH /v1/tasks/:workspaceId/:taskId/comments/:commentId": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/tasks/comments/update.ts",
    client: "mobile",
  },
  "DELETE /v1/tasks/:workspaceId/:taskId/comments/:commentId": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/tasks/comments/delete.ts",
    client: "mobile",
  },
  "GET /v1/tasks/:workspaceId/:taskId/mute-state": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/tasks/mute-state/get.ts",
    client: "mobile",
  },
  "PATCH /v1/tasks/:workspaceId/:taskId/mute-state": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/tasks/mute-state/update.ts",
    client: "mobile",
  },
  "GET /v1/entities/:workspaceId/entity/:entityId/citations": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/entities/citations/list.ts",
  },
  "GET /v1/entities/:workspaceId/entity/:entityId/versions": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/entities/versions/list.ts",
  },
  // A short-lived, audited URL for one stored file, to download it or show
  // it in the native viewer; each version from the route above names its
  // file's field.
  "GET /v1/files/:workspaceId/url/:fieldId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/files/routes.ts",
    exportName: "readFileEndpoint",
    uncataloged: "upload_mechanics",
  },
  "GET /v1/files/:workspaceId/asic/:fieldId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/files/asic.ts",
    uncataloged: "upload_mechanics",
  },
  "GET /v1/files/:workspaceId/zip/:fieldId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/files/zip-archive.ts",
    exportName: "zipArchivePreviewEndpoint",
    uncataloged: "upload_mechanics",
  },
  "GET /v1/files/:workspaceId/mbox/:fieldId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/files/mailbox.ts",
    exportName: "mailboxPreviewEndpoint",
    uncataloged: "upload_mechanics",
  },
  // The files of a part that is itself a container, such as an email in an
  // archive; each opens through the part link above.
  "GET /v1/files/:workspaceId/parts/:fieldId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/files/part-list.ts",
    exportName: "readFilePartListEndpoint",
    uncataloged: "upload_mechanics",
  },
  "GET /v1/files/:workspaceId/cades/:fieldId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/files/cades.ts",
    exportName: "cadesPreviewEndpoint",
    uncataloged: "upload_mechanics",
  },
  "GET /v1/files/:workspaceId/signed-dossier/:fieldId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/files/signed-dossier.ts",
    exportName: "signedDossierPreviewEndpoint",
    uncataloged: "upload_mechanics",
  },
  "GET /v1/files/:workspaceId/signature/:fieldId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/files/signature.ts",
    exportName: "signaturePreviewEndpoint",
    uncataloged: "upload_mechanics",
  },
  "GET /v1/files/:workspaceId/e-invoice/:fieldId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/files/e-invoice.ts",
    exportName: "eInvoicePreviewEndpoint",
    uncataloged: "upload_mechanics",
    client: "mobile",
  },
  "GET /v1/files/:workspaceId/structured-document/:fieldId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/files/structured-document.ts",
    uncataloged: "upload_mechanics",
    client: "mobile",
  },
  // A part of a file (an email's attachment) saved to a matter is a new
  // document there: it reads one matter's file and writes to another.
  "POST /v1/files/:workspaceId/part/:fieldId/save": {
    scope: "stella:documents_write",
    alsoScope: "stella:read",
    handler: "apps/api/src/handlers/files/part-save.ts",
    uncataloged: "document_processing",
    client: "mobile",
  },
  "GET /v1/files/:workspaceId/data-box/:fieldId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/files/data-box.ts",
    uncataloged: "upload_mechanics",
  },
  "GET /v1/files/:workspaceId/email-reading/:fieldId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/files/email-reading.ts",
    uncataloged: "upload_mechanics",
  },
  "POST /v1/entities/:workspaceId/upload-version": {
    scope: "stella:documents_write",
    handler: "apps/api/src/handlers/entities/versions/upload.ts",
  },
  // Editing a document, as the web does: open takes the document's edit
  // lock and hands back a session token; the checkpoints and the finalize
  // that make the edit a new version authorize themselves with that token,
  // not with this one. Release gives the lock back when nothing changed.
  "POST /v1/entities/:workspaceId/desktop-edit-sessions/open": {
    scope: "stella:documents_write",
    handler: "apps/api/src/handlers/entities/open-desktop-edit-session.ts",
    uncataloged: "session_token_exchange",
  },
  "POST /v1/entities/:workspaceId/desktop-edit-sessions/release": {
    scope: "stella:documents_write",
    handler: "apps/api/src/handlers/entities/release-desktop-edit-lock.ts",
    uncataloged: "session_token_exchange",
  },
  // Whom a comment written in an open document names.
  "POST /v1/entities/:workspaceId/comment-mentions": {
    scope: "stella:documents_write",
    handler: "apps/api/src/handlers/entities/comment-mentions/create.ts",
    uncataloged: "session_token_exchange",
    client: "mobile",
  },
  // The matter's columns, among them the file column a new document's upload
  // names as its `propertyId`.
  "GET /v1/properties/:workspaceId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/properties/list.ts",
  },
  // A new document goes up the way the web sends one: reserve a presigned
  // storage URL, PUT the bytes there, then finalize (or abort a failed PUT).
  // These routes carry the upload domain's scope; the handlers also spend
  // the consent of each upload's purpose (`authorizeUploadConsent`), so a
  // token creates a document only with `stella:documents_write` and can never
  // install a skill.
  "POST /v1/uploads/:workspaceId/presign": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/uploads/create.ts",
  },
  "POST /v1/uploads/:workspaceId/:uploadId/finalize": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/uploads/update.ts",
  },
  "POST /v1/uploads/:workspaceId/:uploadId/abort": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/uploads/delete.ts",
  },
  "GET /v1/chat/threads": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/threads/list.ts",
  },
  // The reader's own marks on a chat in the chats list.
  "PATCH /v1/chat/threads/:threadId/read-state": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/threads/read-state/update.ts",
  },
  "PATCH /v1/chat/threads/:threadId/pin-state": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/threads/pin-state/update.ts",
  },
  "GET /v1/chat/threads/:threadId/messages": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/messages/list.ts",
  },
  "GET /v1/chat/threads/:threadId/messages/older": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/older-messages/list.ts",
  },
  // What a coding agent's step on the person's computer produced, as stella
  // stores it with the conversation, and a chat file such as the image a
  // step viewed. Both read only the caller's own threads: the step's row
  // joins its thread, the file its thread and owner.
  "GET /v1/chat/threads/:threadId/local-run-steps/:callId/content": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/local-run-step-content.ts",
    uncataloged: "chat_thread_ui",
  },
  // What a waiting connector call will send, as the approval card shows it.
  "GET /v1/chat/threads/:threadId/waiting-calls/:toolCallId/input": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/waiting-call-input.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "GET /v1/user-files/:fileId/content": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/user-files/read-content.ts",
    uncataloged: "upload_mechanics",
  },
  // The preview the server made of a sent chat file, which the phone shows
  // in place of the file's chip; read under the same checks as its content.
  "GET /v1/user-files/:fileId/thumbnail": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/user-files/read-thumbnail.ts",
    uncataloged: "upload_mechanics",
  },
  // A message goes up with the files attached to it, as the web sends them:
  // each file rides in the message as a data URL part, and the handler scans
  // and stores it (`uploadMessageFiles`) under the thread, matter and
  // membership checks a browser session gets. Attaching opens no route of
  // its own.
  "POST /v1/chat": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/send-message.ts",
    uncataloged: "realtime_stream",
  },
  // What the agent left running on the member's computer, and its stop. The
  // stop is only for the mobile app's token, as the answer to a request is.
  "GET /v1/chat/threads/:threadId/background-tasks": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/threads/background-tasks.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "POST /v1/chat/threads/:threadId/background-tasks/stop": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/threads/stop-background-tasks.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "GET /v1/chat/threads/:threadId/turns/:turnId/resume": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/turns/resume.ts",
    exportName: "probeChatTurn",
    uncataloged: "realtime_stream",
  },
  "GET /v1/chat/threads/:threadId/turns/:turnId/join": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/turns/resume.ts",
    exportName: "joinChatTurn",
    uncataloged: "realtime_stream",
  },
  "POST /v1/chat/threads/:threadId/turns/:turnId/cancel": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/turns/cancel.ts",
    uncataloged: "realtime_stream",
  },
  "POST /v1/chat/threads/:threadId/turns/:turnId/steer": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/turns/steer.ts",
    uncataloged: "realtime_stream",
  },
  // What the member's own computer asks them is answered only by the phone
  // app's token: the Outlook add-in also holds the chat scope, and allowing
  // a step on the member's computer is not part of what it does.
  "POST /v1/chat/threads/:threadId/turns/:turnId/requests/:requestId/answer": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/turns/answer-request.ts",
    uncataloged: "realtime_stream",
    client: "mobile",
  },
  // Editing a chat from one of the person's own messages: what the edit does
  // on their computer, and the undo of the file changes made there since,
  // which the edit may ask first. Both open only the caller's own message.
  // Only the phone app's token opens them: the Outlook add-in also holds the
  // chat scope, and putting a folder on the member's computer back is not
  // part of what it does.
  "GET /v1/chat/threads/:threadId/messages/:messageId/local-files/undo": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/messages/local-files-undo.ts",
    exportName: "readLocalFilesUndo",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "POST /v1/chat/threads/:threadId/messages/:messageId/local-files/undo": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/messages/local-files-undo.ts",
    exportName: "undoLocalFiles",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  // Who reads a chat, a comment that shares it with those it names, and a
  // copy of a chat shared with the person. Only its owner shares a chat.
  "POST /v1/chat/threads/:threadId/shares/messages/:messageId/comments": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/comments/create-sharing.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "GET /v1/chat/threads/:threadId/shares": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/thread-shares/list.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "POST /v1/chat/threads/:threadId/shares": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/thread-shares/share.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "PATCH /v1/chat/threads/:threadId/shares/members/:userId": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/thread-shares/role.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "DELETE /v1/chat/threads/:threadId/shares/members/:userId": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/thread-shares/remove.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "PUT /v1/chat/threads/:threadId/shares/matter": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/thread-shares/matter-share-set.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "DELETE /v1/chat/threads/:threadId/shares/matter": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/thread-shares/matter-share-remove.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "DELETE /v1/chat/threads/:threadId/shares/me": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/thread-shares/leave.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "POST /v1/chat/threads/:threadId/fork": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/fork/create.ts",
    client: "mobile",
  },
  // Messages waiting for the turn ahead of them, sent as the person's own.
  "GET /v1/chat/threads/:threadId/queue": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/queue/read.ts",
    uncataloged: "assistant_chat",
    client: "mobile",
  },
  "POST /v1/chat/threads/:threadId/queue": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/queue/enqueue.ts",
    uncataloged: "assistant_chat",
    client: "mobile",
  },
  "PUT /v1/chat/threads/:threadId/queue/hold": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/queue/pause.ts",
    uncataloged: "assistant_chat",
    client: "mobile",
  },
  "DELETE /v1/chat/threads/:threadId/queue/hold": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/queue/resume.ts",
    uncataloged: "assistant_chat",
    client: "mobile",
  },
  "GET /v1/chat/threads/:threadId/queue/:messageId": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/queue/read-message.ts",
    uncataloged: "assistant_chat",
    client: "mobile",
  },
  "DELETE /v1/chat/threads/:threadId/queue/:messageId": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/queue/cancel.ts",
    uncataloged: "assistant_chat",
    client: "mobile",
  },
  "POST /v1/chat/threads/:threadId/queue/:messageId/move": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/queue/move.ts",
    uncataloged: "assistant_chat",
    client: "mobile",
  },
  "POST /v1/chat/threads/:threadId/queue/:messageId/send-now": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/queue/send-now.ts",
    uncataloged: "assistant_chat",
    client: "mobile",
  },
  // A reminder for when a used-up limit resets.
  "GET /v1/chat/threads/:threadId/limit-reminder": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/limit-reminder/get.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "PUT /v1/chat/threads/:threadId/limit-reminder": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/limit-reminder/set.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "DELETE /v1/chat/threads/:threadId/limit-reminder": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/limit-reminder/cancel.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  // A chat's file saved to a matter is a new document there.
  "GET /v1/chat/threads/:threadId/file-documents": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/file-documents/list.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "POST /v1/chat/threads/:threadId/files/:fileId/document": {
    scope: "stella:documents_write",
    alsoScope: "stella:chat",
    handler: "apps/api/src/handlers/chat/file-documents/create.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  // The member's own computers and what a chat turn can run on there. Linking
  // a computer's folder to a chat stays closed.
  "GET /v1/chat/local-runners": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/local-runners.ts",
    uncataloged: "assistant_chat",
    client: "mobile",
  },
  // What people say about a chat's answers, and whom a comment can name.
  // Each handler reads the chat as its caller may.
  "GET /v1/chat/threads/:threadId/people": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/comments/people.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "GET /v1/chat/threads/:threadId/comments": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/comments/list.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "POST /v1/chat/threads/:threadId/messages/:messageId/comments": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/comments/create.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "PATCH /v1/chat/threads/:threadId/comments/:commentId": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/comments/update.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  "DELETE /v1/chat/threads/:threadId/comments/:commentId": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/comments/delete.ts",
    uncataloged: "chat_thread_ui",
    client: "mobile",
  },
  // Which chats are working or waiting on the person, for the chats list.
  "GET /v1/chat/runs/active": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/runs/list.ts",
    uncataloged: "chat_thread_ui",
  },
  // A standing approval given from an approval in a conversation: "Allow in
  // this conversation" or "Always allow" for one tool, as the web's
  // approval card stores it.
  "POST /v1/chat/tool-grants": {
    scope: "stella:chat",
    handler: "apps/api/src/handlers/chat/tool-grants/create.ts",
    uncataloged: "chat_thread_ui",
  },
  // The person's own notifications, and marking them read.
  "GET /v1/notifications": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/notifications/list.ts",
    client: "mobile",
  },
  "PATCH /v1/notifications/:notificationId/read": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/notifications/read-state/update.ts",
    client: "mobile",
  },
  "POST /v1/notifications/read-all": {
    scope: "stella:matters_write",
    handler: "apps/api/src/handlers/notifications/read-all.ts",
    uncataloged: "native_tool_ui",
    client: "mobile",
  },
  // The person's event stream. Its events carry no content (notifications
  // changed, chat runs changed, a resource set changed); the app re-reads
  // through the routes above. It carries more than chat, so it takes the
  // read scope.
  "GET /v1/notifications/events": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/notifications/events.ts",
    uncataloged: "plumbing",
  },
  // The caller's own timers. The organization-wide admin timer routes stay
  // closed to access tokens.
  "GET /v1/time-timers": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/time-timers/list.ts",
  },
  "POST /v1/time-timers/start": {
    scope: "stella:billing_write",
    handler: "apps/api/src/handlers/time-timers/start.ts",
  },
  // One tap pauses, resumes or starts, whichever the person's timers call for.
  "POST /v1/time-timers/quick": {
    scope: "stella:billing_write",
    handler: "apps/api/src/handlers/time-timers/quick.ts",
    uncataloged: "native_device",
    client: "mobile",
  },
  "POST /v1/time-timers/:id/pause": {
    scope: "stella:billing_write",
    handler: "apps/api/src/handlers/time-timers/pause.ts",
  },
  "POST /v1/time-timers/:id/resume": {
    scope: "stella:billing_write",
    handler: "apps/api/src/handlers/time-timers/resume.ts",
  },
  "PATCH /v1/time-timers/:id": {
    scope: "stella:billing_write",
    handler: "apps/api/src/handlers/time-timers/update.ts",
  },
  "POST /v1/time-timers/:id/confirm": {
    scope: "stella:billing_write",
    handler: "apps/api/src/handlers/time-timers/confirm.ts",
  },
  "DELETE /v1/time-timers/:id": {
    scope: "stella:billing_write",
    handler: "apps/api/src/handlers/time-timers/discard.ts",
  },
  // Search reads only the matters the caller can open, as a browser session's
  // search does. The AI refine, summary and preview routes stay closed.
  "POST /v1/search": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/search/results/list.ts",
  },
  "POST /v1/search/facets": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/search/facets/list.ts",
    uncataloged: "search_ui",
  },
  // The caller's own recent searches, read only. Recording, clearing and
  // deleting entries carry `stella:knowledge_write`, which this resource does
  // not grant, so those routes stay closed.
  "GET /v1/search-history": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/search-history/list.ts",
  },
  // The device the app runs on, for push alerts. Registering touches only
  // the person's own device rows and changes nothing they work on, so it
  // needs no write scope; the handlers are internal to agents.
  "PUT /v1/me/push-devices": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/me/push-devices/register.ts",
    uncataloged: "native_device",
  },
  "DELETE /v1/me/push-devices/:token": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/me/push-devices/unregister.ts",
    uncataloged: "native_device",
  },
  // How each kind of notification reaches the person, set in the phone app's
  // settings. Only the person's own preferences; an agent never sets how a
  // person is reached, so the handlers stay internal and the routes open for
  // the phone app's token alone.
  "GET /v1/me/notification-preferences": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/me/notification-preferences/get.ts",
    uncataloged: "auth_plumbing",
    client: "mobile",
  },
  "PATCH /v1/me/notification-preferences": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/me/notification-preferences/update.ts",
    uncataloged: "auth_plumbing",
    client: "mobile",
  },
  // Whether the person's own computer writes law change suggestions, and
  // stopping one, in the phone app's settings. Only the person answers, so the
  // handlers stay internal and the routes open for the phone app's token alone.
  "GET /v1/organization-settings/my-law-suggestions": {
    scope: "stella:read",
    handler:
      "apps/api/src/handlers/organization-settings/my-law-suggestions/get.ts",
    uncataloged: "agent_autonomy_ceiling",
    client: "mobile",
  },
  "POST /v1/organization-settings/my-law-suggestions": {
    scope: "stella:chat",
    handler:
      "apps/api/src/handlers/organization-settings/my-law-suggestions/update.ts",
    uncataloged: "agent_autonomy_ceiling",
    client: "mobile",
  },
  "POST /v1/organization-settings/my-law-suggestions/stop": {
    scope: "stella:chat",
    handler:
      "apps/api/src/handlers/organization-settings/my-law-suggestions/stop/create.ts",
    uncataloged: "agent_autonomy_ceiling",
    client: "mobile",
  },
  // The phone that shows the person's timer on its Lock Screen: the same
  // reasoning, for the person's own phone rows.
  "PUT /v1/me/timer-activity-devices/:deviceId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/me/timer-activity-devices/register.ts",
    uncataloged: "native_device",
  },
  "DELETE /v1/me/timer-activity-devices/:deviceId": {
    scope: "stella:read",
    handler: "apps/api/src/handlers/me/timer-activity-devices/unregister.ts",
    uncataloged: "native_device",
  },
} as const;

const ROUTE_SCOPES: ReadonlyMap<string, ApiOAuthResourceScope> = new Map(
  Object.entries(API_OAUTH_ROUTES).map(([key, { scope }]) => [key, scope]),
);

/** What a route needs besides its scope, where it reads one domain for another. */
const ROUTE_SECOND_SCOPES: ReadonlyMap<string, ApiOAuthResourceScope> = new Map(
  Object.entries(API_OAUTH_ROUTES).flatMap(([key, entry]) =>
    "alsoScope" in entry ? [[key, entry.alsoScope] as const] : [],
  ),
);

const ROUTE_CLIENTS: ReadonlyMap<string, ApiTokenClient> = new Map(
  Object.entries(API_OAUTH_ROUTES).flatMap(([key, entry]) =>
    "client" in entry ? [[key, entry.client] as const] : [],
  ),
);

export class ApiAccessTokenError extends TaggedError("ApiAccessTokenError")<{
  message: string;
  /** `rejected` is the caller's token (401); `unavailable` is ours (retryable 5xx). */
  reason: "rejected" | "unavailable";
  cause?: unknown;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

/**
 * One of stella's own apps called a route its token does not open, so a
 * feature it shows cannot work: the route is missing from `API_OAUTH_ROUTES`,
 * or the app should not offer it.
 */
export class NativeAppRouteClosedError extends TaggedError(
  "NativeAppRouteClosedError",
)<{
  message: string;
}> {}

export type ApiAccessTokenSession = {
  readonly credential: AdmittedOAuthCredential;
  readonly userId: string;
  readonly organizationId: string;
  /** The membership the token was issued under; a later membership does not inherit it. */
  readonly memberId: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
};

/** Three base64url segments: what a JWT looks like and a signed session token never does. */
const JWT_SHAPE = /^[\w-]+\.[\w-]+\.[\w-]+$/u;

/**
 * The bearer of a request when it is a JWT. A signed session token
 * (`token.signature`) is left to the session path, so each credential takes
 * exactly one verification path and a failure on it is final.
 */
export const readAccessTokenBearer = (headers: Headers): string | undefined => {
  const authorization = headers.get("authorization");
  const match = authorization?.match(/^Bearer\s+(\S+)$/iu);
  const token = match?.[1];
  return token !== undefined && JWT_SHAPE.test(token) ? token : undefined;
};

const nonEmpty = v.pipe(v.string(), v.minLength(1));

/**
 * The claims an API token must carry. The provider mints `org_id` and
 * `member_id` for every user grant; `client_id` names the app. Agent-run and
 * service-client tokens are MCP credentials and are refused outright.
 */
const apiAccessTokenClaimsSchema = v.looseObject({
  sub: nonEmpty,
  org_id: nonEmpty,
  member_id: nonEmpty,
  client_id: v.optional(nonEmpty),
  azp: v.optional(nonEmpty),
  scope: v.optional(v.string()),
  purpose: v.optional(v.never()),
  run_id: v.optional(v.never()),
});

const readClaims = (
  payload: JWTPayload,
): Result<Omit<ApiAccessTokenSession, "credential">, ApiAccessTokenError> => {
  if (payload[SERVICE_CLIENT_PRINCIPAL_CLAIM] === SERVICE_CLIENT_PRINCIPAL) {
    return Result.err(
      new ApiAccessTokenError({
        message: "A user token is required",
        reason: "rejected",
      }),
    );
  }
  const parsed = v.safeParse(apiAccessTokenClaimsSchema, payload);
  const clientId = parsed.success
    ? (parsed.output.client_id ?? parsed.output.azp)
    : undefined;
  if (!parsed.success || clientId === undefined) {
    return Result.err(
      new ApiAccessTokenError({
        message: "The token is not an API access token",
        reason: "rejected",
      }),
    );
  }
  return Result.ok({
    userId: parsed.output.sub,
    organizationId: parsed.output.org_id,
    memberId: parsed.output.member_id,
    clientId,
    scopes: (parsed.output.scope ?? "").split(" ").filter(Boolean),
  });
};

export const authenticateApiAccessToken = async (
  token: string,
  {
    reviewAccount,
    authServer,
    verifyToken,
    admissionOptions,
  }: {
    readonly reviewAccount: Pick<ReviewAccountConfig, "organizationId">;
    /** The auth module calls this one, so it supplies itself. */
    readonly authServer: () => TokenIssuer;
    readonly verifyToken?: VerifyBearerToken | undefined;
    readonly admissionOptions?: Parameters<
      typeof verifyOAuthToken
    >[1]["admissionOptions"];
  },
): Promise<Result<ApiAccessTokenSession, ApiAccessTokenError>> => {
  const verified = await verifyOAuthToken(token, {
    verifyOptions: {
      audience: getApiOAuthResourceIdentifier(),
      issuer: getAuthIssuerUrl(),
    },
    authServer,
    verifyToken,
    admissionOptions,
  });
  if (verified.isErr()) {
    return Result.err(
      new ApiAccessTokenError({
        message: verified.error.message,
        reason:
          verified.error instanceof McpTokenVerificationError
            ? "unavailable"
            : "rejected",
        cause: verified.error,
      }),
    );
  }
  if (
    verified.value.type !== "user" ||
    verified.value.session.credential?.type !== "oauth_client"
  ) {
    return Result.err(
      new ApiAccessTokenError({
        message: "A user token is required",
        reason: "rejected",
      }),
    );
  }
  const credential = verified.value.session.credential;
  return readClaims(verified.value.payload).map((session) => ({
    ...narrowReviewOrganizationScopes(
      { ...session, scopes: [...session.scopes] },
      reviewAccount,
    ),
    credential,
  }));
};

export type ApiRouteAdmission =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly reason: "route" | "scope" | "client" };

/**
 * Whether an API token may open this route: the route must be listed, the
 * token must carry the scope it requires, and a route bound to one app opens
 * only for that app's token (`client`; absent, the token is no app's that a
 * route is bound to). Anything unlisted is refused, which is what keeps the
 * token's reach equal to this table.
 */
export const admitApiAccessTokenRoute = ({
  client,
  method,
  route,
  scopes,
}: {
  /** The app the token was issued to, when it is one a route is bound to. */
  readonly client?: ApiTokenClient | undefined;
  readonly method: string;
  /** Absent when no route matched, which no token opens. */
  readonly route: string | undefined;
  readonly scopes: readonly string[];
}): ApiRouteAdmission => {
  const key = `${method} ${route ?? ""}`;
  const required = route === undefined ? undefined : ROUTE_SCOPES.get(key);
  if (required === undefined) {
    return { admitted: false, reason: "route" };
  }
  const only = ROUTE_CLIENTS.get(key);
  if (only !== undefined && client !== only) {
    return { admitted: false, reason: "client" };
  }
  const also = ROUTE_SECOND_SCOPES.get(key);
  return scopes.includes(required) &&
    (also === undefined || scopes.includes(also))
    ? { admitted: true }
    : { admitted: false, reason: "scope" };
};
