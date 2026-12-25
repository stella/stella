import {
  isRequiredViewLayout,
  type RequiredViewLayoutType,
  type ViewLayoutType,
} from "@stll/api-contract";
import { conditionIncludesKind } from "@stll/conditions";

import type { EntityKind } from "@/api/db/schema-validators";
import type { SafeId } from "@/api/lib/branded-types";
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

const taskBoardLayout = (): ViewLayout => ({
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
    tasks: "Tasks",
    correspondence: "Correspondence",
  },
  ar: {
    overview: "نظرة عامة",
    table: "جدول",
    files: "الملفات",
    tasks: "المهام",
    correspondence: "المراسلات",
  },
  cs: {
    overview: "Přehled",
    table: "Tabulka",
    files: "Soubory",
    tasks: "Úkoly",
    correspondence: "Korespondence",
  },
  de: {
    overview: "Übersicht",
    table: "Tabelle",
    files: "Dateien",
    tasks: "Aufgaben",
    correspondence: "Korrespondenz",
  },
  es: {
    overview: "Resumen",
    table: "Tabla",
    files: "Archivos",
    tasks: "Tareas",
    correspondence: "Correspondencia",
  },
  et: {
    overview: "Ülevaade",
    table: "Tabel",
    files: "Failid",
    tasks: "Ülesanded",
    correspondence: "Kirjavahetus",
  },
  fr: {
    overview: "Aperçu",
    table: "Tableau",
    files: "Fichiers",
    tasks: "Tâches",
    correspondence: "Correspondance",
  },
  hu: {
    overview: "Áttekintés",
    table: "Táblázat",
    files: "Fájlok",
    tasks: "Feladatok",
    correspondence: "Levelezés",
  },
  it: {
    overview: "Panoramica",
    table: "Tabella",
    files: "File",
    tasks: "Attività",
    correspondence: "Corrispondenza",
  },
  lt: {
    overview: "Apžvalga",
    table: "Lentelė",
    files: "Failai",
    tasks: "Užduotys",
    correspondence: "Korespondencija",
  },
  lv: {
    overview: "Pārskats",
    table: "Tabula",
    files: "Faili",
    tasks: "Uzdevumi",
    correspondence: "Sarakste",
  },
  pl: {
    overview: "Przegląd",
    table: "Tabela",
    files: "Pliki",
    tasks: "Zadania",
    correspondence: "Korespondencja",
  },
  "pt-BR": {
    overview: "Visão geral",
    table: "Tabela",
    files: "Arquivos",
    tasks: "Tarefas",
    correspondence: "Correspondência",
  },
  sk: {
    overview: "Prehľad",
    table: "Tabuľka",
    files: "Súbory",
    tasks: "Úlohy",
    correspondence: "Korešpondencia",
  },
} as const satisfies Record<SupportedLang, Record<string, string>>;

/**
 * Templates for default views. Use `getDefaultViews(lang)` to
 * get localized view definitions.
 */
const DEFAULT_VIEW_TEMPLATES = [
  { nameKey: "overview", layout: emptyLayout("overview"), position: 0 },
  { nameKey: "table", layout: emptyLayout("table"), position: 1 },
  { nameKey: "files", layout: emptyLayout("filesystem"), position: 2 },
  { nameKey: "tasks", layout: taskBoardLayout(), position: 3 },
  // Last, and removable: a matter without inbound mail can drop the tab.
  {
    nameKey: "correspondence",
    layout: emptyLayout("correspondence"),
    position: 4,
  },
] as const satisfies readonly DefaultViewTemplate[];

type DefaultView = {
  name: string;
  layout: ViewLayout;
  position: number;
};

type GetDefaultViewsOptions = {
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
  return DEFAULT_VIEW_TEMPLATES.map((tmpl) => ({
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
  kanban: "tasks",
  correspondence: "correspondence",
};

/** Names the task board was seeded with before it was called Tasks. */
const FORMER_TASK_BOARD_NAMES = [
  "Lists",
  "القوائم",
  "Seznamy",
  "Listen",
  "Listas",
  "Loendid",
  "Listes",
  "Listák",
  "Elenchi",
  "Sąrašai",
  "Saraksti",
  "Listy",
  "Zoznamy",
  "Todos",
  "Da fare",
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
    tasks: new Set<string>(FORMER_TASK_BOARD_NAMES),
    correspondence: new Set<string>(),
  };
  for (const names of Object.values(VIEW_NAMES)) {
    sets.overview.add(names.overview);
    sets.table.add(names.table);
    sets.files.add(names.files);
    sets.tasks.add(names.tasks);
    sets.correspondence.add(names.correspondence);
  }
  return sets;
})();

/**
 * Old default task boards had no explicit kind filter because status-grouped
 * kanban implicitly selected tasks. Add the filter in the read model so a
 * user can convert the board to a table without documents suddenly appearing
 * or tasks disappearing.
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
    !DEFAULT_NAME_SETS.tasks.has(name) ||
    conditionIncludesKind(layout.filters, "task")
  ) {
    return layout;
  }

  return { ...layout, filters: taskBoardLayout().filters };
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
  lang,
  layoutType,
  name,
}: {
  lang: SupportedLang;
  layoutType: ViewLayoutType;
  name: string;
}): string => {
  const nameKey = BASE_LAYOUT_TYPE_TO_NAME_KEY[layoutType];
  if (nameKey === undefined || !DEFAULT_NAME_SETS[nameKey].has(name)) {
    return name;
  }
  return VIEW_NAMES[lang][nameKey];
};
