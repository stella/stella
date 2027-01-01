// Which native markup each `@stll/ui` module replaces.
//
// Every module `packages/ui/package.json` exports has exactly one row here,
// keyed by its subpath with the grouped `components/`, `hooks/` and `lib/`
// aliases folded onto the flat name they duplicate. A row is one of:
//
//   native        the component replaces native markup; `no-native-ui`
//                 generates `no-native-ui/no-native-<module>` from `patterns`
//                 and points the reader at `use`. `owners` names the files
//                 that render that markup themselves, each with a reason.
//   owned         an existing rule already forbids the native markup this
//                 component replaces; `rule` names it, so the census does not
//                 grow a second rule for the same thing.
//   no-native     a component with no native counterpart to forbid; `reason`
//                 says why.
//   not-component the export is a hook, helper, token set or stylesheet.
//
// `.oxlint-plugins/__tests__/no-native-ui-registry.test.ts` fails when an
// export has no row, a row names no export, a generated rule is not enabled
// for product code, an owned rule is not configured, or a generated rule has
// no passive fixture line.
//
// This module has no default export: the rule census imports every top-level
// module here and counts only the ones that export a plugin.

/** Native markup that hand-rolls what a component provides. */
export type NativePatterns = {
  /** Intrinsic elements (`<hr>`, `<select>`), matched by exact tag name. */
  readonly elements?: readonly string[];
  /**
   * Literal `role` values on any element, the design system's included: a
   * `<Button role="switch">` hand-rolls a switch as surely as a `<div>` does.
   * Both branches of a ternary are read.
   */
  readonly roles?: readonly string[];
  /**
   * Roles read from the web `role` attribute only. React Native has no anchor
   * element: its inline link is a `<Text accessibilityRole="link">`, which is
   * what that renderer is for, so `accessibilityRole` leaves these alone.
   */
  readonly webRoles?: readonly string[];
  /**
   * `type` values on `<input>` and on the `@stll/ui` `Input`, which forwards
   * `type` to the native control it renders.
   */
  readonly inputTypes?: readonly string[];
  /** Attributes on intrinsic elements that switch on native behaviour. */
  readonly attributes?: readonly NativeAttribute[];
};

export type NativeAttribute = {
  /** Matched case-insensitively, so `popoverTarget` and `popovertarget` agree. */
  readonly name: string;
  /** Literal values that count; every value counts when omitted. */
  readonly values?: readonly string[];
  /** Intrinsic elements on which the attribute means something else. */
  readonly exceptOn?: readonly string[];
};

/** Files that render the markup themselves, and why they may. */
export type NativeOwners = {
  readonly files: readonly string[];
  readonly reason: string;
};

export type NoNativeUiEntry =
  | {
      readonly kind: "native";
      /** What to render instead, as the message prints it. */
      readonly use: string;
      readonly patterns: NativePatterns;
      /** The files oxlint.config.ts leaves out of this rule. */
      readonly owners?: readonly NativeOwners[];
      /** The rollout in scripts/guard-rollouts that decides which lines count. */
      readonly rollout?: string;
    }
  | { readonly kind: "owned"; readonly rule: string; readonly reason: string }
  | { readonly kind: "no-native"; readonly reason: string }
  | { readonly kind: "not-component"; readonly reason: string };

const native = (use: string, patterns: NativePatterns) =>
  ({ kind: "native", use, patterns }) as const;

const owned = (rule: string, reason: string) =>
  ({ kind: "owned", rule, reason }) as const;

const noNative = (reason: string) => ({ kind: "no-native", reason }) as const;

const notComponent = (reason: string) =>
  ({ kind: "not-component", reason }) as const;

/** The rule id `no-native-ui` generates for one module. */
export const nativeRuleName = (module: string): string => `no-native-${module}`;

export const NO_NATIVE_UI_PLUGIN = "no-native-ui";

export const nativeRuleId = (module: string): string =>
  `${NO_NATIVE_UI_PLUGIN}/${nativeRuleName(module)}`;

const DATE_INPUT_RULE = "no-raw-date-input/no-raw-date-input";
const FILE_INPUT_RULE = "no-raw-file-input/no-raw-file-input";
const LOADER_RULE = "no-adhoc-loader/no-adhoc-loader";
const OVERFLOW_RULE = "no-raw-overflow-scroll/no-raw-overflow-scroll";
const AVATAR_RULE = "no-raw-user-avatar-primitive/no-raw-user-avatar-primitive";

export const NO_NATIVE_UI_REGISTRY = {
  ".": notComponent("the package barrel; each module has its own row"),
  accordion: native(
    "Disclosure from @stll/ui/disclosure or Collapsible from @stll/ui/collapsible for one disclosure, or Accordion " +
      "from @stll/ui/accordion for a set of sections",
    { elements: ["details", "summary"] },
  ),
  "action-row": noNative(
    "sets one density for a row of small actions; its controls are Buttons",
  ),
  "ai-label": noNative(
    "words marking AI-generated content; their card is a dotted detail",
  ),
  "alert-dialog": native("AlertDialog from @stll/ui/alert-dialog", {
    roles: ["alertdialog"],
  }),
  "animated-count": noNative("animates a number's digits"),
  "animated-preview": noNative(
    "cross-fades a feature preview's stages; HTML has no element for it",
  ),
  "application-rail": noNative("app navigation chrome built from Button"),
  "attributed-name": noNative(
    "a heading's words with who wrote them; HTML has no element for authorship",
  ),
  "auth-sky.logic": notComponent("sign-in sky phases by local hour"),
  avatar: owned(AVATAR_RULE, "user avatars render through UserIdentity"),
  badge: noNative(
    "HTML has no badge element or role; a hand-styled pill is a span no " +
      "lexical pattern tells apart from other inline text",
  ),
  "bidi-text": owned(
    "require-dir-on-rendered-name/require-dir-on-rendered-name",
    "raw <bdi>, <bdo> and dir on rendered names are reported there",
  ),
  "brand-icons": noNative("third-party brand artwork drawn as SVG"),
  breadcrumb: noNative(
    "HTML has no breadcrumb element or role; a hand-rolled trail is links " +
      "and separators no lexical pattern tells apart from other link rows",
  ),
  "browser-clock": notComponent("a test clock for browser tests"),
  // A role="link" span is the same hand-rolled control: Button with
  // `render={<Link />}`, or a router Link or <a href> on its own.
  "button-classes": notComponent("the button's class names, for static pages"),
  button: native(
    "Button from @stll/ui/button, or a router Link (Button render={<Link />} to look like one) for a link",
    {
      elements: ["button"],
      roles: ["button"],
      webRoles: ["link"],
      inputTypes: ["button", "image", "reset", "submit"],
    },
  ),
  "calendar-primitives": owned(
    DATE_INPUT_RULE,
    "the native date pickers are reported there",
  ),
  "resource-calendar": owned(
    DATE_INPUT_RULE,
    "the native date pickers are reported there",
  ),
  "resource-calendar.logic": notComponent(
    "resource calendar placement helpers",
  ),
  "capped-items": noNative(
    "the first rows of a list and the row that shows the rest; its button is a Button",
  ),
  checkbox: native("Checkbox from @stll/ui/checkbox", {
    roles: ["checkbox"],
    inputTypes: ["checkbox"],
  }),
  "color-picker": native("ColorPicker from @stll/ui/color-picker", {
    inputTypes: ["color"],
  }),
  collapsible: owned(
    nativeRuleId("accordion"),
    "one disclosure; native details and summary are the accordion rule's",
  ),
  combobox: native("Combobox from @stll/ui/combobox", {
    elements: ["datalist"],
    roles: ["combobox"],
  }),
  command: owned(
    nativeRuleId("combobox"),
    "a command palette is a combobox over actions",
  ),
  composer: noNative("the chat composer surface"),
  "composer-frame": noNative(
    "the composer box; its text field is the textarea rule's",
  ),
  "composer-tokens": notComponent("composer style tokens"),
  "contact-mark": owned(
    "no-hand-rolled-contact-mark/no-hand-rolled-contact-mark",
    "a glyph chosen on the contact's type is reported there",
  ),
  "context-menu": owned(
    nativeRuleId("menu"),
    "a context menu is a menu opened by the pointer",
  ),
  "control-face": noNative("unavailable faces of controls for loading views"),
  "control-size": notComponent("control size tokens"),
  "brand-opening": noNative("the first picture someone sees of stella"),
  "copy-button": noNative(
    "a Button with clipboard feedback; its markup is the button rule's",
  ),
  "court-badge": noNative("a domain badge for a court"),
  "court-filter": noNative(
    "a court picker composed from shared fields and controls",
  ),
  "data-table": owned(
    nativeRuleId("table"),
    "native table markup is reported by the table rule",
  ),
  "date-picker-popover": owned(
    DATE_INPUT_RULE,
    "the native date pickers are reported there",
  ),
  "date-range-filter": owned(
    "no-hand-built-date-range-filter/no-hand-built-date-range-filter",
    "hand-built range filters are reported there",
  ),
  "day-calendar": owned(
    DATE_INPUT_RULE,
    "the native date pickers are reported there",
  ),
  "day-calendar.logic": notComponent(
    "day calendar layout and snapping helpers",
  ),
  "decision-bar": owned(
    "decision-bar-owns-choices/decision-bar-owns-choices",
    "the decision rule groups choices in one shared bar",
  ),
  "destructive-action-confirmation": owned(
    "eslint/no-alert",
    "the browser's confirm() dialog is reported there",
  ),
  "destructive-confirm-dialog": owned(
    "eslint/no-alert",
    "the browser's confirm(), alert() and prompt() dialogs are reported there",
  ),
  "details-grid": native("DetailsGrid from @stll/ui/details-grid", {
    elements: ["dl", "dt", "dd"],
  }),
  "details-list-face": noNative(
    "the fixed horizontal detail list and row used during loading",
  ),
  dialog: native("Dialog from @stll/ui/dialog", {
    elements: ["dialog"],
    roles: ["dialog"],
    attributes: [{ name: "aria-modal" }],
  }),
  "dialog-context": owned(
    nativeRuleId("dialog"),
    "dialog focus context provider; native dialogs are the dialog rule's",
  ),
  "directional-icon": noNative("mirrors an icon under a right-to-left UI"),
  "disabled-control": notComponent("a disabled-state check for DOM tests"),
  disclosure: owned(
    nativeRuleId("accordion"),
    "a single native disclosure shares the accordion rule for details and summary",
  ),
  "disclosure-chevron": noNative(
    "the mark of content that opens in place; its trigger is the disclosure's",
  ),
  "dotted-detail": noNative(
    "words whose dotted rule opens a small card; its trigger is the popover's",
  ),
  "document-identity-badge": noNative("a domain badge for a document"),
  "document-mark": noNative("file format artwork drawn as SVG"),
  "document-mark-artwork": notComponent("the file marks' drawing"),
  "document-identity-badge.logic": notComponent("badge formatting helpers"),
  "duration-field": noNative(
    "no native control takes a duration; the text input inside is Input's",
  ),
  "editable-target": notComponent("tells a field a person writes in"),
  effects: notComponent("the sanctioned React effect hooks"),
  "effects-dom": notComponent("hooks that keep state observed from the DOM"),
  "effects-refs": notComponent("a stable composition of refs"),
  "entity-actions": owned(
    "no-raw-context-menu/no-raw-context-menu",
    "hand-written contextmenu handlers are reported there",
  ),
  field: owned(
    nativeRuleId("label"),
    "Field pairs a Label with a control; the native label is the label rule's",
  ),
  "field-trigger": notComponent("shared field trigger style tokens"),
  "file-input": owned(FILE_INPUT_RULE, "native file inputs are reported there"),
  "file-picker": notComponent(
    "an imperative file chooser; native file inputs are no-raw-file-input's",
  ),
  "file-size": notComponent("byte size formatting"),
  form: native("Form from @stll/ui/form", { elements: ["form"] }),
  frame: noNative("a layout surface with header and footer slots"),
  "fluted-glass": owned(
    "no-coloured-gradient/no-coloured-gradient",
    "a coloured backdrop of a screen's own is reported there",
  ),
  "fluted-glass-artwork": notComponent("the brand glass's drawing"),
  heading: owned(
    "heading-owner/heading-owner",
    "a heading element styled by hand is reported there",
  ),
  "highlighted-textarea": owned(
    nativeRuleId("textarea"),
    "the textarea rule owns native editing; this component couples its highlighted text layer",
  ),
  "horizontal-scroller": owned(
    OVERFLOW_RULE,
    "raw overflow scrolling is reported there",
  ),
  icons: owned(
    "no-direct-lucide-import/no-direct-lucide-import",
    "glyphs come from @stll/ui/icons, never the icon library directly",
  ),
  "icon-row": noNative(
    "a card's row of tile, title and end; its parts have their own rules",
  ),
  "identity-text": noNative(
    "a clipped name that discloses its full text in a tooltip",
  ),
  "inline-drop-indicator": noNative("a drag-and-drop insertion marker"),
  "inline-overflow": notComponent("the overflow policy of a single-line row"),
  "inline-rename": owned(
    "no-ad-hoc-inline-rename/no-ad-hoc-inline-rename",
    "hand-rolled rename inputs are reported there",
  ),
  "inline-reorder": notComponent("keyboard reordering helpers"),
  initials: notComponent("initials derivation"),
  input: native("Input from @stll/ui/input", { elements: ["input"] }),
  "input-group": owned(
    nativeRuleId("input"),
    "InputGroup decorates Input; the native input is the input rule's",
  ),
  "input-otp": native("InputOTP from @stll/ui/input-otp", {
    attributes: [{ name: "autoComplete", values: ["one-time-code"] }],
  }),
  "input-otp-face": noNative("presentational one-time code group and slots"),
  inspector: noNative("the inspector panel layout"),
  kanban: noNative("a board layout"),
  "kanban-card-shell": noNative("a board card's frame"),
  "kanban-column-header-shell": noNative(
    "a board column header's row, without its cut text",
  ),
  "kanban-grouping": noNative("how a board resolves its columns"),
  kbd: noNative(
    "key caps; a rule for raw <kbd> follows once the existing key hints " +
      "render through Kbd, so it lands without a backlog",
  ),
  label: native("Label from @stll/ui/label", { elements: ["label"] }),
  landing: noNative("landing page sections"),
  "landing-shell": noNative("the landing layout and its pending pieces"),
  "layout-tokens": notComponent("inspector layout tokens"),
  "leaves-app-drawing": notComponent("the size and line of the leaving arrow"),
  "leaves-app-mark": noNative("the mark of a control that leaves the app"),
  list: noNative(
    "grouped settings rows; a plain <ul> or <ol> is ordinary markup",
  ),
  "list-shell": noNative("the grouped list's shell and its pending rows"),
  loader: owned(LOADER_RULE, "hand-rolled spinners are reported there"),
  "matter-colors": notComponent("matter colour tokens"),
  "matter-icon": owned(
    "no-direct-matter-glyph/no-direct-matter-glyph",
    "the raw matter glyph is reported there",
  ),
  "matter-option-label": owned(
    "require-matter-option-label/require-matter-option-label",
    "options listing a matter by name are reported there",
  ),
  "matter-picker-popover": noNative(
    "a searchable matter popover built from Popover, SearchField and MatterOptionLabel",
  ),
  menu: native("Menu from @stll/ui/menu", {
    elements: ["menu"],
    roles: ["menu", "menubar", "menuitem", "menuitemcheckbox", "menuitemradio"],
  }),
  "menu-section": owned(
    nativeRuleId("menu"),
    "a labelled group inside Menu; native menus are the menu rule's",
  ),
  "middle-truncate": noNative(
    "a truncated name; plain text cut at its end is the other rule's",
  ),
  "native-context-menu": notComponent(
    "decides when a right-click keeps the native menu",
  ),
  "notification-history": notComponent("notification page and cursor helpers"),
  "notification-panel": noNative(
    "a notification history built from Button and Popover",
  ),
  "number-input": native("NumberInput from @stll/ui/number-input", {
    roles: ["spinbutton"],
    inputTypes: ["number"],
  }),
  "option-color": notComponent("option colour tokens"),
  "orientation-gate": noNative(
    "a prompt to turn a phone sideways; HTML has no element or role for it",
  ),
  "orientation-gate-face": noNative(
    "the orientation gate's first-paint layout for a loading view",
  ),
  "outcome-screen-face": noNative(
    "the shared first-paint layout for a callback result",
  ),
  "outcome-screen": noNative(
    "the screen a finished flow ends on; a hand-built one is " +
      "no-adhoc-outcome-screen's",
  ),
  "outline-rail": noNative("document outline navigation built from Button"),
  "overlay-layer": notComponent("overlay stacking tokens"),
  pagination: noNative(
    "HTML has no pagination element or role; a hand-rolled pager is " +
      "buttons and text no lexical pattern tells apart from other button rows",
  ),
  "pane-width": notComponent("inspector pane width policy"),
  "panel-inset": notComponent("panel spacing tokens"),
  popover: native("Popover from @stll/ui/popover", {
    attributes: [{ name: "popover" }, { name: "popoverTarget" }],
  }),
  "positioner-sizing": notComponent("popup sizing helpers"),
  "preview-card": owned(
    nativeRuleId("popover"),
    "a hover-opened popover; the native popover is the popover rule's",
  ),
  "preview-pane": noNative("a menu preview layout"),
  prose: owned(
    "narrative-prose-component/require-prose",
    "narrative paragraphs outside Prose are reported there",
  ),
  "reorder-handle": noNative("a drag handle with keyboard and menu moves"),
  "review-author-avatar": owned(
    AVATAR_RULE,
    "author avatars render through the avatar owner",
  ),
  "review-comment-card": noNative("a review comment presentation"),
  "review-decision-actions": noNative("review accept and reject actions"),
  "review-diff-text": noNative("tracked-change text presentation"),
  "review-out-of-date-notice": noNative("a review staleness notice"),
  "review-severity-dot": noNative("a review severity marker"),
  "review-status-badge": noNative("a review status badge"),
  "review-word-diff": notComponent("word diff computation"),
  "rows-shell": noNative("the loading layout of grouped web and desktop rows"),
  rows: noNative(
    "grouped item rows on one surface; their list has no native counterpart",
  ),
  "run-state-mark": owned(
    "no-hand-drawn-run-state/no-hand-drawn-run-state",
    "a run state drawn outside the mark is reported there",
  ),
  "scroll-area": owned(
    OVERFLOW_RULE,
    "raw overflow scrolling is reported there",
  ),
  "scroll-edge-fade": notComponent("scroll edge mask helpers"),
  "sideways-scroller": notComponent("sideways scroller marker attribute"),
  "scroll-to-top": noNative(
    "a floating Button bound to a scroll container; its markup is the button rule's",
  ),
  "search-field": owned(
    nativeRuleId("input"),
    "a raw search input is reported by the input rule, a decorated Input by " +
      "no-decorated-search-input",
  ),
  "secret-input": native("SecretInput from @stll/ui/secret-input", {
    inputTypes: ["password"],
  }),
  "segmented-icon-toggle": noNative(
    "an icon ToggleGroup; native radio groups have no @stll/ui counterpart " +
      "yet, so radios stay allowed",
  ),
  select: native("Select from @stll/ui/select", {
    elements: ["select", "option", "optgroup"],
    roles: ["listbox", "option"],
  }),
  separator: native("Separator from @stll/ui/separator", {
    elements: ["hr"],
    roles: ["separator"],
  }),
  settings: noNative(
    "settings sections and rows; their grouped list has no native counterpart",
  ),
  sheet: owned(
    nativeRuleId("dialog"),
    "a sheet is an edge-anchored dialog; native dialogs are the dialog rule's",
  ),
  sidebar: noNative("app navigation chrome"),
  "setup-arrival": noNative("the picture of an item filed in its matter"),
  "setup-choice": owned(
    "no-hand-rolled-setup-choice/no-hand-rolled-setup-choice",
    "a radio card drawn by hand in a setup screen is reported there",
  ),
  "setup-cover": noNative("the picture and title a sign-in opens with"),
  "setup-frame": noNative(
    "a setup screen's picture side, its title and its closing row",
  ),
  "setup-screen": noNative(
    "a setup screen's row of actions; each action is the button rule's",
  ),
  "setup-screen-checks": notComponent(
    "checks of a setup screen for browser tests",
  ),
  "setup-stage": noNative("the parts a setup picture is drawn from"),
  "sidebar-preview-frame": noNative("a picture of the app's sidebar"),
  "sidebar-sizing": notComponent("shared sidebar width and cookie constants"),
  "skill-icon": notComponent("the closed set of skill icon names"),
  "skill-mark": noNative("a skill's glyph and tile have no HTML counterpart"),
  skeleton: owned(
    LOADER_RULE,
    "hand-rolled pulsing placeholders are reported there",
  ),
  "shadows-theme.css": notComponent(
    "Tailwind theme registrations for the shared shadow tokens",
  ),
  "text-scale-theme.css": notComponent(
    "Tailwind theme registrations for the shared text-size tokens",
  ),
  motion: notComponent("shared easing curve constants for JS animation APIs"),
  "motion-theme.css": notComponent(
    "Tailwind theme registrations for the shared easing curves",
  ),
  "soft-surface.css": notComponent("the classes of see-through surfaces"),
  sparkline: noNative(
    "a small trend line; hand-drawn SVG has no single tag to point at",
  ),
  "speech-level": notComponent("speech level and colour calculations"),
  "split-button": noNative(
    "a Button and a Menu side by side; each part has its own rule",
  ),
  "status-mark": noNative("a status glyph"),
  "stella-mark": owned(
    "no-placeholder-stella-mark/no-placeholder-stella-mark",
    "placeholder marks are reported there",
  ),
  "stella-wordmark": noNative("the product wordmark"),
  "step-progress": owned(
    "no-hand-built-step-marker/no-hand-built-step-marker",
    "hand-built step markers are reported there",
  ),
  "step-progress-face": noNative(
    "the step progress without steps to open, for a loading view",
  ),
  steps: owned(
    "no-hand-built-step-marker/no-hand-built-step-marker",
    "hand-built step markers are reported there",
  ),
  "swap-text": noNative("animates between two strings"),
  switch: native("Switch from @stll/ui/switch", { roles: ["switch"] }),
  table: native("Table from @stll/ui/table", {
    elements: ["table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td"],
    roles: [
      "table",
      "grid",
      "row",
      "rowgroup",
      "cell",
      "gridcell",
      "columnheader",
      "rowheader",
    ],
  }),
  "table-chart": noNative("a chart drawn from table data"),
  "table-shell": owned(
    nativeRuleId("table"),
    "native table markup is reported by the table rule",
  ),
  tabs: native("Tabs from @stll/ui/tabs", {
    roles: ["tablist", "tab", "tabpanel"],
  }),
  "tap-targets": notComponent("a tap-collision probe for browser tests"),
  "task-name": noNative("renders a task's name through BidiText"),
  text: noNative(
    "text in one of the design system's roles; a <span> or <p> is ordinary " +
      "markup on the web",
  ),
  "text-mark": owned(
    "no-ad-hoc-text-mark/no-ad-hoc-text-mark",
    "raw <mark> and hand-styled marks are reported there",
  ),
  textarea: native("Textarea from @stll/ui/textarea", {
    elements: ["textarea"],
  }),
  "theme.css": notComponent("the design-system stylesheet"),
  "time-field": owned(
    DATE_INPUT_RULE,
    "the native time inputs are reported there",
  ),
  toast: owned(
    "stella-toast/stella-toast",
    "toasts go through stellaToast; the browser's alert() is no-alert's",
  ),
  toggle: owned(
    nativeRuleId("button"),
    "a pressed-state Button; a native button with aria-pressed is the " +
      "button rule's",
  ),
  "toggle-group": owned(
    nativeRuleId("button"),
    "a row of Toggles; their native buttons are the button rule's",
  ),
  "toolbar-icon-action": owned(
    nativeRuleId("button"),
    "an icon Button with a tooltip; the native button is the button rule's",
  ),
  tooltip: native("Tooltip from @stll/ui/tooltip", {
    roles: ["tooltip"],
    attributes: [
      {
        name: "title",
        // A frame's title names it for assistive technology, an abbreviation
        // carries its expansion, and a stylesheet link its alternate-set name;
        // none of them is a hover hint.
        exceptOn: ["abbr", "iframe", "link", "style"],
      },
    ],
  }),
  "touch-target": notComponent("the coarse-pointer touch reach token"),
  "truncated-text": owned(
    nativeRuleId("tooltip"),
    "a title on truncated text is reported by the tooltip rule",
  ),
  "truncated-text-face": noNative(
    "cut text's box without its hint, for loading views",
  ),
  "typed-character": notComponent("keystroke classification"),
  "use-contained-handler": notComponent("a React hook"),
  "use-content-dir": notComponent("a React hook"),
  "use-inline-overflow": notComponent("a React hook"),
  "use-latest": notComponent("a React hook"),
  "use-mobile": notComponent("a React hook"),
  "use-prefers-reduced-motion": notComponent("a React hook"),
  "use-screen-height": notComponent("a React hook"),
  "use-viewport-width": notComponent("a React hook"),
  utils: notComponent("class name helpers"),
  "view-toolbar": noNative(
    "a view's filter row; ARIA toolbars have no general @stll/ui primitive",
  ),
  "view-toolbar-shell": noNative(
    "the view chrome's rows without their controls, for loading views",
  ),
  week: notComponent("week arithmetic"),
  // A page has one main landmark, and the frame around it draws it. A view that
  // draws its own nests a second one inside the frame's.
  "workspace-shell": {
    ...native(
      "WorkspaceShell from @stll/ui/workspace-shell around the page, which " +
        "owns its one main landmark, and a div or section inside it",
      { elements: ["main"], roles: ["main"] },
    ),
    rollout: "one-main-landmark",
    owners: [
      {
        files: ["apps/web/src/routes/-protected-pending-skeleton.tsx"],
        reason: "stands in for the shell while the shell loads",
      },
      {
        files: [
          "apps/web/src/components/page-main.tsx",
          "apps/web/src/components/setup/onboarding-layout.pending.tsx",
          "apps/web/src/routes/-auth-frame.pending.tsx",
          "apps/web/src/routes/-invoice-link.pending.tsx",
          "apps/web/src/routes/dev/-dev.pending.tsx",
        ],
        reason: "a whole page of its own; no shell stands around it",
      },
      {
        files: [
          "apps/desktop/src/activity/ActivityApp.tsx",
          "apps/desktop/src/clipboard/ClipboardApp.tsx",
          "apps/desktop/src/clipboard/ClipboardEditor.tsx",
          "apps/desktop/src/dictation/DictationFixApp.tsx",
          "apps/desktop/src/dictation/DictationPreviewApp.tsx",
          "apps/desktop/src/mainview/App.tsx",
          "apps/desktop/src/mainview/DictationNoticeApp.tsx",
          "apps/desktop/src/mainview/main.tsx",
          "apps/desktop/src/onboarding/AccessibilityGuideApp.tsx",
          "apps/desktop/src/onboarding/OnboardingApp.tsx",
          "apps/desktop/src/registry/RegistrySearch.tsx",
          "apps/desktop/src/transcribe/TranscribeApp.tsx",
        ],
        reason: "a desktop window is a document of its own, without the shell",
      },
      {
        files: [
          "packages/mcp-apps/src/case-law-results/view.tsx",
          "packages/mcp-apps/src/citation-graph/app.tsx",
          "packages/mcp-apps/src/decision-reader/view.tsx",
          "packages/mcp-apps/src/document-upload/view.tsx",
          "packages/mcp-apps/src/file-comparison/view.tsx",
          "packages/mcp-apps/src/statute-timeline/app.tsx",
        ],
        reason: "an MCP app is a document of its own in the client's frame",
      },
      {
        files: ["apps/playground/src/App.tsx"],
        reason: "the playground is one page and draws its own frame",
      },
    ],
  },
} as const satisfies Record<string, NoNativeUiEntry>;

type Registry = typeof NO_NATIVE_UI_REGISTRY;

/**
 * What a component is in the React Native app (apps/mobile), the registry's
 * second column. Every component row has one:
 *
 *   renderer   `<module>.native.tsx` renders the component's shared contract
 *              and package.json resolves the module to it under the
 *              `react-native` condition. `replaces` lists the React Native
 *              components (imported from "react-native") the app must not
 *              render in its place; the module's `no-native-<module>` rule
 *              reports them in apps/mobile. `TextInput[multiline]` names a
 *              TextInput with a `multiline` attribute, which a plain
 *              `TextInput` entry then leaves to that rule.
 *   web-only   no native renderer; `reason` says why a phone does without.
 *
 * The registry test fails when a component has neither, when a renderer has
 * no `react-native` export or a web-only module has one, or when two rules
 * claim one React Native component.
 */
export type ReactNativeColumn =
  | {
      readonly kind: "renderer";
      readonly use: string;
      readonly replaces: readonly string[];
    }
  | { readonly kind: "web-only"; readonly reason: string };

const renderer = (use: string, replaces: readonly string[]) =>
  ({ kind: "renderer", use, replaces }) as const;

const webOnly = (reason: string) => ({ kind: "web-only", reason }) as const;

/** The modules whose row is a component (not a hook, helper or token set). */
export type ComponentModule = {
  [Module in keyof Registry]: Registry[Module]["kind"] extends "not-component"
    ? never
    : Module;
}[keyof Registry];

export const NO_NATIVE_UI_REACT_NATIVE = {
  accordion: webOnly(
    "a phone discloses a section by navigating to it or through a native list section; the app has no disclosure row yet",
  ),
  "action-row": webOnly(
    "sizes the web's compact action rows by pointer density; the app lays out its rows with native touch targets",
  ),
  "ai-label": webOnly(
    "marks AI output in the web's review surfaces, which the app does not show",
  ),
  "alert-dialog": webOnly(
    "a phone confirms through the platform's own alert (Alert.alert), which needs no wrapper",
  ),
  "animated-count": webOnly(
    "a web number animation; the app shows counts as plain text",
  ),
  "animated-preview": webOnly(
    "a web feature preview animation; the app plays no feature previews",
  ),
  "application-rail": webOnly(
    "the web's navigation chrome; the app navigates with the platform's tab bar",
  ),
  "attributed-name": webOnly(
    "names AI-written sections in the web reader's contents list, which the app does not show",
  ),
  avatar: webOnly("the app shows no user avatars yet"),
  badge: webOnly("a web status pill; the app shows no badges yet"),
  "bidi-text": webOnly(
    "React Native lays out bidirectional text through the platform; there is no <bdi> to wrap",
  ),
  "brand-icons": renderer("Sign-in marks from @stll/ui/brand-icons", []),
  breadcrumb: webOnly("a phone navigates with a back stack, not a trail"),
  button: renderer("Button from @stll/ui/button", [
    "Pressable",
    "TouchableOpacity",
    "TouchableHighlight",
    "TouchableWithoutFeedback",
    "TouchableNativeFeedback",
    "Button",
  ]),
  "calendar-primitives": webOnly(
    "the parts of the web's calendars; the app has no calendar view",
  ),
  "capped-items": webOnly(
    "its button and focus handling are the web's; the app has no capped lists yet",
  ),
  checkbox: webOnly(
    "iOS has no checkbox control; a binary choice on a phone is a Switch",
  ),
  collapsible: webOnly(
    "a phone discloses details by navigating to them; the app has no disclosure row yet",
  ),
  "color-picker": webOnly("the app does not edit colours"),
  combobox: webOnly(
    "a phone picks from a list on its own screen or sheet (a searchable list), not a dropdown",
  ),
  command: webOnly(
    "the app's palette is a sheet of Button rows over a search Input",
  ),
  composer: webOnly(
    "the web's rich-text composer and its menus; the app's composer renders through ComposerFrame with Textarea and Button",
  ),
  // The frame replaces a hand-built row of Views, which
  // no-control-beside-textbox reports, not one React Native component.
  "composer-frame": renderer("ComposerFrame from @stll/ui/composer-frame", []),
  "contact-mark": renderer("ContactMark from @stll/ui/contact-mark", []),
  "context-menu": webOnly(
    "a phone opens a context menu through the platform (expo-router Link.Menu)",
  ),
  "control-face": webOnly(
    "faces for the web's server-painted loading views; the app has none",
  ),
  "brand-opening": webOnly("the phone opens on its launch screen"),
  "copy-button": webOnly(
    "a Button with clipboard feedback the app does not offer yet",
  ),
  "court-badge": webOnly("a web review badge the app does not show"),
  "court-filter": webOnly(
    "the web's case-law court filter; the app has no search filters",
  ),
  "data-table": webOnly("a phone lists records in rows, not a table"),
  "date-picker-popover": webOnly(
    "a phone picks a date with the platform's picker",
  ),
  "date-range-filter": webOnly("the app has no date-range filters"),
  "day-calendar": webOnly("the web's day grid; the app has no calendar view"),
  "decision-bar": renderer("DecisionBar from @stll/ui/decision-bar", []),
  "destructive-action-confirmation": webOnly(
    "a phone confirms through the platform's own alert",
  ),
  "destructive-confirm-dialog": webOnly(
    "a phone confirms through the platform's own alert",
  ),
  "details-list-face": webOnly(
    "the phone presents account details in native rows",
  ),
  "details-grid": webOnly(
    "a phone stacks labelled values as rows, not a definition grid",
  ),
  dialog: webOnly(
    "a phone presents modal content as a page sheet (@stll/ui/sheet), which owns the platform's Modal",
  ),
  "dialog-context": webOnly(
    "web dialog focus context; the phone uses native Modal via @stll/ui/sheet",
  ),
  "directional-icon": webOnly(
    "React Native mirrors layout for right-to-left itself",
  ),
  disclosure: webOnly("the browser owns the native details element"),
  "disclosure-chevron": webOnly(
    "it reads the web trigger's open state; a phone row draws its own chevron",
  ),
  "dotted-detail": renderer("DottedDetail from @stll/ui/dotted-detail", []),
  "document-identity-badge": webOnly(
    "a web review badge the app does not show",
  ),
  "document-mark": renderer("DocumentMark from @stll/ui/document-mark", []),
  "duration-field": webOnly("the app has no form that takes a duration"),
  "entity-actions": webOnly(
    "a phone opens an object's actions through the platform (expo-router Link.Menu) or a swipe row",
  ),
  field: webOnly(
    "the app labels a control with Text above it; there is no <label> element to pair",
  ),
  "file-input": webOnly(
    "a phone picks files through the platform's document picker",
  ),
  "fluted-glass": webOnly("the phone shows the rays as an image"),
  form: webOnly(
    "React Native has no form element; a screen submits from its own Button",
  ),
  frame: webOnly("a web layout surface; screens lay out with View"),
  heading: webOnly("a phone screen sets its titles with Text"),
  "highlighted-textarea": webOnly(
    "the web's highlighted editing field; the app composes with Textarea",
  ),
  "horizontal-scroller": webOnly("ScrollView scrolls natively on a phone"),
  icons: webOnly(
    "the app draws the same entries from lucide-react-native through its generated icon module",
  ),
  "icon-row": webOnly(
    "the app lists features and settings in its own native rows",
  ),
  "identity-text": webOnly(
    "discloses a clipped name in a hover tooltip; a phone has no hover and caps lines with Text's numberOfLines",
  ),
  "inline-drop-indicator": webOnly("the app has no drag and drop"),
  "inline-rename": webOnly("the app renames nothing inline yet"),
  input: renderer("Input from @stll/ui/input", ["TextInput"]),
  "input-group": webOnly(
    "a web input decoration; a phone field carries no inline addons yet",
  ),
  "input-otp": webOnly(
    "the app signs in through the browser, not a code field",
  ),
  "input-otp-face": webOnly("the app opens the web sign-in flow in a browser"),
  inspector: webOnly(
    "the web's docked inspector; a phone shows details on their own screen",
  ),
  kanban: webOnly("a phone has no room for a board"),
  "kanban-card-shell": webOnly("a phone has no room for a board"),
  "kanban-column-header-shell": webOnly("a phone has no room for a board"),
  "kanban-grouping": webOnly("a phone has no room for a board"),
  kbd: webOnly("a phone has no keyboard shortcuts to show"),
  label: webOnly(
    "React Native has no label element; Text names the control above it",
  ),
  landing: webOnly("marketing sections for the website"),
  "landing-shell": webOnly("the landing layout of the web home screens"),
  // FlatList and SectionList still scroll and recycle the rows it draws.
  "leaves-app-mark": webOnly(
    "the phone draws the same arrow in its own direction-icons",
  ),
  list: renderer("ListSurface and ListItem from @stll/ui/list", []),
  "list-shell": webOnly(
    "the web list's shell for loading views; the app's lists draw @stll/ui/list",
  ),
  loader: renderer("Loader from @stll/ui/loader", ["ActivityIndicator"]),
  "matter-icon": renderer("MatterIcon from @stll/ui/matter-icon", []),
  "matter-option-label": webOnly(
    "web and desktop matter option row; mobile renders its own list rows",
  ),
  "matter-picker-popover": webOnly(
    "desktop and web popover picker; mobile selects matters in sheets",
  ),
  menu: webOnly(
    "a phone opens menus through the platform (expo-router Link.Menu, native header menus)",
  ),
  "menu-section": webOnly("a phone opens menus through the platform"),
  "middle-truncate": webOnly(
    'React Native truncates a line natively (numberOfLines with ellipsizeMode "middle")',
  ),
  "notification-panel": webOnly(
    "the web bell opens an anchored popover for notification history",
  ),
  "number-input": webOnly("the app enters no numbers yet"),
  "orientation-gate": webOnly(
    "the web's prompt to turn a phone for a table; the app lays its lists out for the phone",
  ),
  "orientation-gate-face": webOnly(
    "the web's loading face of that prompt; the app has no such prompt",
  ),
  "outcome-screen-face": webOnly(
    "the browser renders the callback progress and result",
  ),
  "outcome-screen": webOnly(
    "the web's end-of-flow screen; no app flow ends on one yet",
  ),
  "outline-rail": webOnly(
    "the web's document outline; the app shows no outline",
  ),
  pagination: webOnly("a phone loads more as a list scrolls"),
  popover: webOnly("a phone has no anchored popovers; it uses a sheet"),
  "preview-card": webOnly("a hover card; a phone has no hover"),
  "preview-pane": webOnly("a web menu preview layout"),
  prose: webOnly(
    "a web prose stylesheet; the app sets paragraphs with Text roles",
  ),
  "reorder-handle": webOnly(
    "the handle uses DOM pointer capture and a row anchor",
  ),
  "resource-calendar": webOnly(
    "the web's resource grid; the app has no calendar view",
  ),
  "review-author-avatar": webOnly("the app shows no review surfaces"),
  "review-comment-card": webOnly("the app shows no review surfaces"),
  "review-decision-actions": webOnly("the app shows no review surfaces"),
  "review-diff-text": webOnly("the app shows no review surfaces"),
  "review-out-of-date-notice": webOnly("the app shows no review surfaces"),
  "review-severity-dot": webOnly("the app shows no review surfaces"),
  "review-status-badge": webOnly("the app shows no review surfaces"),
  "rows-shell": webOnly("the loading layout of grouped web and desktop rows"),
  rows: webOnly(
    "the desktop review and settings surfaces; the app lists records natively",
  ),
  "run-state-mark": renderer("RunStateMark from @stll/ui/run-state-mark", []),
  "scroll-area": webOnly("ScrollView scrolls natively on a phone"),
  "scroll-to-top": webOnly("iOS scrolls to the top from the status bar"),
  "search-field": webOnly(
    'a phone searches through the header\'s system search bar or Input type="search"',
  ),
  "secret-input": webOnly(
    "the app signs in through the browser and takes no passwords",
  ),
  "segmented-icon-toggle": webOnly("the app has no icon toggles yet"),
  select: webOnly(
    "a phone picks from a list on its own screen or sheet, not a dropdown",
  ),
  separator: renderer("Separator from @stll/ui/separator", []),
  settings: webOnly(
    "the web and desktop settings pages; the app's settings are native screens",
  ),
  "setup-arrival": renderer("SetupArrival from @stll/ui/setup-arrival", []),
  "setup-choice": webOnly("the app's sign-in asks for no choice"),
  "setup-cover": renderer("SetupCover from @stll/ui/setup-cover", []),
  "setup-frame": webOnly(
    "a phone opens on the cover (@stll/ui/setup-cover), with no picture side",
  ),
  "setup-screen": webOnly("the app has no setup in steps"),
  "setup-stage": renderer("SetupSurface from @stll/ui/setup-stage", []),
  sheet: renderer("Sheet from @stll/ui/sheet", ["Modal"]),
  sidebar: webOnly(
    "the web's navigation chrome; the app navigates with the platform's tab bar",
  ),
  "skill-mark": webOnly("the web skill tile uses the shared icon names"),
  skeleton: webOnly("the app shows a Loader until content arrives"),
  sparkline: webOnly("the app draws no usage trends"),
  "sidebar-preview-frame": webOnly("a picture of the web app's sidebar"),
  "split-button": webOnly("the app has no split buttons"),
  "status-mark": webOnly("a web status glyph the app does not show"),
  "step-progress": webOnly("the app has no setup in steps"),
  "step-progress-face": webOnly(
    "the web's loading face of that progress; the app has no setup in steps",
  ),
  "stella-mark": renderer("StellaMark from @stll/ui/stella-mark", []),
  "stella-wordmark": renderer(
    "StellaWordmark from @stll/ui/stella-wordmark",
    [],
  ),
  steps: webOnly("the app has no step flows"),
  "swap-text": webOnly("a web text animation"),
  switch: renderer("Switch from @stll/ui/switch", ["Switch"]),
  table: webOnly("a phone lists records in rows, not a table"),
  "table-chart": webOnly("the app draws no charts"),
  "table-shell": webOnly("a phone lists records in rows, not a table"),
  tabs: webOnly("a phone switches sections with the platform's tab bar"),
  "task-name": renderer("TaskName from @stll/ui/task-name", []),
  text: renderer("Text from @stll/ui/text", ["Text"]),
  "text-mark": webOnly("the app highlights no text"),
  textarea: renderer("Textarea from @stll/ui/textarea", [
    "TextInput[multiline]",
  ]),
  "time-field": webOnly("a phone enters a time with the platform's picker"),
  toast: webOnly(
    "the app reports outcomes inline; there is no toast host on the phone",
  ),
  toggle: webOnly(
    "the app has no pressed-state buttons yet; a binary choice on a phone is a Switch",
  ),
  "toggle-group": webOnly("the app has no segmented controls yet"),
  "toolbar-icon-action": webOnly(
    "a web toolbar button with a hover tooltip; a phone has no hover",
  ),
  tooltip: webOnly(
    "a phone has no hover; a control's name is its accessibility label",
  ),
  "truncated-text": webOnly(
    "reveals the full text in a hover tooltip; a phone has no hover and caps lines with Text's numberOfLines",
  ),
  "truncated-text-face": webOnly(
    "the web's cut-text box for loading views; a phone caps lines with Text's numberOfLines",
  ),
  "view-toolbar": webOnly(
    "the web's view filter row; the app filters from the header",
  ),
  "view-toolbar-shell": webOnly(
    "the web view chrome's rows for loading views; the app filters from the header",
  ),
  "workspace-shell": webOnly(
    "the web's page layout; screens lay out with the platform's navigation",
  ),
} as const satisfies Record<ComponentModule, ReactNativeColumn>;

/** The module that marks a component a React Native renderer replaces. */
export const REACT_NATIVE_MODULE = "react-native";

/**
 * `<input>` types the input rule leaves alone because another rule owns them
 * or no `@stll/ui` component replaces them yet. Types a generated rule claims
 * (`checkbox`, `number`, ...) are added by the plugin from the registry.
 */
export const INPUT_TYPES_OUTSIDE_INPUT_RULE: Readonly<Record<string, string>> =
  {
    date: DATE_INPUT_RULE,
    "datetime-local": DATE_INPUT_RULE,
    month: DATE_INPUT_RULE,
    time: DATE_INPUT_RULE,
    week: DATE_INPUT_RULE,
    file: FILE_INPUT_RULE,
    hidden: "carries form data and renders nothing",
    radio: "no @stll/ui radio group yet",
    range: "no @stll/ui slider yet",
  };

/** One generated rule: its module, its replacement, and what it reports. */
export type NativeRuleEntry = {
  module: string;
  use: string;
  /** Web markup, from the row's patterns; empty for a React Native-only rule. */
  patterns: NativePatterns;
  /** React Native components, from the row's React Native column. */
  reactNative: readonly string[];
  /** Files the web rule leaves alone, from the row's owners. */
  ownerFiles: readonly string[];
  /** The guard rollout that scopes the rule, if it has one. */
  rollout: string | undefined;
};

const reactNativeColumn = (module: string): ReactNativeColumn | undefined => {
  const columns: Readonly<Record<string, ReactNativeColumn>> =
    NO_NATIVE_UI_REACT_NATIVE;
  return columns[module];
};

/** The React Native components a module's rule reports, if any. */
const reactNativeReplaced = (module: string): readonly string[] => {
  const column = reactNativeColumn(module);
  return column?.kind === "renderer" ? column.replaces : [];
};

/**
 * The modules that generate a rule: every row of kind "native", and every
 * component whose React Native renderer replaces a React Native component.
 */
export const nativeEntries = (): NativeRuleEntry[] =>
  Object.entries(NO_NATIVE_UI_REGISTRY).flatMap(
    ([module, entry]: [string, NoNativeUiEntry]) => {
      const reactNative = reactNativeReplaced(module);
      const column = reactNativeColumn(module);
      if (entry.kind === "native") {
        return [
          {
            module,
            use: entry.use,
            patterns: entry.patterns,
            reactNative,
            ownerFiles: (entry.owners ?? []).flatMap(({ files }) => files),
            rollout: entry.rollout,
          },
        ];
      }
      return column?.kind === "renderer" && reactNative.length > 0
        ? [
            {
              module,
              use: column.use,
              patterns: {},
              reactNative,
              ownerFiles: [],
              rollout: undefined,
            },
          ]
        : [];
    },
  );

/**
 * One override per rule with owners, switching it off in their files. Every
 * config that enables the rules spreads it after them.
 */
export const nativeOwnerScopes = () =>
  nativeEntries().flatMap(({ module, ownerFiles }) =>
    ownerFiles.length === 0
      ? []
      : [
          {
            files: [...ownerFiles],
            rules: { [nativeRuleId(module)]: "off" as const },
          },
        ],
  );

/** The generated rules a React Native surface enables: its renderers' rules. */
export const reactNativeRuleModules = (): string[] =>
  nativeEntries().flatMap(({ module }) =>
    reactNativeColumn(module)?.kind === "renderer" ? [module] : [],
  );

/**
 * The registry key for one `packages/ui` export subpath: the grouped aliases
 * fold onto the flat name they duplicate.
 */
export const registryKeyForExport = (subpath: string): string => {
  if (subpath === ".") {
    return ".";
  }
  const name = subpath.replace(/^\.\//u, "");
  return name.replace(/^(?:components|hooks|lib)\//u, "");
};
