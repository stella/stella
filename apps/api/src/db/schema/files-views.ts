import { isNotNull, sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import type { FileKey } from "@/api/lib/file-key";

import { chatThreads } from "./chat";
import {
  CHAT_CONTENT_ORIGINS,
  chatContentOriginCheck,
  jsonb,
  organization,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  timestamptz,
  user,
  userFilePolicies,
  workspaceViewTemplatePolicies,
  wsPolicies,
} from "./common";
import type { ViewLayout, ViewTemplateProperty } from "./common";
import { workspaces } from "./contacts";

export const userFiles = p.pgTable(
  "user_files",
  {
    id: pUuid<"userFile">().primaryKey(),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    fileName: p.varchar("file_name", { length: 512 }).notNull(),
    mimeType: p.varchar("mime_type", { length: 255 }).notNull(),
    sizeBytes: p.integer("size_bytes").notNull(),
    sha256Hex: p.varchar("sha256_hex", { length: 64 }).notNull(),
    // Only scanned chat attachments are written here (`uploadMessageFiles`).
    s3Key: p.text("s3_key").$type<FileKey>().notNull(),
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, {
        onDelete: "restrict",
      }),
    thumbnailFileId: p.text("thumbnail_file_id"),
    // ThumbHash-rendered `data:image/png;base64,...` blur of the source
    // image; rendered directly in an <img src> with no client decoder.
    placeholder: p.text("placeholder"),
    scanWarnings: p.text("scan_warnings").array(),
    extractedText: p.text("extracted_text"),
    /** Whether the file was attached in this chat or came with a copy; see
     *  CHAT_CONTENT_ORIGINS. No answer or tool returns it or the author. */
    origin: p.text({ enum: CHAT_CONTENT_ORIGINS }).notNull().default("written"),
    /** Who attached a copied file; null for every other one. */
    authorUserId: p
      .text("author_user_id")
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    p.index("user_files_user_created_idx").on(table.userId, table.createdAt),
    p
      .index("user_files_thread_created_idx")
      .on(table.threadId, table.createdAt),
    p.index("user_files_user_hash_idx").on(table.userId, table.sha256Hex),
    p.index("user_files_s3_key_idx").on(table.s3Key),
    p.check("user_files_origin_check", chatContentOriginCheck(table)),
    p
      .index("user_files_author_user_id_idx")
      .on(table.authorUserId)
      .where(isNotNull(table.authorUserId)),
    ...userFilePolicies(),
  ],
);

// -- Workspace Views --

/** Unique index holding a matter to one correspondence view. */
export const WORKSPACE_VIEWS_CORRESPONDENCE_INDEX =
  "workspace_views_correspondence_uidx";

export const workspaceViews = p.pgTable(
  "workspace_views",
  {
    id: pUuid<"workspaceView">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: p.varchar({ length: 256 }).notNull(),
    layout: jsonb().$type<ViewLayout>().notNull(),
    position: p.integer().notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .index("workspace_views_workspace_position_idx")
      .on(table.workspaceId, table.position),
    // One correspondence view per matter: views.create's FOR UPDATE check
    // cannot see a concurrent insert, so the database refuses the second one.
    p
      .uniqueIndex(WORKSPACE_VIEWS_CORRESPONDENCE_INDEX)
      .on(table.workspaceId)
      .where(sql`(${table.layout} ->> 'type') = 'correspondence'`),
    ...wsPolicies({ columns: table }),
  ],
);

export const workspaceViewTemplates = p.pgTable(
  "workspace_view_templates",
  {
    id: pUuid<"workspaceViewTemplate">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: p.varchar({ length: 256 }).notNull(),
    layout: jsonb().$type<ViewLayout>().notNull(),
    templateProperties: jsonb("template_properties")
      .$type<ViewTemplateProperty[]>()
      .notNull()
      .default([]),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    p
      .uniqueIndex("workspace_view_templates_user_name_uidx")
      .on(table.organizationId, table.userId, table.name),
    p
      .index("workspace_view_templates_user_created_idx")
      .on(table.organizationId, table.userId, table.createdAt),
    ...workspaceViewTemplatePolicies(),
  ],
);

// -- Agent Skills --

export const AGENT_SKILL_SCOPES = ["team", "private"] as const;
export type AgentSkillScope = (typeof AGENT_SKILL_SCOPES)[number];

// `authored` covers skills the user composes directly in the editor
// (no uploaded bundle, no URL import). Migrated `prompt_shortcuts`
// rows also use this origin. `default` marks the starter skills stella
// installs for every new membership; members may edit and delete them.
export const AGENT_SKILL_ORIGINS = [
  "authored",
  "bundled",
  "default",
  "upload",
  "url",
] as const;
export type AgentSkillOrigin = (typeof AGENT_SKILL_ORIGINS)[number];

// Whether the model may pick a skill by itself (`auto`) or the skill runs
// only when the user invokes it (`manual`): a skill reference in the message,
// the slash menu, or the thread's active skill. The one place that applies it
// is `apps/api/src/lib/agent-skills/invocation.ts`.
export const AGENT_SKILL_INVOCATIONS = ["auto", "manual"] as const;
export type AgentSkillInvocation = (typeof AGENT_SKILL_INVOCATIONS)[number];

// Slash-command shape for `agentSkills.command`. Mirrors the legacy
// `prompt_shortcuts.command` constraint so migrated rows remain valid.
export const AGENT_SKILL_COMMAND_PATTERN = /^[a-z0-9][a-z0-9_-]{0,48}$/u;
export const RESERVED_AGENT_SKILL_COMMANDS = ["model", "new"] as const;
