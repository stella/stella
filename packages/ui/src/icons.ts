/**
 * Every icon Stella draws, from one module (`@stll/ui/icons`).
 *
 * This is the only file allowed to import from `lucide-react`
 * (`no-direct-lucide-import` enforces it), so what a glyph means is decided
 * here once instead of at each call site.
 *
 * Adding an icon:
 * 1. Reuse first. If an entry below already names what you are drawing, use it.
 * 2. When the icon stands for a product concept (a skill, an AI action, a
 *    section of the app), add a semantic entry: a name for the concept, the
 *    lucide glyph behind it, and a one-line comment saying why that glyph. Two
 *    semantic entries may share a glyph only with a `sharedOnPurpose:` line
 *    naming the other entry and the reason (`icons.test.ts` checks this). A
 *    glyph that only one component may draw (because the component carries
 *    behaviour, such as `CopyButton` confirming in place) adds an
 *    `ownedBy: <Component> (<repo path>)` line; `no-unowned-icon` then
 *    rejects every import of the entry outside that file. A glyph with a
 *    semantic entry is never re-exported under its plain lucide name, so a
 *    call site has to pick the meaning it draws.
 * 3. Otherwise the icon is a plain re-export under its lucide name. Import it
 *    from here and run `bun scripts/codemod-icons.ts`, which rewrites any
 *    direct `lucide-react` import and regenerates the list at the bottom.
 *
 * Only ESM named re-exports live here, and the package marks nothing but its
 * CSS as having side effects, so a bundler keeps just the glyphs a page uses.
 */

import { createLucideIcon } from "lucide-react";
import type { LucideIcon } from "lucide-react";

// --- Semantic entries ------------------------------------------------------

// A skill or saved prompt is something the assistant has been taught, so it
// reads as a graduation cap; the book is the law and the wand is an AI action.
export { GraduationCapIcon as SkillIcon } from "lucide-react";
// An action the AI performs on the user's text or data (improve prompt,
// rewrite, refine a search, AI rename, summarize, auto-run).
export { WandSparklesIcon as AiActionIcon } from "lucide-react";
// The case-law section: its sidebar entry, landing page and research tool.
export { BookOpenIcon as CaseLawIcon } from "lucide-react";
// Starting a new AI chat: a chat bubble with a plus, the same glyph on every
// new-chat button, menu item and rail action.
export { MessageSquarePlusIcon as NewChatIcon } from "lucide-react";
// stella operating the user's own browser through the extension: a browser
// window, kept apart from the globe of web search and page fetches.
export { AppWindowMacIcon as BrowserControlIcon } from "lucide-react";
// Commenting on a document passage: a quoted bubble, so it never reads as
// starting a new AI chat.
export { MessageSquareQuoteIcon as AddCommentIcon } from "lucide-react";

// Copying to the clipboard from a button. The button confirms in place (the
// glyph turns into a check), so the glyph is drawn only by that button.
// ownedBy: CopyButton (packages/ui/src/components/copy-button.tsx)
export { CopyIcon as CopyToClipboardIcon } from "lucide-react";
// A copy action inside a menu or popover that closes on click, so the copy is
// confirmed with a toast instead of in place.
// sharedOnPurpose: CopyToClipboardIcon, the same action where an in-place check cannot be seen.
export { CopyIcon as CopyFromMenuIcon } from "lucide-react";
// Duplicating an item (a row, page, view, position): it makes a second item,
// not a clipboard copy.
// sharedOnPurpose: CopyToClipboardIcon, lucide's two-sheet glyph is the common duplicate mark.
// sharedOnPurpose: CopyFromMenuIcon, as above.
export { CopyIcon as DuplicateIcon } from "lucide-react";

// Single sign-on: signing in through the organization's own identity
// provider, so it reads as the organization's building. The sign-in button
// and a member's SSO sign-in method draw it.
export { Building2Icon as SsoIcon } from "lucide-react";
// A note, mark or annotation the whole organization sees, as opposed to the
// lock of a private one.
// sharedOnPurpose: SsoIcon, both stand for the organization itself.
export { Building2Icon as SharedWithOrganizationIcon } from "lucide-react";
// A public business registry and what is looked up in it (companies,
// registered organizations).
// sharedOnPurpose: SsoIcon, a registered organization is drawn as the same building.
// sharedOnPurpose: SharedWithOrganizationIcon, as above.
export { Building2Icon as BusinessRegistryIcon } from "lucide-react";

// Security: a person's sign-in, sessions and passkeys, and what the desktop
// app may reach on the computer.
export { ShieldIcon as SecurityIcon } from "lucide-react";
// Anonymization: names and identifiers kept out of what the AI and a
// connected client see. The chat toggle, the anonymized MCP address and the
// anonymizing tools draw it.
export { EyeOffIcon as AnonymizationIcon } from "lucide-react";
// Hiding something from view: a column, a property, a secret's characters,
// accepted items, a term the anonymization ignores.
// sharedOnPurpose: AnonymizationIcon, lucide's crossed eye is the common hide mark.
export { EyeOffIcon as HideIcon } from "lucide-react";

// Dictating a message: speech that becomes text in the message box. The
// mobile composer's round button shows it while there is nothing to send.
export { MicIcon as DictateIcon } from "lucide-react";

// A suggested next question under an answer: an arrow turning down from the
// answer into what comes after it. Draw it through DirectionalIcon so it
// turns the other way under RTL.
export { CornerDownRightIcon as FollowUpIcon } from "lucide-react";

// Finding a word in the table on screen: a lens over lines of text, so it
// never reads as a second copy of the search box above the table.
export { TextSearchIcon as FindInTableIcon } from "lucide-react";

// Opening a document's pages to reorder, rotate, crop or delete them: a stack
// of pages with no pen, so it never reads as signing the document.
export { FileStackIcon as EditPagesIcon } from "lucide-react";

// Sending a view into the side panel (move the main view to the side, open a
// reference or fork a chat there): the panel with a chevron pointing into it,
// so it never reads as the plain panel that shows or hides the side panel.
// Draw it through DirectionalIcon so it mirrors with the panel under RTL.
// Lucide has no glyph with the side panel shaded as the target, so this one is
// drawn here: lucide's panel-right frame, the panel tinted, and the chevron of
// panel-right-close pointing into it.
export const MoveToSideIcon: LucideIcon = /* @__PURE__ */ createLucideIcon(
  "move-to-side",
  [
    [
      "path",
      {
        d: "M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4z",
        fill: "currentColor",
        fillOpacity: "0.25",
        stroke: "none",
        key: "move-to-side-panel",
      },
    ],
    [
      "rect",
      {
        width: "18",
        height: "18",
        x: "3",
        y: "3",
        rx: "2",
        key: "move-to-side-frame",
      },
    ],
    ["path", { d: "M15 3v18", key: "move-to-side-divider" }],
    ["path", { d: "m8 9 3 3-3 3", key: "move-to-side-chevron" }],
  ],
);

// Leaves this app: another website, another program, the system's settings.
// For the website that means leaving stella. The mark mirrors itself under
// RTL, so the glyph is drawn only by it.
// ownedBy: LeavesAppMark (packages/ui/src/components/leaves-app-mark.tsx)
export { ArrowUpRightIcon as LeavesAppIcon } from "lucide-react";
/**
 * How `LeavesAppMark` draws its arrow, on the web and on the phone. Lucide's
 * diagonal arrow spans 10 of 24 units where the straight one spans 14, so it
 * reads smaller beside it. A tighter view box draws it at 12, which looks as
 * large, and the stroke is scaled back to the line every icon has.
 */
export const LEAVES_APP_DRAWING = {
  strokeWidth: (2 * 20) / 24,
  viewBox: "2 2 20 20",
} as const;
// Opens a page of stella in a new browser tab: a window with an arrow out of
// it. The control's spoken name says "new tab" as well.
export { ExternalLinkIcon as NewTabIcon } from "lucide-react";

// Published glyphs remain available to package consumers even when no
// repository component imports them.
export { DollarSignIcon, ScissorsIcon } from "lucide-react";

// --- Plain re-exports ------------------------------------------------------
// @generated-start by scripts/codemod-icons.ts: edit by importing a lucide name and rerunning it
export type { LucideIcon } from "lucide-react";
export {
  AccessibilityIcon,
  ActivityIcon,
  AlertCircleIcon,
  AlertTriangleIcon,
  AlignJustifyIcon,
  AlignLeftIcon,
  AppWindowIcon,
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowRightLeftIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  AtSignIcon,
  BabyIcon,
  BackpackIcon,
  BanIcon,
  BanknoteIcon,
  BatteryFullIcon,
  BellIcon,
  BellOffIcon,
  BlocksIcon,
  BoldIcon,
  BookTextIcon,
  BookmarkIcon,
  BookmarkPlusIcon,
  BoxesIcon,
  BracesIcon,
  BrainIcon,
  BuildingIcon,
  CableIcon,
  CalculatorIcon,
  CalendarClockIcon,
  CalendarIcon,
  CarFrontIcon,
  ChartCandlestickIcon,
  ChartColumnIcon,
  ChartLineIcon,
  ChartNoAxesColumnIcon,
  ChartPieIcon,
  ChartScatterIcon,
  CheckCheckIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChessKnightIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  ChevronsUpDownIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleHelpIcon,
  CircleIcon,
  CircleOffIcon,
  CircleUserRoundIcon,
  ClapperboardIcon,
  ClipboardCheckIcon,
  ClipboardCopyIcon,
  ClipboardIcon,
  ClipboardListIcon,
  Clock3Icon,
  ClockIcon,
  CloudIcon,
  CogIcon,
  CoinsIcon,
  Columns2Icon,
  Columns3Icon,
  CombineIcon,
  CommandIcon,
  CompassIcon,
  CopyPlusIcon,
  CornerDownLeftIcon,
  CpuIcon,
  CropIcon,
  DatabaseIcon,
  DownloadIcon,
  EditIcon,
  EllipsisIcon,
  EllipsisVerticalIcon,
  EqualIcon,
  EraserIcon,
  EyeIcon,
  FileAudioIcon,
  FileBadgeIcon,
  FileCheckIcon,
  FileCodeIcon,
  FileDiffIcon,
  FileDigitIcon,
  FileDownIcon,
  FileIcon,
  FileImageIcon,
  FileOutputIcon,
  FilePlus2Icon,
  FilePlusIcon,
  FileQuestionIcon,
  FileSearchIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  FileUpIcon,
  FilterIcon,
  FilterXIcon,
  FlagIcon,
  FlaskConicalIcon,
  FoldHorizontalIcon,
  FolderIcon,
  FolderInputIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  FolderSyncIcon,
  FolderTreeIcon,
  FootprintsIcon,
  FunctionSquareIcon,
  GanttChartIcon,
  GaugeIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  GitPullRequestIcon,
  GlobeIcon,
  GripVerticalIcon,
  HandCoinsIcon,
  HandshakeIcon,
  HardHatIcon,
  HashIcon,
  Heading1Icon,
  Heading2Icon,
  Heading3Icon,
  HelpCircleIcon,
  HighlighterIcon,
  HistoryIcon,
  HourglassIcon,
  HouseIcon,
  IdCardIcon,
  ImageIcon,
  ImageOffIcon,
  InboxIcon,
  InfoIcon,
  ItalicIcon,
  KanbanIcon,
  KeyRoundIcon,
  KeyboardIcon,
  LandmarkIcon,
  LanguagesIcon,
  LaptopIcon,
  LayersIcon,
  LayoutDashboardIcon,
  LayoutGridIcon,
  LayoutTemplateIcon,
  LeafIcon,
  LibraryBigIcon,
  LibraryIcon,
  LightbulbIcon,
  Link2Icon,
  LinkIcon,
  ListChecksIcon,
  ListFilterIcon,
  ListIcon,
  ListMinusIcon,
  ListOrderedIcon,
  ListTodoIcon,
  ListTreeIcon,
  ListXIcon,
  LoaderCircleIcon,
  LockIcon,
  LockKeyholeIcon,
  LockOpenIcon,
  LogOutIcon,
  LuggageIcon,
  MailIcon,
  MailOpenIcon,
  MapIcon,
  Maximize2Icon,
  MegaphoneIcon,
  MergeIcon,
  MessageCircleQuestionIcon,
  MessageSquareIcon,
  MessageSquareTextIcon,
  MessageSquareWarningIcon,
  MessagesSquareIcon,
  MicroscopeIcon,
  MilestoneIcon,
  Minimize2Icon,
  MinusIcon,
  MonitorIcon,
  MoonIcon,
  MoreHorizontalIcon,
  MoveUpRightIcon,
  NetworkIcon,
  NotebookPenIcon,
  PackageIcon,
  PaletteIcon,
  PanelLeftIcon,
  PanelRightIcon,
  PaperclipIcon,
  PauseIcon,
  PenIcon,
  PenLineIcon,
  PencilIcon,
  PencilLineIcon,
  PercentIcon,
  PhoneIcon,
  PiggyBankIcon,
  PinIcon,
  PinOffIcon,
  PlaneIcon,
  PlayIcon,
  PlugIcon,
  PlusIcon,
  PowerIcon,
  PresentationIcon,
  PrinterIcon,
  QuoteIcon,
  RadarIcon,
  Redo2Icon,
  RefreshCcwIcon,
  RefreshCwIcon,
  RepeatIcon,
  RotateCcwIcon,
  RotateCwIcon,
  RouteIcon,
  Rows2Icon,
  Rows3Icon,
  SaveIcon,
  ScanSearchIcon,
  ScanTextIcon,
  ScrollTextIcon,
  SearchIcon,
  SendIcon,
  ServerIcon,
  Settings2Icon,
  ShapesIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  ShipIcon,
  ShoppingCartIcon,
  SigmaIcon,
  SignatureIcon,
  SirenIcon,
  SlashIcon,
  SlidersHorizontalIcon,
  SmartphoneIcon,
  SparklesIcon,
  SpeechIcon,
  SplitIcon,
  SquareCheckIcon,
  SquareIcon,
  SquareMinusIcon,
  SquarePenIcon,
  StampIcon,
  StarIcon,
  StarOffIcon,
  StethoscopeIcon,
  StickyNoteIcon,
  StrikethroughIcon,
  SunIcon,
  SwordsIcon,
  TableIcon,
  TabletIcon,
  TagIcon,
  TagsIcon,
  TextIcon,
  TextQuoteIcon,
  ToggleLeftIcon,
  Trash2Icon,
  TrashIcon,
  TreeDeciduousIcon,
  TrendingDownIcon,
  TriangleAlertIcon,
  TrophyIcon,
  TruckIcon,
  TypeIcon,
  UmbrellaIcon,
  UnderlineIcon,
  Undo2Icon,
  UndoIcon,
  UnfoldHorizontalIcon,
  UngroupIcon,
  UploadIcon,
  UserCheckIcon,
  UserIcon,
  UserPlusIcon,
  UserRoundIcon,
  UsersIcon,
  VideoIcon,
  WavesIcon,
  WheatIcon,
  WifiIcon,
  WindIcon,
  WorkflowIcon,
  WrapTextIcon,
  WrenchIcon,
  XCircleIcon,
  XIcon,
  XSquareIcon,
  ZapIcon,
  ZoomInIcon,
} from "lucide-react";
// @generated-end
