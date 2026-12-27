import type { AgentHarness } from "@stll/api-contract/agent-harness";

import type { ActionKind } from "@/api/lib/rate-limit/action-kinds";

/**
 * Why an action kind has no desktop path: the only cases a member's
 * coding-agent harness cannot serve.
 *
 * - `audio_input`: the work is speech-to-text over an audio recording.
 * - `no_model`: the kind meters a call that dispatches no model at all.
 */
export const DESKTOP_PATH_NONE_REASONS = ["audio_input", "no_model"] as const;
type DesktopPathNoneReason = (typeof DESKTOP_PATH_NONE_REASONS)[number];

/**
 * How a connected desktop serves an action kind.
 *
 * - `completion`: one non-interactive turn, no tools, structured result.
 * - `agent`: a tool loop (chat, subagents, flows).
 * - `none`: the kind always runs in the cloud, for the stated reason.
 */
export type DesktopPath =
  | { mode: "completion" }
  | { mode: "agent" }
  | { mode: "none"; reason: DesktopPathNoneReason };

const COMPLETION = { mode: "completion" } as const satisfies DesktopPath;
const AGENT = { mode: "agent" } as const satisfies DesktopPath;
const none = (reason: DesktopPathNoneReason) =>
  ({ mode: "none", reason }) as const satisfies DesktopPath;

/**
 * Every action kind's desktop path. Total over `ActionKind`, so a new kind
 * cannot ship without deciding how a member's desktop serves it.
 */
export const ACTION_DESKTOP_PATHS = {
  "billing.activity-drafts": COMPLETION,
  "dictation.transcribe": none("audio_input"),
  "dictation.cleanup": COMPLETION,
  "chat.send": AGENT,
  "chat.generate-thread-title": COMPLETION,
  "chat.improve-prompt": COMPLETION,
  "chat.table-chart": COMPLETION,
  "chat.span-edit": COMPLETION,
  "chat.suggest-thread-title": COMPLETION,
  "chat.suggested-prompts": COMPLETION,
  "chat.thread-recap": COMPLETION,
  "chat.background": COMPLETION,
  "workflow.start": COMPLETION,
  "flow.start": COMPLETION,
  "workflow.background": COMPLETION,
  "flow.background": COMPLETION,
  "editor.autocomplete": COMPLETION,
  "contacts.extract-power-of-attorney": COMPLETION,
  "library.read-title-page": COMPLETION,
  "clauses.rewrite": COMPLETION,
  "templates.prefill": COMPLETION,
  "templates.suggest-fields": COMPLETION,
  "templates.fill": COMPLETION,
  "skills.rewrite-resource": COMPLETION,
  "skills.generate-draft": COMPLETION,
  "skills.draft-from-chat": COMPLETION,
  "skills.propose-from-comments": COMPLETION,
  "skills.suggest-improvements": COMPLETION,
  "skills.suggest-law-change": COMPLETION,
  "time-entries.polish-narrative": COMPLETION,
  "entities.suggest-placements": COMPLETION,
  "versions.summarize": COMPLETION,
  "properties.suggest-prompt": COMPLETION,
  "properties.preview": COMPLETION,
  "cells.translate": COMPLETION,
  "search.refine": COMPLETION,
  "search.summarize": COMPLETION,
  "email.summarize": COMPLETION,
  "email.draft-reply": COMPLETION,
  "email.ask": COMPLETION,
  "playbooks.derive-ask": COMPLETION,
  "case-law.analysis": COMPLETION,
  "case-law.search-refine": COMPLETION,
  "case-law.search-expand": COMPLETION,
  "case-law.research-answers": COMPLETION,
  "documents.bounding-boxes": COMPLETION,
  "documents.describe": COMPLETION,
  "documents.scan-deadlines": COMPLETION,
  "documents.suggest-name": COMPLETION,
  "skill-blind-tests.start": COMPLETION,
  "skill-blind-tests.background": COMPLETION,
  "document-reviews.parties": COMPLETION,
  "document-reviews.propose-positions": COMPLETION,
  "document-reviews.start": COMPLETION,
  "document-reviews.background": COMPLETION,
  "document-translation.start": COMPLETION,
  "document-translation.background": COMPLETION,
  "recording-transcription.start": none("audio_input"),
  "recording-transcription.background": none("audio_input"),
  "bilingual.prepare": COMPLETION,
  "bilingual.start": COMPLETION,
  "bilingual.background": COMPLETION,
  "list-verification.start": COMPLETION,
  "list-verification.background": COMPLETION,
  "list-verification.recheck": COMPLETION,
  "list-fact-extraction.start": COMPLETION,
  "list-fact-extraction.background": COMPLETION,
  "report-export.start": COMPLETION,
  "report-export.background": COMPLETION,
  "sharepoint-write.background": none("no_model"),
  "mcp.services/call": none("no_model"),
  "mcp.data/call": none("no_model"),
} as const satisfies Record<ActionKind, DesktopPath>;

/**
 * Why an action that could run on the member's desktop ran in the cloud.
 *
 * - `no_desktop_path`: the kind's desktop path is `none`.
 * - `no_acting_member`: background work with no member who triggered it.
 * - `member_chose_cloud`: the member's Run-on choice is the cloud.
 * - `organization_disallows`: the organization does not allow desktop runs.
 * - `member_disallows`: the member has agents on their computer turned off.
 * - `desktop_not_connected`: no desktop of the member is connected.
 * - `harness_unavailable`: no ready harness reported the needed capability.
 * - `desktop_busy`: every action slot on the desktop was taken.
 * - `harness_limited`: the harness reported its usage limit.
 * - `desktop_refused`: the desktop refused or did not accept the run in time.
 * - `invalid_result`: the desktop's result failed validation after a retry.
 */
const AI_EXECUTION_FALLBACK_REASONS = [
  "no_desktop_path",
  "no_acting_member",
  "member_chose_cloud",
  "organization_disallows",
  "member_disallows",
  "desktop_not_connected",
  "harness_unavailable",
  "desktop_busy",
  "harness_limited",
  "desktop_refused",
  "invalid_result",
] as const;
type AIExecutionFallbackReason = (typeof AI_EXECUTION_FALLBACK_REASONS)[number];

/**
 * The record of where one AI action ran, kept beside its result so the
 * executor is provable afterwards. A desktop run names the desktop, the
 * harness and the runner run that served it; a cloud run names why it did not
 * run on the desktop. Read by the AI action owner. @public
 */
export type AIExecutionRecord =
  | {
      target: "desktop";
      actionKind: ActionKind;
      harness: AgentHarness;
      model: string;
      desktopId: string;
      runId: string;
    }
  | {
      target: "cloud";
      actionKind: ActionKind;
      model: string;
      fallbackReason: AIExecutionFallbackReason;
    };
