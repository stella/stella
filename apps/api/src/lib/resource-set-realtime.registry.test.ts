import { describe, expect, test } from "bun:test";

import { RESOURCE_TYPE } from "@stll/api-contract";

import createClientInvoice from "@/api/handlers/client-invoices/create";
import bulkDeleteContacts from "@/api/handlers/contacts/bulk/delete";
import deleteContact from "@/api/handlers/contacts/delete";
import createInvoice from "@/api/handlers/invoices/create";
import deleteInvoice from "@/api/handlers/invoices/delete";
import addInvoiceEntries from "@/api/handlers/invoices/entries/add";
import removeInvoiceEntries from "@/api/handlers/invoices/entries/remove";
import createInvoiceLine from "@/api/handlers/invoices/lines/create";
import deleteInvoiceLine from "@/api/handlers/invoices/lines/delete";
import transitionInvoice from "@/api/handlers/invoices/transition";
import { parseCatalog } from "@/api/mcp/capability-tools";
import { CAPABILITY_DISPATCH } from "@/api/mcp/generated/capability-dispatch";
import { repositoryCapabilityCatalog } from "@/api/tests/helpers/repository-capability-catalog";

// Every write capability states what it announces to open tabs (`realtime` on
// its handler config): a resource set, or `noResourceSetUpdates(reason)`. The
// safe-handler wrapper broadcasts the declaration for REST and
// `invoke_capability` alike (see `resource-set-realtime.test.ts` and
// `resource-set-realtime.db.test.ts`), so a declaration is all a handler needs,
// and a new write handler cannot ship without deciding.
//
// Write capabilities that predate the declaration and have not been classified
// yet. This list only shrinks: a capability that gains a declaration must
// leave it (the stale-entry test below), and nothing new may join it (the
// `unclassified-realtime-write-capabilities` metric in scripts/ratchet.ts
// fails `ratchet --check` when the list grows against the merge base).
const UNCLASSIFIED_WRITE_CAPABILITIES: readonly string[] = [
  "case-law.analysis.generate",
  "case-law.matter-links.batch.create",
  "case-law.matter-links.create",
  "case-law.matter-links.delete",
  "chat.export.create",
  "chat.threads.delete",
  "chat.threads.rename",
  "chat.threads.update",
  "entities.ocr.create",
  "entities.placements.suggest",
  "entities.versions.delete",
  "entities.versions.restore",
  "entities.versions.summarize",
  "entity-views.create",
  "entity-views.delete",
  "entity-views.reorder",
  "entity-views.update",
  "flows.create",
  "flows.delete",
  "flows.update",
  "legal-reader.annotations.create",
  "legal-reader.annotations.delete",
  "legal-reader.annotations.update",
  "lists.verifications.claim-rechecks.bulk.create",
  "lists.verifications.create",
  "matters.cells.retry",
  "matters.workflow.start",
  "organization-settings.correspondence.allowed-senders.create",
  "organization-settings.correspondence.allowed-senders.delete",
  "organization-settings.correspondence.allowed-senders.list",
  "organization-settings.correspondence.allowed-senders.scope.add",
  "organization-settings.correspondence.allowed-senders.scope.remove",
  "playbooks.approve",
  "playbooks.create",
  "playbooks.delete",
  "playbooks.from-run.create",
  "playbooks.from-starter.create",
  "playbooks.update",
  "playbooks.versions.restore",
  "properties.preview",
  "properties.prompt.suggest",
  "reports.builtins.clone",
  "reports.exports.get",
  "reports.views.export",
  "signals.acceptances.create",
  "signals.assignments.create",
  "signals.dismissals.create",
  "signals.requests.create",
  "signals.snoozes.create",
  "skills.discover",
  "skills.drafts.generate",
  "skills.resources.rewrite",
  "template-packs.visibility.update",
  "time-entries.internal.create",
  "time-entries.me.daily-target.update",
  "time-entries.members.daily-target.update",
  "uploads.create",
  "uploads.delete",
  "view-templates.create",
  "view-templates.delete",
  "views.convert",
  "views.create",
  "views.delete",
  "views.reorder",
  "views.update",
];

type Declaration = { scope?: unknown; reason?: unknown } | undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const loadDeclaration = async (id: string): Promise<Declaration | null> => {
  const dispatch:
    | { load: () => Promise<Record<string, unknown>>; exportName?: string }
    | undefined = Reflect.get(CAPABILITY_DISPATCH, id);
  if (dispatch === undefined) {
    return null;
  }
  const loaded = await dispatch.load();
  const endpoint =
    dispatch.exportName === undefined
      ? loaded["default"]
      : loaded[dispatch.exportName];
  if (!isRecord(endpoint) || !isRecord(endpoint["config"])) {
    return null;
  }
  const realtime = endpoint["config"]["realtime"];
  return isRecord(realtime) ? realtime : undefined;
};

const catalog = parseCatalog(repositoryCapabilityCatalog);

const declarations = await Promise.all(
  catalog.map(async (entry) => ({
    entry,
    declaration: await loadDeclaration(entry.id),
  })),
);

describe("realtime declarations on capability handlers", () => {
  test("every capability resolves to a loaded handler config", () => {
    const unresolved = declarations
      .filter(({ declaration }) => declaration === null)
      .map(({ entry }) => entry.id);
    expect(unresolved).toEqual([]);
  });

  test("every write capability declares what it announces", () => {
    const undeclared = declarations
      .filter(
        ({ entry, declaration }) =>
          entry.access === "write" &&
          declaration === undefined &&
          !UNCLASSIFIED_WRITE_CAPABILITIES.includes(entry.id),
      )
      .map(({ entry }) => entry.id);
    expect(undeclared).toEqual([]);
  });

  test("the unclassified list only names undeclared write capabilities", () => {
    const byId = new Map(declarations.map((row) => [row.entry.id, row]));
    const stale = UNCLASSIFIED_WRITE_CAPABILITIES.filter((id) => {
      const row = byId.get(id);
      return row?.entry.access !== "write" || row.declaration !== undefined;
    });
    expect(stale).toEqual([]);
    expect(new Set(UNCLASSIFIED_WRITE_CAPABILITIES).size).toBe(
      UNCLASSIFIED_WRITE_CAPABILITIES.length,
    );
  });

  test("a declaration is one the wrapper can deliver", () => {
    const invalid = declarations.flatMap(({ entry, declaration }) => {
      if (declaration === undefined || declaration === null) {
        return [];
      }
      if (declaration.scope === "none") {
        return typeof declaration.reason === "string" &&
          declaration.reason.trim().length > 0
          ? []
          : [`${entry.id}: "none" needs a reason`];
      }
      // Session, token and public handlers do not run the scoped wrapper, so
      // a declaration on them would never broadcast.
      if (entry.handlerKind !== "workspace" && entry.handlerKind !== "root") {
        return [`${entry.id}: ${entry.handlerKind} handlers cannot announce`];
      }
      if (
        declaration.scope === "workspace" &&
        entry.handlerKind !== "workspace"
      ) {
        return [`${entry.id}: a matter-scoped set needs a matter handler`];
      }
      return declaration.scope === "workspace" ||
        declaration.scope === "organization" ||
        declaration.scope === "user"
        ? []
        : [`${entry.id}: unknown scope`];
    });
    expect(invalid).toEqual([]);
  });
});

describe("writes that change more than the resource they are named after", () => {
  test.each([
    ["creating an invoice", createInvoice],
    ["creating a client's invoices", createClientInvoice],
    ["adding entries to an invoice", addInvoiceEntries],
    ["removing entries from an invoice", removeInvoiceEntries],
    ["deleting an invoice line", deleteInvoiceLine],
  ])(
    "%s announces the time entries and expenses it bills",
    (_name, { config }) => {
      expect(config.realtime.resourceTypes).toEqual([
        RESOURCE_TYPE.INVOICE,
        RESOURCE_TYPE.TIME_ENTRY,
        RESOURCE_TYPE.EXPENSE,
      ]);
    },
  );

  test.each([
    ["deleting an invoice", deleteInvoice],
    ["moving an invoice to another status", transitionInvoice],
  ])("%s also announces the series its number is from", (_name, { config }) => {
    expect(config.realtime.resourceTypes).toEqual([
      RESOURCE_TYPE.INVOICE,
      RESOURCE_TYPE.TIME_ENTRY,
      RESOURCE_TYPE.EXPENSE,
      RESOURCE_TYPE.NUMBER_SERIES,
    ]);
  });

  test("adding an invoice line announces the expense it bills", () => {
    expect(createInvoiceLine.config.realtime.resourceTypes).toEqual([
      RESOURCE_TYPE.INVOICE,
      RESOURCE_TYPE.EXPENSE,
    ]);
  });

  test.each([
    ["deleting a contact", deleteContact],
    ["deleting several contacts", bulkDeleteContacts],
  ])("%s announces the skills bound to it", (_name, { config }) => {
    expect(config.realtime.resourceTypes).toEqual([
      RESOURCE_TYPE.CONTACT,
      RESOURCE_TYPE.AGENT_SKILL,
      RESOURCE_TYPE.AGENT_SKILL_COMMENT,
      RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
      RESOURCE_TYPE.AGENT_SKILL_REVISION,
    ]);
  });
});
