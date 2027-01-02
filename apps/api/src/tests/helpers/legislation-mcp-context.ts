import {
  readStatuteByEliHandler,
  resolveStatuteExpression,
  resolveStatuteWorkVersion,
} from "@/api/handlers/legislation/by-eli";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import { readProvisionHistoryHandler } from "@/api/handlers/legislation/provision-history";
import { readProvisionPreviewHandler } from "@/api/handlers/legislation/provision-preview";
import { readLegislationProvisionVersions } from "@/api/handlers/legislation/provision-versions";
import { searchLegislationHandler } from "@/api/handlers/legislation/search";
import { listStatuteVersionsHandler } from "@/api/handlers/legislation/versions";
import { readVersionBlocks } from "@/api/lib/legal-search/legislation-version-blocks";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

/** The one text search configuration a PGlite fixture holds. */
export const SIMPLE_SEARCH_DEPENDENCIES = {
  loadSearchConfigs: async () => [
    {
      regconfig: "simple",
      useUnaccent: false,
      includeDefault: true,
      languages: [],
    },
  ],
};

/** An MCP request whose legislation reads are the real handlers over the test database. */
export const legislationMcpContext = (legislationDb: LegislationReadDb) =>
  asTestRaw<AuthorizedMcpRequestContext>({
    organizationId: "00000000-0000-4000-8000-000000000001",
    userId: "00000000-0000-4000-8000-000000000002",
    testDependencies: {
      searchLegislationHandler: async (
        body: Parameters<typeof searchLegislationHandler>[0],
      ) =>
        await searchLegislationHandler(
          body,
          legislationDb,
          "unobserved",
          SIMPLE_SEARCH_DEPENDENCIES,
        ),
      readStatuteByEliHandler: async (
        query: Parameters<typeof readStatuteByEliHandler>[0],
      ) => await readStatuteByEliHandler(query, legislationDb),
      resolveStatuteExpression: async (
        query: Parameters<typeof resolveStatuteExpression>[0],
        _db: Parameters<typeof resolveStatuteExpression>[1],
        surface: Parameters<typeof resolveStatuteExpression>[2],
      ) => await resolveStatuteExpression(query, legislationDb, surface),
      resolveStatuteWorkVersion: async (
        query: Parameters<typeof resolveStatuteWorkVersion>[0],
        _db: Parameters<typeof resolveStatuteWorkVersion>[1],
        surface: Parameters<typeof resolveStatuteWorkVersion>[2],
      ) => await resolveStatuteWorkVersion(query, legislationDb, surface),
      readPublicLegislationHandler: async (
        id: Parameters<typeof readPublicLegislationHandler>[0],
        _db: Parameters<typeof readPublicLegislationHandler>[1],
        surface: Parameters<typeof readPublicLegislationHandler>[2],
        opts: Parameters<typeof readPublicLegislationHandler>[3],
      ) => await readPublicLegislationHandler(id, legislationDb, surface, opts),
      readProvisionHistoryHandler: async (
        opts: Parameters<typeof readProvisionHistoryHandler>[0],
      ) => await readProvisionHistoryHandler({ ...opts, legislationDb }),
      readLegislationProvisionVersions: async (
        opts: Parameters<typeof readLegislationProvisionVersions>[0],
      ) => await readLegislationProvisionVersions({ ...opts, legislationDb }),
      readVersionBlocks: async (
        opts: Parameters<typeof readVersionBlocks>[0],
      ) => await readVersionBlocks({ ...opts, legislationDb }),
      readProvisionPreviewHandler: async (
        opts: Parameters<typeof readProvisionPreviewHandler>[0],
      ) => await readProvisionPreviewHandler({ ...opts, legislationDb }),
      listStatuteVersionsHandler: async (
        opts: Parameters<typeof listStatuteVersionsHandler>[0],
      ) => await listStatuteVersionsHandler({ ...opts, legislationDb }),
    },
  });
