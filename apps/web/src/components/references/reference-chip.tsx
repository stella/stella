import type { ComponentProps, ReactNode } from "react";
import { createContext, Fragment, isValidElement, memo, use } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { panic, Result } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { referenceFromHref } from "@stll/api-contract/chat-reference-href";
import type { ChatReference } from "@stll/api-contract/chat-reference-href";
import { isUuid } from "@stll/api-contract/safe-id";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { ContactMark } from "@stll/ui/contact-mark";
import {
  BusinessRegistryIcon,
  LandmarkIcon,
  LibraryIcon,
  PlugIcon,
  SkillIcon,
} from "@stll/ui/icons";
import { resolveMatterColor } from "@stll/ui/matter-colors";
import { MatterIcon } from "@stll/ui/matter-icon";
import { DEFAULT_SKILL_ICON } from "@stll/ui/skill-icon";
import type { SkillIconName } from "@stll/ui/skill-icon";
import { SkillMark } from "@stll/ui/skill-mark";
import { cn } from "@stll/ui/utils";

import { openCaseLawDecision } from "@/components/chat/case-law-open";
import { openEntityInInspector } from "@/components/chat/entity-open";
import { skillRefDestination } from "@/components/chat/skill-ref-link";
import { CHIP_ICON_CLASS, CHIP_TILE_CLASS } from "@/components/chip-scale";
import type { ChipScale } from "@/components/chip-scale";
import { InlinePill } from "@/components/inline-pill";
import { toRequestedFileTab } from "@/components/inspector/open-entities.logic";
import { taskLocation } from "@/components/inspector/task-link";
import { referenceHintOptions } from "@/components/references/reference-hints";
import {
  MatterMenuScope,
  MatterReferenceMenu,
  ReferenceLinkMenu,
} from "@/components/references/reference-link-menu";
import {
  referenceMatterId,
  resolveReferenceVisual,
} from "@/components/references/reference.logic";
import type {
  LiveFact,
  ReferenceGlyph,
  ReferenceMatterColor,
  ReferenceVisual,
} from "@/components/references/reference.logic";
import { getEntityDocumentRoute } from "@/components/search-dialog.logic";
import { UserIdentityAvatar } from "@/components/user-avatar";
import { EntityIcon } from "@/components/workspaces/entity-kind-icon";
import { useOpenDecisionTab } from "@/features/case-law/open-decision-tab";
import { SIGNED_OUT_QUERY_OWNER } from "@/lib/account/auth-query-owner";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { contactOptions } from "@/lib/contacts/queries";
import { detached } from "@/lib/detached";
import { catalogueOptions } from "@/lib/knowledge/queries/catalogue";
import { organizationOptions } from "@/lib/organization/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  workspacesNavigationOptions,
  workspacesWithArchivedOptions,
} from "@/lib/workspaces/queries";
import { entityOptions } from "@/lib/workspaces/queries/entities";
import { viewsOptions } from "@/lib/workspaces/queries/views";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
import {
  getWorkspaceRevealTarget,
  navigateToWorkspaceFolder,
} from "@/lib/workspaces/reveal-navigation";
import {
  getCurrentWorkspaceDocument,
  useCurrentWorkspaceView,
} from "@/lib/workspaces/use-workspace-view-params";

/**
 * The matter a chat surface renders in. An entity href persisted without its
 * matter (a mention from the thread's own matter) resolves against it.
 */
const ReferenceRenderContext = createContext<string | undefined>(undefined);

export const ReferenceRenderScope = ({
  children,
  workspaceId,
}: {
  children: ReactNode;
  workspaceId: string | undefined;
}) => (
  <ReferenceRenderContext value={workspaceId}>
    <MatterMenuScope>{children}</MatterMenuScope>
  </ReferenceRenderContext>
);

export const useReferenceRenderWorkspaceId = (): string | undefined =>
  use(ReferenceRenderContext);

const toLiveFact = <TData, TValue>(
  query: { data: TData | undefined; isError: boolean; isPending: boolean },
  enabled: boolean,
  select: (data: TData) => TValue | null,
): LiveFact<TValue> => {
  if (!enabled || query.isError) {
    return { status: "missing" };
  }
  if (query.data === undefined) {
    return query.isPending ? { status: "pending" } : { status: "missing" };
  }
  const value = select(query.data);
  return value === null ? { status: "missing" } : { status: "resolved", value };
};

const useReferenceMatter = (matterId: string | null) => {
  const user = useMaybeAuthenticatedUser();
  const organizationId = user?.activeOrganizationId;
  const owner = {
    organizationId: organizationId ?? "",
    userId: user?.id ?? SIGNED_OUT_QUERY_OWNER,
  };
  // The navigation list is already in flight on every chat surface, so the
  // matter colour is a cache read rather than a fetch.
  const mattersQuery = useQuery({
    ...resourceQueryOptions(workspacesNavigationOptions(owner), {
      resources: [RESOURCE_TYPE.WORKSPACE],
      scope: {
        type: "organization",
        organizationId: owner.organizationId,
        userId: owner.userId,
      },
    }),
    enabled: matterId !== null && organizationId !== undefined,
  });
  const fact = toLiveFact(
    mattersQuery,
    matterId !== null && organizationId !== undefined,
    (data) => {
      const matter = data.workspaces.find((item) => item.id === matterId);
      return matter ?? null;
    },
  );
  return {
    fact,
    owner,
    checkArchive:
      mattersQuery.isSuccess &&
      organizationId !== undefined &&
      fact.status === "missing",
  };
};

/**
 * Background reads that refresh what a reference's source carried. Every
 * chip of the same entity, matter or person reads the same cache entry, so a
 * reference looks the same while streaming, after the stream ends, and after
 * a reload.
 */
const useReferenceFacts = (reference: ChatReference) => {
  const user = useMaybeAuthenticatedUser();
  const organizationId = user?.activeOrganizationId;
  const entity =
    reference.type === "entity" && reference.matterId !== null
      ? { entityId: reference.entityId, matterId: reference.matterId }
      : null;
  const matterId = referenceMatterId(reference);
  const userId = reference.type === "user" ? reference.userId : null;
  const owner = {
    organizationId: organizationId ?? "",
    userId: user?.id ?? SIGNED_OUT_QUERY_OWNER,
  };

  // staleTime Infinity: one read per entity; later chips and the click
  // handler share it, so a thread full of mentions stays cheap.
  const entityQuery = useQuery(
    resourceQueryOptions(
      {
        // Without a matter there is nothing to read: the read stays off.
        ...entityOptions(entity?.matterId ?? "", entity?.entityId ?? ""),
        enabled: entity !== null,
        staleTime: Number.POSITIVE_INFINITY,
      },
      {
        resources: [RESOURCE_TYPE.ENTITY],
        // A disabled read names no matter and is never refreshed.
        scope: { type: "workspace", workspaceId: entity?.matterId ?? "" },
      },
    ),
  );
  // The hint is what the transcript carried about the entity, seeded into
  // the cache as messages arrive; an entity write marks it stale with the
  // entity read beside it.
  const hintQuery = useQuery(
    resourceQueryOptions(
      referenceHintOptions(
        reference.type === "entity" ? reference.entityId : null,
      ),
      {
        resources: [RESOURCE_TYPE.ENTITY],
        scope: {
          type: "organization",
          organizationId: owner.organizationId,
          userId: owner.userId,
        },
      },
    ),
  );
  const hintQueryView = queryView(hintQuery);
  useQueryViewError(hintQueryView, "useReferenceFacts:query");
  const { fact: matter } = useReferenceMatter(matterId);
  const organizationQuery = useQuery({
    ...organizationOptions(organizationId ?? ""),
    enabled: userId !== null && organizationId !== undefined,
  });

  return {
    detail: entityQuery.isError ? undefined : entityQuery.data,
    entity: toLiveFact(entityQuery, entity !== null, (data) => {
      for (const field of data.fields) {
        if (
          field.content.type === "file" &&
          field.content.mimeType.length > 0
        ) {
          return {
            kind: data.kind,
            fileName: field.content.fileName,
            mimeType: field.content.mimeType,
          };
        }
      }
      return { kind: data.kind, fileName: null, mimeType: null };
    }),
    hint:
      reference.type === "entity" && hintQueryView.type === "items"
        ? hintQueryView.items
        : null,
    matter,
    user: toLiveFact(
      organizationQuery,
      userId !== null && organizationId !== undefined,
      (data) => {
        // The organization lists active members only, so a listed person is
        // never a deleted account.
        const member = data.members.find((item) => item.userId === userId);
        return member === undefined
          ? null
          : {
              name: member.user.name,
              image: member.user.image ?? null,
              deleted: false,
            };
      },
    ),
  };
};

const matterCssColor = (matter: ReferenceMatterColor): string | undefined => {
  switch (matter.type) {
    case "none":
    case "pending":
      return undefined;
    case "resolved":
      return resolveMatterColor(matter.matterId, matter.color);
    default:
      matter satisfies never;
      return panic(`Unhandled matter colour: ${String(matter)}`);
  }
};

/** Public Markdown can render a reference without loading a member's skills. */
export const SkillReferenceIconContext = createContext<
  (skill: { skillName: string }) => SkillIconName
>(() => DEFAULT_SKILL_ICON);

const ReferenceGlyphIcon = ({
  glyph,
  matter,
  size,
}: {
  glyph: ReferenceGlyph;
  matter: ReferenceMatterColor;
  size: ChipScale;
}) => {
  const skillIconOf = use(SkillReferenceIconContext);
  const iconClass = CHIP_ICON_CLASS[size];
  const tileClass = CHIP_TILE_CLASS[size];
  switch (glyph.type) {
    case "entity":
      // The wrapper carries the matter colour; a monochrome kind glyph
      // inherits it, a file type's brand mark keeps its own colours.
      return (
        <span
          className="inline-flex shrink-0"
          style={{ color: matterCssColor(matter) }}
        >
          <EntityIcon className={iconClass} source={glyph.source} />
        </span>
      );
    case "matter":
      return (
        <MatterIcon
          className={iconClass}
          matter={{
            id: glyph.id,
            color: matter.type === "resolved" ? matter.color : null,
            name: glyph.name,
          }}
        />
      );
    case "decision":
      return <LandmarkIcon className={iconClass} />;
    case "skill":
      return (
        <SkillMark
          className={cn(size === "text" && tileClass)}
          icon={skillIconOf({ skillName: glyph.slug })}
          size={size === "text" ? "prose" : 16}
        />
      );
    case "corpus":
      return glyph.corpus === "case_law" ? (
        <LandmarkIcon className={iconClass} />
      ) : (
        <LibraryIcon className={iconClass} />
      );
    case "registry":
      return <BusinessRegistryIcon className={iconClass} />;
    case "connector":
      return <PlugIcon className={iconClass} />;
    case "user":
      return (
        <UserIdentityAvatar
          className={cn(tileClass, size === "row" && "text-3xs")}
          deleted={glyph.deleted}
          image={glyph.image}
          name={glyph.name}
          size={size === "text" ? "prose" : undefined}
        />
      );
    default:
      glyph satisfies never;
      return panic(`Unhandled reference glyph: ${String(glyph)}`);
  }
};

type ReferenceChipViewProps = {
  visual: ReferenceVisual;
  interactive: boolean;
  /** Rendered label when the source's label is richer than plain text (a
   * restored anonymized name inside an answer's link). */
  labelContent?: ReactNode;
  href?: string | null | undefined;
  plain?: boolean | undefined;
  onActivate?: ComponentProps<typeof InlinePill>["onActivate"];
  selected?: boolean | undefined;
  size: ChipScale;
  referenceType: ChatReference["type"];
};

const ReferenceChipView = ({
  visual,
  interactive,
  labelContent,
  href,
  plain,
  onActivate,
  selected = false,
  size,
  referenceType,
}: ReferenceChipViewProps) => {
  // `bdi`: a Latin file name or docket inside RTL prose keeps its own order.
  const label = <bdi>{labelContent ?? visual.label}</bdi>;
  if (visual.type === "plain") {
    return <span>{label}</span>;
  }
  // Initials cannot be read at a chip's size, so a person without a photo is
  // their name alone.
  // A provider may store no photo as an empty address.
  const hasGlyph =
    visual.glyph.type !== "user" ||
    (visual.glyph.image !== null && visual.glyph.image !== "");
  return (
    <InlinePill
      {...(labelContent === undefined ? { ariaLabel: visual.label } : {})}
      className={cn(
        selected && "ring-ring ring-1",
        plain && "bg-transparent text-inherit hover:bg-transparent",
      )}
      data-reference-type={referenceType}
      href={href}

      leadingIcon={
        interactive && visual.glyph.type === "skill" ? (
          <SkillIcon className={CHIP_ICON_CLASS[size]} />
        ) : (
          hasGlyph && (
            <ReferenceGlyphIcon
              glyph={visual.glyph}
              matter={visual.matter}
              size={size}
            />
          )
        )
      }
      onActivate={onActivate}
      size={size}
      // Static chips belong to an editor or containing control. Their
      // truncated label keeps its own hint without adding a focus target.
      title={
        interactive && labelContent === undefined ? visual.label : undefined
      }
      truncate
    >
      {label}
    </InlinePill>
  );
};

/**
 * Whether the viewer may open a document or matter reference now, read from
 * the same authorized reads a chip's facts come from: the entity read of its
 * matter, and the viewer's own matter list. For a list that names items the
 * viewer may since have lost (what a chat step found), which offers only
 * what they can still open and names the rest by the text they already saw.
 */
export const useReferenceAvailability = (
  reference: Extract<ChatReference, { type: "entity" | "matter" }>,
): LiveFact<unknown>["status"] => {
  const facts = useReferenceFacts(reference);
  switch (reference.type) {
    case "entity":
      return facts.entity.status;
    case "matter":
      return facts.matter.status;
    default:
      reference satisfies never;
      return panic(`Unhandled reference: ${String(reference)}`);
  }
};

/**
 * What clicking a reference does, for a control that lists references in its
 * own shell (the open chat's file list) and must open them as a chip does.
 */
export const useReferenceActivation = (reference: ChatReference) => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const router = useRouter();
  const { open: openDecision } = useOpenDecisionTab();

  switch (reference.type) {
    case "entity": {
      const { entityId, label, matterId } = reference;
      if (matterId === null) {
        return undefined;
      }
      return () =>
        detached(
          (async () => {
            const result = await openEntityInInspector({
              documentOnScreen: getCurrentWorkspaceDocument(
                router.state.matches,
              ),
              entityId,
              label,
              workspaceId: matterId,
            });
            if (result.type === "folder") {
              await navigateToWorkspaceFolder({
                folderId: result.entityId,
                navigate,
                router,
                queryClient,
                targetWorkspaceId: result.workspaceId,
              });
            }
          })(),
          "reference-chip.open-entity",
        );
    }
    case "matter":
      return () =>
        detached(
          navigate({
            to: "/workspaces/$workspaceId",
            params: { workspaceId: reference.matterId },
          }),
          "reference-chip.open-matter",
        );
    case "decision":
      return () =>
        detached(
          openCaseLawDecision(
            reference.locator,
            openDecision,
            reference.paragraph === null
              ? {}
              : { anchorId: reference.paragraph.anchorId },
          ),
          "reference-chip.open-decision",
        );
    case "skill":
      return () =>
        detached(
          navigate(skillRefDestination(reference.slug)),
          "reference-chip.open-skill",
        );
    // A person has no page here; a source scope is not a document to open.
    case "user":
    case "corpus":
    case "registry":
    case "connector":
      return undefined;
    default:
      reference satisfies never;
      return panic(`Unhandled reference: ${String(reference)}`);
  }
};

type ReferenceChipProps = {
  reference: ChatReference;
  labelContent?: ReactNode;
  selected?: boolean | undefined;
  size?: ChipScale | undefined;
};

const StaticReferenceChip = ({
  reference,
  labelContent,
  selected,
  size = "text",
}: ReferenceChipProps) => {
  const facts = useReferenceFacts(reference);
  return (
    <ReferenceChipView
      interactive={false}
      labelContent={labelContent}
      referenceType={reference.type}
      selected={selected}
      size={size}
      visual={resolveReferenceVisual(reference, facts)}
    />
  );
};

type ReferenceFacts = ReturnType<typeof useReferenceFacts>;

const useReferenceDestination = (
  reference: ChatReference,
  facts: ReferenceFacts,
) => {
  const router = useRouter();
  const navigate = useNavigate();
  const currentView = useCurrentWorkspaceView();
  const workspaceId = referenceMatterId(reference) ?? "";
  const entity =
    reference.type === "entity" && facts.entity.status === "resolved"
      ? facts.detail
      : undefined;
  const file =
    reference.type === "entity" &&
    entity &&
    entity.kind !== "task" &&
    entity.kind !== "folder"
      ? toRequestedFileTab({
          entityId: reference.entityId,
          fields: entity.fields,
          label: reference.label,
          workspaceId,
        })
      : null;
  const needsTree = Boolean(entity && entity.kind !== "task" && !file);
  const viewsQuery = useQuery({
    ...viewsOptions(workspaceId),
    enabled: needsTree,
    subscribed: needsTree,
  });
  if (reference.type !== "entity" || !workspaceId || !entity) {
    return null;
  }
  const { entityId } = reference;
  if (entity.kind === "task") {
    return {
      href: router.buildLocation(
        taskLocation({ workspaceId, taskId: entityId }),
      ).href,
    };
  }
  if (file) {
    return {
      href: router.buildLocation(
        getEntityDocumentRoute({
          currentView,
          entityId,
          workspaceId,
          fileFieldId: file.id,
        }),
      ).href,
    };
  }
  // Wait for the current tree before exposing a copyable address. If
  // refresh fails, use the same folder fallback as direct navigation.
  const views = queryView(viewsQuery);
  if (views.type === "pending") {
    return null;
  }
  // Keep the focused anchor and its menu mounted without a stale address.
  if (viewsQuery.fetchStatus !== "idle") {
    return { href: null };
  }
  const availableViews =
    views.type === "items" && !views.refetchError ? views.items : [];
  const target = getWorkspaceRevealTarget({
    currentView,
    entityId,
    targetWorkspaceId: workspaceId,
    fallbackFolderId: entity.kind === "folder" ? entityId : null,
    views: availableViews,
  });
  if (!target.search.reveal && !target.search.folder) {
    return null;
  }
  return {
    href: router.buildLocation(target).href,
    open: () => detached(navigate(target), "reference-chip.reveal"),
  };
};

const SkillLink = ({
  slug,
  children,
}: {
  slug: string;
  children: (href: string | undefined) => React.ReactElement;
}) => {
  const router = useRouter();
  const user = useMaybeAuthenticatedUser();
  // Check the same catalogue that opens the detail panel. All references
  // share this read, even when a skill is no longer available.
  const catalogue = useQuery({
    ...catalogueOptions(
      user?.activeOrganizationId ?? "",
      user?.id ?? SIGNED_OUT_QUERY_OWNER,
    ),
    enabled: Boolean(user),
  });
  const found =
    user &&
    !catalogue.isError &&
    catalogue.data?.entries.some(
      (entry) =>
        entry.kind === "skill" &&
        entry.slug === slug &&
        entry.installState === "installed",
    );
  return children(
    found ? router.buildLocation(skillRefDestination(slug)).href : undefined,
  );
};

// A colleague mention has no contact identity. Only an explicit internal
// contact address can resolve to a contact.
export const contactReferenceId = (href: string, origin: string) => {
  const local = href.startsWith(`${origin}/`)
    ? href.slice(origin.length)
    : href;
  const [root, collection, id, ...rest] = local.split("/");
  return root === "" &&
    collection === "contacts" &&
    id &&
    isUuid(id) &&
    rest.length === 0
    ? id
    : null;
};

export const ContactReferenceChip = ({
  contactId,
  children,
}: {
  contactId: string;
  children: ReactNode;
}) => {
  const user = useMaybeAuthenticatedUser();
  const navigate = useNavigate();
  const router = useRouter();
  const contact = useQuery({
    ...contactOptions(user?.activeOrganizationId ?? "", contactId),
    enabled: Boolean(user),
  });
  if (!user || !contact.data || contact.isError) {
    return <span>{children}</span>;
  }
  const target = { to: "/contacts/$contactId" as const, params: { contactId } };
  const href = router.buildLocation(target).href;
  return (
    <ReferenceLinkMenu href={href}>
      <InlinePill
        href={href}
        onActivate={() =>
          detached(navigate(target), "reference-chip.open-contact")
        }
        data-reference-type="contact"
        leadingIcon={
          <ContactMark
            name={contact.data.displayName}
            type={contact.data.type}
            className={CHIP_ICON_CLASS.text}
          />
        }
        truncate
      >
        <bdi>{children}</bdi>
      </InlinePill>
    </ReferenceLinkMenu>
  );
};

type MatterChipProps = ReferenceChipProps & {
  reference: Extract<ChatReference, { type: "matter" }>;
};

// Only missing names subscribe to the archived list.
const MatterChip = ({
  reference,
  labelContent,
  selected,
  size = "text",
}: MatterChipProps) => {
  const router = useRouter();
  const { fact, owner, checkArchive } = useReferenceMatter(reference.matterId);
  const client = useQueryClient();
  const options = workspacesWithArchivedOptions(owner);
  // A refused message may remount. Observe the shared archive without
  // starting a read until the person interacts with a missing name.
  const archived = useQuery({
    ...options,
    enabled: false,
    subscribed: checkArchive,
  });
  const active = fact.status === "resolved" ? fact.value : undefined;
  const target = {
    to: "/workspaces/$workspaceId" as const,
    params: { workspaceId: reference.matterId },
  };
  if (!active && !checkArchive) {
    return (
      <span>
        <bdi>{labelContent ?? reference.label}</bdi>
      </span>
    );
  }
  const findArchived = (data: NonNullable<typeof archived.data>) =>
    data.workspaces.find(
      (item) =>
        item.id === reference.matterId &&
        item.status === WORKSPACE_STATUS.archived,
    );
  const archivedMatter = archived.isSuccess
    ? findArchived(archived.data)
    : undefined;
  const matter = active ?? archivedMatter;
  const lookup = async () =>
    await Result.tryPromise({
      try: async () => {
        const data = await client.query({ ...options, retry: false });
        const found = findArchived(data);
        return found ? { ...found, isArchived: true } : null;
      },
      catch: (error) => error,
    });
  return (
    <MatterReferenceMenu
      key={JSON.stringify([
        owner.organizationId,
        owner.userId,
        reference.matterId,
        checkArchive,
      ])}
      target={active ? { ...active, isArchived: false } : null}
      unavailable={
        checkArchive && archived.isSuccess && !archivedMatter ? (
          <bdi>{labelContent ?? reference.label}</bdi>
        ) : null
      }
      lookup={lookup}
      checking={checkArchive && archived.isFetching}
      // Closing a failed menu restores focus before the observer may have
      // rendered its error. Only a deliberate action should retry the read.
      preload={() =>
        checkArchive &&
        client.getQueryState(options.queryKey)?.status !== "error"
      }
      open={() =>
        detached(router.navigate(target), "reference-chip.open-matter")
      }
    >
      {(activate) => (
        <ReferenceChipView
          interactive
          href={active ? router.buildLocation(target).href : undefined}
          plain={!matter}
          labelContent={labelContent}
          onActivate={(event) => activate(event.currentTarget)}
          referenceType="matter"
          selected={selected}
          size={size}
          visual={resolveReferenceVisual(reference, {
            matter: matter ? { status: "resolved", value: matter } : fact,
            entity: { status: "missing" },
            hint: null,
            user: { status: "missing" },
          })}
        />
      )}
    </MatterReferenceMenu>
  );
};

const InteractiveReferenceChip = ({
  reference,
  labelContent,
  selected,
  size = "text",
}: ReferenceChipProps) => {
  const facts = useReferenceFacts(reference);
  const onActivate = useReferenceActivation(reference);
  const destination = useReferenceDestination(reference, facts);
  const visual = resolveReferenceVisual(reference, facts);
  const plain = (
    <span>
      <bdi>{labelContent ?? visual.label}</bdi>
    </span>
  );
  const chip = (href?: string | null) => (
    <ReferenceChipView
      interactive
      href={href}
      labelContent={labelContent}
      onActivate={destination?.open ?? onActivate}
      referenceType={reference.type}
      selected={selected}
      size={size}
      visual={visual}
    />
  );
  const linked = (href?: string | null) =>
    href !== undefined ? (
      <ReferenceLinkMenu href={href}>{chip(href)}</ReferenceLinkMenu>
    ) : (
      plain
    );
  if (reference.type === "skill") {
    return <SkillLink slug={reference.slug}>{linked}</SkillLink>;
  }
  if (reference.type === "entity") {
    // Keep the composer's glyph while checking access. Only the live
    // entity can supply a link, and a refused read leaves plain text.
    if (facts.entity.status === "pending") {
      return (
        <ReferenceChipView
          interactive={false}
          labelContent={labelContent}
          referenceType={reference.type}
          selected={selected}
          size={size}
          visual={visual}
        />
      );
    }
    return linked(destination?.href);
  }
  return chip();
};

/**
 * The one presentation of a chat reference. The composer node view, the sent
 * user message, the assistant's markdown, the ask-user card and the
 * streaming-fallback skill chip all render a reference through here, so none
 * of them can drift.
 *
 * The visual rule: the glyph says what the reference is (the kind's icon, a
 * person's photo, where they have one); a reference that lives in a matter paints that glyph in
 * the matter's colour, on the icon only, never as a fill or border. A file
 * type's brand mark keeps its own colours. The composer's node selection is a
 * ring, a state style. The label truncates the same way everywhere.
 */
export const ReferenceChip = ({
  interactive,
  ...props
}: ReferenceChipProps & { interactive: boolean }) => {
  if (!interactive || props.reference.type === "user") {
    return <StaticReferenceChip {...props} />;
  }
  if (props.reference.type === "matter") {
    return <MatterChip {...props} reference={props.reference} />;
  }
  return <InteractiveReferenceChip {...props} />;
};

/**
 * Every matter the reader can open, as one chip: a chat that drew on all of
 * them says so instead of naming each. It is a scope, not a reference to
 * open, so it never takes a click. The caller passes the translated label.
 */
export const AllMattersChip = ({ label }: { label: string }) => (
  <InlinePill leadingIcon={<AllMattersIcon />} size="row" truncate>
    <bdi>{label}</bdi>
  </InlinePill>
);

/** The "All matters" glyph, for a list of references in its own shell. */
export const AllMattersIcon = () => (
  <MatterIcon className={CHIP_ICON_CLASS.row} variant="all" />
);

/**
 * A reference's glyph alone, by the same rule as the chip, for a control that
 * lists references in its own shell (the sources tray under an answer).
 */
export const ReferenceIcon = ({ reference }: { reference: ChatReference }) => {
  const facts = useReferenceFacts(reference);
  const visual = resolveReferenceVisual(reference, facts);
  return visual.type === "chip" ? (
    <ReferenceGlyphIcon
      glyph={visual.glyph}
      matter={visual.matter}
      size="row"
    />
  ) : null;
};

/**
 * The glyph of a document known only by its file type (an inline citation
 * into a Word file or a PDF), drawn by the same rule as a document reference,
 * so a cited file looks like that file in the source tray. Decorative: the
 * chip's label names the source.
 */
export const ReferenceFileTypeIcon = ({
  mimeType,
  size = "text",
}: {
  mimeType: string;
  size?: ChipScale;
}) => (
  <ReferenceGlyphIcon
    glyph={{
      type: "entity",
      source: { type: "resolved", kind: "document", mimeType },
    }}
    matter={{ type: "none" }}
    size={size}
  />
);

const isReactNodeArray = (node: ReactNode): node is readonly ReactNode[] =>
  Array.isArray(node);

const plainText = (node: ReactNode): string | null => {
  if (node === null || node === undefined || typeof node === "boolean") {
    return "";
  }
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (isReactNodeArray(node)) {
    const parts: string[] = [];
    for (const child of node) {
      const text = plainText(child);
      if (text === null) {
        return null;
      }
      parts.push(text);
    }
    return parts.join("");
  }
  if (
    isValidElement<{ children?: ReactNode }>(node) &&
    node.type === Fragment
  ) {
    return plainText(node.props.children);
  }
  return null;
};

/**
 * A reference link in rendered markdown (an answer, a sent message, an
 * ask-user card). Returns null when the href is not a reference, so the caller
 * renders its own link; an href the server marked unresolvable renders as its
 * plain label.
 */
const MarkdownReferenceChipContent = ({
  href,
  children,
  interactive,
  workspaceId,
}: {
  href: string;
  children: ReactNode;
  interactive: boolean;
  workspaceId?: string | undefined;
}) => {
  const renderWorkspaceId = useReferenceRenderWorkspaceId();
  const text = plainText(children);
  const parsed = referenceFromHref(href, text ?? "", {
    renderWorkspaceId: workspaceId ?? renderWorkspaceId,
  });
  if (parsed === null) {
    return null;
  }
  if (parsed.type === "unresolved") {
    return <span>{children}</span>;
  }
  return (
    <ReferenceChip
      interactive={interactive}
      // Rich link text (a restored anonymized name) renders as written; plain
      // text goes through the reference's own label rules.
      labelContent={text === null ? children : undefined}
      reference={parsed.reference}
    />
  );
};

export const MarkdownReferenceChip = memo(MarkdownReferenceChipContent);
