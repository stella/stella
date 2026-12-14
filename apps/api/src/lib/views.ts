import {
  isRequiredViewLayout,
  type RequiredViewLayoutType,
  type ViewLayoutType,
} from "@stll/api-contract";
import { conditionIncludesKind } from "@stll/conditions";

import type { EntityKind } from "@/api/db/schema-validators";
import type { SafeId } from "@/api/lib/branded-types";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import type { SupportedLang } from "@/api/lib/locale";
import type { ViewLayout } from "@/api/lib/views-schema";

/**
 * Layouts that every workspace must have exactly one of.
 * These views are created automatically on workspace creation
 * and cannot be deleted.
 */
export { isRequiredViewLayout };

type DefaultViewTemplate = {
  nameKey: keyof typeof VIEW_NAMES.en;
  layout: ViewLayout;
  position: number;
};

const emptyLayout = (
  type: RequiredViewLayoutType | "correspondence",
): ViewLayout => {
  const base: Pick<
    ViewLayout,
    "filters" | "sorts" | "hiddenProperties" | "calculations"
  > = {
    filters: [],
    sorts: [],
    hiddenProperties: [],
    calculations: [],
  };

  if (type === "table") {
    return {
      version: 1,
      type,
      ...base,
      columnOrder: [],
      columnPinning: [],
    };
  }

  if (type === "kanban") {
    return {
      version: 1,
      type,
      ...base,
      groupByPropertyId: "_status",
    };
  }

  return { version: 1, type, ...base };
};

const listLayout = (): ViewLayout => ({
  version: 1,
  type: "kanban",
  filters: [
    {
      type: "predicate",
      operand: { type: "kind" },
      op: "in",
      value: ["task"],
    },
  ],
  sorts: [],
  hiddenProperties: [],
  calculations: [],
  groupByPropertyId: "_status",
});

export const viewIncludesListItems = (
  filters: ViewLayout["filters"],
): boolean => conditionIncludesKind(filters, "task");

export const excludedEntityKindsForView = (
  filters: ViewLayout["filters"],
): EntityKind[] =>
  viewIncludesListItems(filters) ? ["folder"] : ["folder", "task"];

const VIEW_NAMES = {
  en: {
    overview: "Overview",
    table: "Table",
    files: "Files",
    lists: "Lists",
    todos: "Todos",
    correspondence: "Correspondence",
  },
  ar: {
    overview: "نظرة عامة",
    table: "جدول",
    files: "الملفات",
    lists: "القوائم",
    todos: "المهام",
    correspondence: "المراسلات",
  },
  cs: {
    overview: "Přehled",
    table: "Tabulka",
    files: "Soubory",
    lists: "Seznamy",
    todos: "Úkoly",
    correspondence: "Korespondence",
  },
  de: {
    overview: "Übersicht",
    table: "Tabelle",
    files: "Dateien",
    lists: "Listen",
    todos: "Aufgaben",
    correspondence: "Korrespondenz",
  },
  es: {
    overview: "Resumen",
    table: "Tabla",
    files: "Archivos",
    lists: "Listas",
    todos: "Tareas",
    correspondence: "Correspondencia",
  },
  et: {
    overview: "Ülevaade",
    table: "Tabel",
    files: "Failid",
    lists: "Loendid",
    todos: "Ülesanded",
    correspondence: "Kirjavahetus",
  },
  fr: {
    overview: "Aperçu",
    table: "Tableau",
    files: "Fichiers",
    lists: "Listes",
    todos: "Tâches",
    correspondence: "Correspondance",
  },
  hu: {
    overview: "Áttekintés",
    table: "Táblázat",
    files: "Fájlok",
    lists: "Listák",
    todos: "Feladatok",
    correspondence: "Levelezés",
  },
  it: {
    overview: "Panoramica",
    table: "Tabella",
    files: "File",
    lists: "Elenchi",
    todos: "Da fare",
    correspondence: "Corrispondenza",
  },
  lt: {
    overview: "Apžvalga",
    table: "Lentelė",
    files: "Failai",
    lists: "Sąrašai",
    todos: "Užduotys",
    correspondence: "Korespondencija",
  },
  lv: {
    overview: "Pārskats",
    table: "Tabula",
    files: "Faili",
    lists: "Saraksti",
    todos: "Uzdevumi",
    correspondence: "Sarakste",
  },
  pl: {
    overview: "Przegląd",
    table: "Tabela",
    files: "Pliki",
    lists: "Listy",
    todos: "Zadania",
    correspondence: "Korespondencja",
  },
  "pt-BR": {
    overview: "Visão geral",
    table: "Tabela",
    files: "Arquivos",
    lists: "Listas",
    todos: "Tarefas",
    correspondence: "Correspondência",
  },
  sk: {
    overview: "Prehľad",
    table: "Tabuľka",
    files: "Súbory",
    lists: "Zoznamy",
    todos: "Úlohy",
    correspondence: "Korešpondencia",
  },
} as const satisfies Record<SupportedLang, Record<string, string>>;

/**
 * Templates for default views. Use `getDefaultViews(lang)` to
 * get localized view definitions.
 */
const defaultViewTemplates = (
  legalListsEnabled: boolean,
): readonly DefaultViewTemplate[] => [
  { nameKey: "overview", layout: emptyLayout("overview"), position: 0 },
  { nameKey: "table", layout: emptyLayout("table"), position: 1 },
  { nameKey: "files", layout: emptyLayout("filesystem"), position: 2 },
  legalListsEnabled
    ? { nameKey: "lists", layout: listLayout(), position: 3 }
    : { nameKey: "todos", layout: listLayout(), position: 3 },
  // Last, and removable: a matter without inbound mail can drop the tab.
  {
    nameKey: "correspondence",
    layout: emptyLayout("correspondence"),
    position: 4,
  },
];

type DefaultView = {
  name: string;
  layout: ViewLayout;
  position: number;
};

type GetDefaultViewsOptions = {
  legalListsEnabled?: boolean;
  tableColumnPinning?: string[];
};

const cloneDefaultLayout = (
  layout: ViewLayout,
  options: GetDefaultViewsOptions,
): ViewLayout => {
  if (layout.type === "table") {
    return {
      ...layout,
      hiddenProperties: [...layout.hiddenProperties],
      calculations: [],
      filters: [...layout.filters],
      sorts: [...layout.sorts],
      columnOrder: [...layout.columnOrder],
      columnPinning: options.tableColumnPinning
        ? [...options.tableColumnPinning]
        : [...layout.columnPinning],
    };
  }

  return {
    ...layout,
    hiddenProperties: [...layout.hiddenProperties],
    calculations: [],
    filters: [...layout.filters],
    sorts: [...layout.sorts],
  };
};

/** Get default views with localized names. */
export const getDefaultViews = (
  lang: SupportedLang,
  options: GetDefaultViewsOptions = {},
): DefaultView[] => {
  const names = VIEW_NAMES[lang];
  const templates = defaultViewTemplates(
    options.legalListsEnabled ??
      isDeploymentFeatureEnabled("FEATURE_LEGAL_LISTS"),
  );
  return templates.map((tmpl) => ({
    name: names[tmpl.nameKey],
    layout: cloneDefaultLayout(tmpl.layout, options),
    position: tmpl.position,
  }));
};

// Default views are seeded once, when a workspace is created, in the source
// language. Their names are re-localized to the reader's language on every
// read (see `localizeDefaultViewName`), so the persisted language is invisible
// to users and a single fixed seed language keeps the write path request-free.
const DEFAULT_VIEW_SEED_LANG: SupportedLang = "en";

type DefaultViewRow = {
  workspaceId: SafeId<"workspace">;
  name: string;
  layout: ViewLayout;
  position: number;
};

type BuildDefaultViewRowsInput = {
  workspaceId: SafeId<"workspace">;
  // The workspace's system file property, pinned as the first column of the
  // table view. Null only for the defensive path where no file property
  // exists yet (in which case the table view is seeded with no pinned column).
  filePropertyId: string | null;
};

/**
 * Build the default workspace views as insert-ready rows for a fresh
 * workspace. Callers own the `INSERT` (and any audit trail) so this stays a
 * pure, side-effect-free transform shared by the create handler and dev seed.
 */
export const buildDefaultViewRows = ({
  workspaceId,
  filePropertyId,
}: BuildDefaultViewRowsInput): DefaultViewRow[] =>
  getDefaultViews(DEFAULT_VIEW_SEED_LANG, {
    tableColumnPinning: filePropertyId ? [filePropertyId] : [],
  }).map((view) => ({
    workspaceId,
    name: view.name,
    layout: view.layout,
    position: view.position,
  }));

// A default view's layout type → its VIEW_NAMES key.
const BASE_LAYOUT_TYPE_TO_NAME_KEY: Partial<
  Record<ViewLayoutType, keyof typeof VIEW_NAMES.en>
> = {
  overview: "overview",
  table: "table",
  filesystem: "files",
  correspondence: "correspondence",
};

const LEGACY_TODO_VIEW_NAMES = [
  "Todos",
  "المهام",
  "Úkoly",
  "Aufgaben",
  "Tareas",
  "Ülesanded",
  "Tâches",
  "Feladatok",
  "Užduotys",
  "Uzdevumi",
  "Zadania",
  "Tarefas",
  "Úlohy",
] as const;

// Every localized default name per key, so an un-renamed default view can be
// recognized regardless of the language it was seeded in.
const DEFAULT_NAME_SETS: Record<
  keyof typeof VIEW_NAMES.en,
  ReadonlySet<string>
> = (() => {
  const sets = {
    overview: new Set<string>(),
    table: new Set<string>(),
    files: new Set<string>(),
    lists: new Set<string>(),
    todos: new Set<string>(),
    correspondence: new Set<string>(),
  };
  for (const names of Object.values(VIEW_NAMES)) {
    sets.overview.add(names.overview);
    sets.table.add(names.table);
    sets.files.add(names.files);
    sets.lists.add(names.lists);
    sets.todos.add(names.todos);
    sets.todos.add(names.lists);
    sets.correspondence.add(names.correspondence);
  }
  for (const legacyName of LEGACY_TODO_VIEW_NAMES) {
    sets.lists.add(legacyName);
    sets.todos.add(legacyName);
  }
  return sets;
})();

/**
 * Old default Todos views had no explicit kind filter because status-grouped
 * kanban implicitly selected tasks. Add the filter in the read model so a
 * user can convert the renamed Lists view to a table without documents
 * suddenly appearing or list items disappearing.
 */
export const normalizeDefaultViewLayout = ({
  layout,
  name,
}: {
  layout: ViewLayout;
  name: string;
}): ViewLayout => {
  if (
    layout.type !== "kanban" ||
    layout.groupByPropertyId !== "_status" ||
    !DEFAULT_NAME_SETS.lists.has(name) ||
    conditionIncludesKind(layout.filters, "task")
  ) {
    return layout;
  }

  return { ...layout, filters: listLayout().filters };
};

/**
 * Re-localize an auto-created default view's name to `lang`.
 *
 * Default view names are persisted in the creator's language at seed time
 * (see `getDefaultViews`), so an Arabic user opening a matter created by a
 * Czech colleague would otherwise see "Přehled" instead of "نظرة عامة". On
 * read we detect an un-renamed default — its stored name still matches a
 * seeded name for its layout type, in any language — and return the current
 * language's name. User-renamed views fall through unchanged.
 *
 * Caveat: if a user deliberately renames a view to a string that collides
 * with another language's default for that layout type (e.g. renaming a
 * table view to "Table"), the rename is treated as a default and
 * re-localized on read. Acceptable given the low collision likelihood.
 */
export const localizeDefaultViewName = ({
  legalListsEnabled = isDeploymentFeatureEnabled("FEATURE_LEGAL_LISTS"),
  lang,
  layoutType,
  name,
}: {
  legalListsEnabled?: boolean;
  lang: SupportedLang;
  layoutType: ViewLayoutType;
  name: string;
}): string => {
  let nameKey = BASE_LAYOUT_TYPE_TO_NAME_KEY[layoutType];
  if (layoutType === "kanban") {
    nameKey = legalListsEnabled ? "lists" : "todos";
  }
  if (nameKey === undefined || !DEFAULT_NAME_SETS[nameKey].has(name)) {
    return name;
  }
  return VIEW_NAMES[lang][nameKey];
};
