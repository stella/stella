import { renderToStaticMarkup } from "react-dom/server";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { plugin } from "bun";
import { expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { FormattingProvider } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";
import { resolveActionCapabilities } from "@/lib/organization/feature-access/action-capabilities.logic";
import { ActionCapabilitiesProvider } from "@/lib/organization/feature-access/capability-actions";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceEntity, WorkspaceProperty } from "@/lib/types";
import { TableCellOpen } from "@/routes/_protected.workspaces/$workspaceId/-components/table/table-cell-engagement";

// Match Vite's asset URL transform; no worker or PDF is executed by a cell.
plugin({
  name: "table-column-cells-worker-url",
  setup(build) {
    build.onLoad({ filter: /\?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});
const { PropertyCell } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/table-column-cells");

const entityId = toSafeId<"entity">("synthetic-document");
const fileProperty = toSafeId<"property">("synthetic-file");
const property = {
  id: toSafeId<"property">("synthetic-answer"),
  name: "Counterparty",
  createdAt: "2026-01-01T00:00:00Z",
  workspaceId: toSafeId<"workspace">("synthetic-matter"),
  status: "fresh",
  kinds: null,
  content: { version: 1, type: "text" },
  tool: {
    version: 1,
    type: "ai-model",
    prompt: "Synthetic prompt",
    dependencies: [],
  },
} as const satisfies WorkspaceProperty;
const entity = {
  entityId,
  kind: "document",
  name: "Synthetic document",
  parentId: null,
  createdAt: "2026-01-01T00:00:00Z",
  createdBy: null,
  createdByUserId: null,
  createdByImage: null,
  createdByDeletedAt: null,
  updatedAt: null,
  version: 1,
  currentVersionReference: null,
  status: null,
  priority: null,
  listItemType: "task",
  dueDate: null,
  agendaKind: "task",
  startAt: null,
  endAt: null,
  occurredAt: null,
  remindAt: null,
  allDay: false,
  timeZone: null,
  location: null,
  onlineMeetingUrl: null,
  availability: null,
  sensitivity: null,
  organizer: null,
  attendees: null,
  recurrence: null,
  agendaSource: "manual",
  externalSource: null,
  externalId: null,
  externalChangeKey: null,
  externalICalUid: null,
  readOnly: false,
  sortOrder: null,
  activeEditBy: null,
  fields: {
    [fileProperty]: {
      entityId,
      id: toSafeId<"field">("synthetic-file-field"),
      propertyId: fileProperty,
      content: {
        type: "file",
        version: 1,
        id: "synthetic-file-id",
        fileName: "supplier-agreement.pdf",
        mimeType: "application/pdf",
        sizeBytes: 1,
        sha256Hex: "",
        encrypted: false,
        pdfFileId: null,
      },
    },
    [property.id]: {
      entityId,
      id: toSafeId<"field">("synthetic-answer-field"),
      propertyId: property.id,
      content: { type: "text", value: "Granite Properties", version: 1 },
    },
  },
  cellMetadata: {},
  assignees: [],
} satisfies WorkspaceEntity;

const user = {
  activeOrganizationId: "00000000-0000-7000-8000-00000000ffff",
  id: "00000000-0000-7000-8000-00000000fffe",
  email: "member@example.test",
  image: null,
  name: "Fixture member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const capabilities = resolveActionCapabilities({
  role: "member",
  ai: true,
  deepl: false,
  ocr: undefined,
  desktop: "none",
  settings: undefined,
});

const buttonNames = (open: boolean) =>
  [
    ...renderToStaticMarkup(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <QueryClientProvider client={new QueryClient()}>
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <ActionCapabilitiesProvider value={capabilities}>
                <TableCellOpen value={open}>
                  <PropertyCell entity={entity} property={property} />
                </TableCellOpen>
              </ActionCapabilitiesProvider>
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </QueryClientProvider>
      </IntlProvider>,
    ).matchAll(/<button[^>]*aria-label="([^"]*)"/gu),
  ].map((match) => match[1]);

test("an answer carries its own actions only while its cell is open", () => {
  const actions = [messages.common.preview, messages.common.retry];
  expect(buttonNames(true)).toEqual(expect.arrayContaining(actions));
  for (const action of actions) {
    expect(buttonNames(false)).not.toContain(action);
  }
});
