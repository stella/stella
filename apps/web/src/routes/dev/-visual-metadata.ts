import { CHAT_ANSWER_EDIT_STATES } from "@stll/api-contract/chat-message-revisions";

export type VisualLayout =
  | "plain"
  | "control-sizes"
  | "inspector-pane"
  | "provision-header"
  | "workspace-table";

type VisualEntry = {
  layout: VisualLayout;
  label: string;
};

export const playbookEditorFixtures = {
  rejected: "00000000-0000-4000-8000-000000000601",
  editing: "00000000-0000-4000-8000-000000000602",
  parked: "00000000-0000-4000-8000-000000000603",
} as const;

export const answerEditStates = CHAT_ANSWER_EDIT_STATES;

export const playbookEditorStates = Object.keys(playbookEditorFixtures);

/** Composer states with a reference chip, each in a 300px-wide composer,
 * keyed to the composer variant they render. */
export const composerReferenceVariants = {
  "compact-long": "compact",
  "large-long": "large",
  "compact-short": "compact",
  "compact-token": "compact",
  "compact-draft": "compact",
} as const;

export const composerReferenceStates = Object.keys(composerReferenceVariants);

/** Button label benches, each a narrow card that stacks its content at the
 * start, so only the button can keep its label inside, keyed to what the
 * label does there: cut to one line, or wrap onto several. */
export const buttonLabelBenches = {
  "outline-label": "cut",
  "icon-label": "cut",
  "popover-trigger": "cut",
  "wrap-layout": "wrap",
} as const;

/** Sortable table head benches, each a table wide enough for its labels,
 * keyed to what sets the head apart. */
export const sortableHeadBenches = {
  "empty-body": "no rows, only the full-width empty row",
  "with-rows": "rows under the heads",
  "end-aligned": "a numeric column, its arrow before the label",
  face: "the loading face of the heads",
} as const;

/** Menu benches, each differing from `plain` in one thing, keyed to what it
 * isolates of a menu's commits. */
export const menuCommitBenches = {
  primitive: "the menu primitive alone",
  plain: "the shared menu",
  tooltip: "a tooltip on the trigger",
  "tooltip-quiet-on-focus": "a tooltip on the trigger that focus does not open",
  radio: "radio rows",
  many: "twenty-four rows",
} as const;

/** Render loops kept on purpose, for the storm watch's own browser test. */
export const stormWatchBenches = {
  "frame-loop": "a component that re-renders itself every animation frame",
  "slow-loop": "a component that re-renders itself every 120 ms",
} as const;

// Browser tests share the fixture census without importing the app graph.
export const visualRegistry = {
  "anonymized-export": {
    label: "Anonymized export page choices",
    layout: "plain",
  },
  "appeal-reviews": {
    label: "Synthetic appeal review evidence",
    layout: "plain",
  },
  "kept-document": {
    label: "Shared document kept with unsent text",
    layout: "plain",
  },
  "mcp-reconnect": { label: "MCP reconnect notice", layout: "plain" },
  "organization-letterhead": {
    label: "Organization letterhead before and after setup",
    layout: "plain",
  },
  "notification-panel": { label: "Notification panel", layout: "plain" },
  "task-metadata": { label: "Task metadata alignment", layout: "plain" },
  "column-composer": { label: "Column composer alignment", layout: "plain" },
  "handoff-confirmation": {
    label: "Connector sign-in confirmation",
    layout: "plain",
  },
  "invoice-instructions": {
    label: "Payment method on a saved invoice draft",
    layout: "plain",
  },
  "invoice-xml-review": {
    label: "Invoices from two sellers",
    layout: "plain",
  },
  "invoice-removal": { label: "Invoice delete and correct", layout: "plain" },
  "table-chart": { label: "Answer tables", layout: "plain" },
  "oauth-consent": { label: "OAuth consent", layout: "plain" },
  "outcome-screen": { label: "Outcome screens", layout: "plain" },
  "page-crop": { label: "PDF page crop", layout: "plain" },
  "pdf-fit-width": { label: "PDF pages fitted to width", layout: "plain" },
  "upload-rejections": { label: "Upload rejection reasons", layout: "plain" },
  "document-naming": { label: "Document name pattern field", layout: "plain" },
  "chat-long-paste": { label: "Chat long paste", layout: "plain" },
  "chat-permissions": { label: "Chat permissions", layout: "plain" },
  "chat-composer-reference": {
    label: "Chat composer references",
    layout: "plain",
  },
  "chat-status": { label: "Chat status motion", layout: "plain" },
  "chat-citation-chips": { label: "Chat citation chips", layout: "plain" },
  "button-label": { label: "Button labels", layout: "plain" },
  "duration-input": { label: "Duration field languages", layout: "plain" },
  "decision-button": { label: "Approval decisions", layout: "plain" },
  "entry-row": { label: "Recorded work", layout: "plain" },
  "sortable-head": { label: "Sortable table heads", layout: "plain" },
  "menu-commits": { label: "Menu commits", layout: "plain" },
  "storm-watch": { label: "Storm watch loops", layout: "plain" },
  "chat-continuation-error": {
    label: "Chat continuation recovery",
    layout: "plain",
  },
  "chat-citations": { label: "Chat case-law citations", layout: "plain" },
  "chat-statute-citations": {
    label: "Chat statute citations",
    layout: "plain",
  },
  "chat-answer-footer": { label: "Chat answer footer", layout: "plain" },
  "chat-answered-version": {
    label: "Chat answer from an earlier version",
    layout: "plain",
  },
  "chat-version-change": {
    label: "Chat that goes on with a newer version",
    layout: "plain",
  },
  "chat-matter-reads": { label: "Chat matter reads", layout: "plain" },
  "chat-answer-typography": {
    label: "Chat answer typography",
    layout: "plain",
  },
  "chat-wide-blocks": { label: "Chat wide answer blocks", layout: "plain" },
  "chat-link-icons": { label: "Chat link icons", layout: "plain" },
  "chat-follow-ups": { label: "Chat follow-ups", layout: "plain" },
  "ask-user": { label: "Ask-user questions", layout: "plain" },
  "case-law-text-availability": {
    label: "Case-law text availability",
    layout: "plain",
  },
  "hungarian-decision": { label: "Hungarian decision", layout: "plain" },
  "reader-answers": { label: "Reader anchored answers", layout: "plain" },
  "reader-tables": { label: "Reader tables", layout: "plain" },
  "reader-selection": { label: "Reader selection toolbar", layout: "plain" },
  "answer-edit": { label: "Chat answer edits", layout: "plain" },
  ui: { label: "UI components", layout: "plain" },
  "control-sizes": { label: "Control sizes", layout: "control-sizes" },
  "library-contributors": {
    label: "Library people, citation style and selection bars",
    layout: "plain",
  },
  "inspector-pane": { label: "Inspector pane", layout: "inspector-pane" },
  "inspector-phone-header": {
    label: "Inspector phone header",
    layout: "plain",
  },
  "task-add-menu": { label: "Task add menu", layout: "plain" },
  "playbook-editor": { label: "Playbook editor lifecycle", layout: "plain" },
  "provision-header": { label: "Provision header", layout: "provision-header" },
  "shell-pending": { label: "Shell pending", layout: "plain" },
  "workspace-table": { label: "Workspace table", layout: "workspace-table" },
  "public-law-toolbar": { label: "Public law toolbar", layout: "plain" },
  "chat-history-decision": { label: "Chat history decision", layout: "plain" },
  "empty-screens": { label: "Pages before the first entry", layout: "plain" },
  "browser-extension-chip": {
    label: "Browser extension chip",
    layout: "plain",
  },
} as const satisfies Record<string, VisualEntry>;

export type VisualName = keyof typeof visualRegistry;

export const isVisualName = (input: unknown): input is VisualName =>
  typeof input === "string" && Object.hasOwn(visualRegistry, input);

export const resolveVisualName = (visual: unknown): VisualName =>
  isVisualName(visual) ? visual : "ui";
