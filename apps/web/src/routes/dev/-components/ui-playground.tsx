import { useRef, useState } from "react";
import type * as React from "react";

import { useTranslations } from "use-intl";

import { sleep } from "@stll/concurrency/sleep";
import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPanel,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@stll/ui/alert-dialog";
import { Avatar, AvatarFallback, AvatarImage } from "@stll/ui/avatar";
import { BidiText } from "@stll/ui/bidi-text";
import {
  Breadcrumb,
  BreadcrumbEllipsis,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@stll/ui/breadcrumb";
import { Button, buttonVariants } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { ColorPicker } from "@stll/ui/color-picker";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  DestructiveActionConfirmation,
  useDestructiveActionConfirmation,
} from "@stll/ui/destructive-action-confirmation";
import {
  DestructiveConfirm,
  DestructiveConfirmDialog,
} from "@stll/ui/destructive-confirm-dialog";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "@stll/ui/dialog";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import {
  Frame,
  FrameDescription,
  FrameFooter,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from "@stll/ui/frame";
import { Heading } from "@stll/ui/heading";
import {
  AlignJustifyIcon,
  ArchiveIcon,
  ArrowRightIcon,
  BellIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Clock3Icon,
  ClockIcon,
  CogIcon,
  CopyFromMenuIcon,
  FileTextIcon,
  FilterIcon,
  LinkIcon,
  ListIcon,
  MailIcon,
  Rows2Icon,
  Rows3Icon,
  SearchIcon,
  SecurityIcon,
  Trash2Icon,
  UserIcon,
  WrapTextIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
  InputGroupTextarea,
} from "@stll/ui/input-group";
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSeparator,
  InputOTPSlot,
} from "@stll/ui/input-otp";
import { Label } from "@stll/ui/label";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuShortcut,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@stll/ui/menu";
import {
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from "@stll/ui/pagination";
import {
  Popover,
  PopoverDescription,
  PopoverPopup,
  PopoverTitle,
  PopoverTrigger,
} from "@stll/ui/popover";
import {
  PreviewCard,
  PreviewCardPopup,
  PreviewCardTrigger,
} from "@stll/ui/preview-card";
import { ScrollArea } from "@stll/ui/scroll-area";
import { ScrollToTop } from "@stll/ui/scroll-to-top";
import { SegmentedIconToggle } from "@stll/ui/segmented-icon-toggle";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Separator } from "@stll/ui/separator";
import {
  Sheet,
  SheetClose,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
  SheetTrigger,
} from "@stll/ui/sheet";
import { Skeleton } from "@stll/ui/skeleton";
import { Sparkline } from "@stll/ui/sparkline";
import { SplitButton } from "@stll/ui/split-button";
import { StatusMark } from "@stll/ui/status-mark";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@stll/ui/table";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@stll/ui/tabs";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";
import { cn } from "@stll/ui/utils";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import { ChatApprovalContext } from "@/components/chat/chat-approval-context";
import { ChatMattersContext } from "@/components/chat/chat-matters-context";
import { ChatThreadMessages } from "@/components/chat/chat-thread-messages";
import type {
  ChatToolCallPart,
  PersistedChatMessage,
} from "@/components/chat/chat-ui-tools-types";
import { StreamdownMentionLink } from "@/components/chat/streamdown-mention-link";
import { ToolCallCard } from "@/components/chat/tool-call-card";
import { CopyControl } from "@/components/copy-control";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { AIKeyRequiredDialog } from "@/components/require-ai-key";
import { useColorPickerText } from "@/hooks/use-color-picker-text";
import { useFormatter } from "@/i18n/formatting-context";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import {
  describeUserError,
  notifyUserError,
  notifyUserProblem,
} from "@/lib/errors/user-toast";
import { ControlSizesPlayground } from "@/routes/dev/-components/control-sizes-playground";
import { createPlaygroundChatApproval } from "@/routes/dev/-components/playground-chat-approval";

const PLAYGROUND_USER = {
  activeOrganizationId: "playground-organization",
  email: "playground@example.test",
  id: "playground-user",
  image: null,
  name: "Playground member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies AuthenticatedUser;

const renderPlaygroundAnchor = ({
  children,
  ...props
}: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
  <StreamdownMentionLink {...props} interactive={false}>
    {children}
  </StreamdownMentionLink>
);

type ComboboxOption = {
  id: string;
  label: string;
  detail: string;
};

const BUTTON_VARIANTS = [
  "default",
  "secondary",
  "outline",
  "ghost",
  "link",
  "destructive",
  "destructive-outline",
] as const;

const BUTTON_SIZES = ["xs", "sm", "default", "lg", "xl"] as const;

const MATTER_OPTIONS = [
  { value: "general", label: "General matter" },
  { value: "litigation", label: "Litigation" },
  { value: "transaction", label: "Transaction" },
  { value: "employment", label: "Employment" },
] as const;

const COMBOBOX_OPTIONS: ComboboxOption[] = [
  { id: "alpha", label: "Alpha Manufacturing", detail: "Client" },
  { id: "bravo", label: "Bravo Holdings", detail: "Counterparty" },
  { id: "charlie", label: "Charlie Novak", detail: "Witness" },
  { id: "delta", label: "Delta Finance", detail: "Lender" },
];

// Mixed LTR/RTL legal strings so bidi isolation is visible against unwrapped text.
const BIDI_MIXED_PARTY = "شركة النور (C-123/45).";
const BIDI_MIXED_CITATION = "حكم رقم Smith v Jones لعام.";

/** Weekly counts over 13 weeks, oldest first, in the shapes a row meets. */
const SPARKLINE_SERIES: readonly { name: string; values: readonly number[] }[] =
  [
    { name: "Rising", values: [1, 2, 1, 3, 2, 4, 3, 5, 4, 6, 7, 6, 9] },
    { name: "Falling", values: [8, 7, 8, 6, 6, 5, 4, 4, 3, 2, 3, 1, 1] },
    {
      name: "One busy week",
      values: [0, 1, 0, 0, 12, 1, 0, 0, 1, 0, 0, 1, 0],
    },
    { name: "Unused", values: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  ];

/** Each series as at the end of a list row: the line, then its total. */
const SparklineRows = () => {
  const formatter = useFormatter();
  return SPARKLINE_SERIES.map((series) => {
    const total = series.values.reduce((sum, value) => sum + value, 0);
    return (
      <div
        className="flex items-center justify-between gap-3 text-sm"
        key={series.name}
      >
        <span>{series.name}</span>
        <span className="text-muted-foreground flex items-center gap-2 text-xs tabular-nums">
          <Sparkline
            label={`${formatter.number(total)} uses in 13 weeks`}
            values={series.values}
          />
          <span className="min-w-5 text-end">{formatter.number(total)}</span>
        </span>
      </div>
    );
  });
};

const TABLE_ROWS = [
  {
    matter: "Supply agreement",
    owner: "M. Novak",
    status: "Review",
    due: "Apr 30",
  },
  {
    matter: "Board consent",
    owner: "A. Smith",
    status: "Draft",
    due: "May 03",
  },
  {
    matter: "Lease amendment",
    owner: "K. Lee",
    status: "Filed",
    due: "May 08",
  },
] as const;

const showPromiseToast = () => {
  const toastId = stellaToast.loading("Saving draft");
  detached(
    sleep(900)
      .then(() => {
        stellaToast.update(toastId, { title: "Draft saved", type: "success" });
        return undefined;
      })
      .catch((error: unknown) => {
        notifyUserError(error, "Save failed", { toastId });
      }),
    "ui-playground.promise-toast",
  );
};

const showUpdatingToast = () => {
  const toastId = stellaToast.loading("Uploading bundle", {
    description: "Preparing files",
  });
  setTimeout(() => {
    stellaToast.update(toastId, {
      title: "Upload complete",
      description: "Three files were added to the matter.",
      type: "success",
    });
  }, 900);
};

const OTP_FIRST_GROUP = [0, 1, 2] as const;
const OTP_SECOND_GROUP = [3, 4, 5] as const;

export function UiPlayground() {
  const t = useTranslations();
  const colorPickerText = useColorPickerText();
  const [checkboxChecked, setCheckboxChecked] = useState(true);
  const [selectValue, setSelectValue] = useState("litigation");
  const [comboboxQuery, setComboboxQuery] = useState("");
  const [comboboxValue, setComboboxValue] = useState<ComboboxOption | null>(
    null,
  );
  const [otpValue, setOtpValue] = useState("123");
  const [dateValue, setDateValue] = useState<string | null>("2026-04-27");
  const [colorValue, setColorValue] = useState("blue");
  const [byokDialogOpen, setByokDialogOpen] = useState(false);
  const destructiveConfirmation = useDestructiveActionConfirmation(
    "delete this workspace",
  );

  const filteredComboboxOptions = filterBySearchQuery({
    items: COMBOBOX_OPTIONS,
    query: comboboxQuery,
    fields: ({ detail, label }) => [`${label} ${detail}`],
  });

  return (
    <div className="min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-8 px-4 py-6 sm:px-6 lg:px-8">
        <header className="flex flex-col gap-2 border-b pb-6">
          <Heading level={1} variant="title">
            Stella UI Playground
          </Heading>
          <p className="text-muted-foreground max-w-3xl text-sm">
            Stable primitives from @stll/ui with mock content, core variants,
            and common edge states.
          </p>
        </header>

        <Tabs defaultValue="chat">
          <TabsList className="bg-background sticky top-0 z-20 py-2">
            <TabsTab value="actions">Actions</TabsTab>
            <TabsTab value="forms">Forms</TabsTab>
            <TabsTab value="overlays">Overlays</TabsTab>
            <TabsTab value="navigation">Navigation</TabsTab>
            <TabsTab value="feedback">Feedback</TabsTab>
            <TabsTab value="data">Data</TabsTab>
            <TabsTab value="chat">Chat</TabsTab>
          </TabsList>

          <TabsPanel value="actions">
            <PlaygroundGrid>
              <PlaygroundSection
                description="Variants, sizes, icon-only buttons, loading, and disabled states."
                title="Button"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <SplitButton
                    size="sm"
                    primaryContent="icon"
                    primaryLabel={t("common.download")}
                    menuLabel={t("workspaces.files.downloadAs")}
                    onPrimaryClick={() => {
                      stellaToast.add({
                        title: t("common.download"),
                        type: "info",
                      });
                    }}
                    menu={
                      <MenuPopup>
                        <MenuItem>{t("workspaces.files.downloadPdf")}</MenuItem>
                      </MenuPopup>
                    }
                  >
                    <FileTextIcon />
                  </SplitButton>
                  <SplitButton
                    size="md"
                    primaryContent="icon"
                    primaryLabel={t("common.download")}
                    menuLabel={t("workspaces.files.downloadAs")}
                    onPrimaryClick={() => {
                      stellaToast.add({
                        title: t("common.download"),
                        type: "info",
                      });
                    }}
                    menu={
                      <MenuPopup>
                        <MenuItem>{t("workspaces.files.downloadPdf")}</MenuItem>
                      </MenuPopup>
                    }
                  >
                    <FileTextIcon />
                  </SplitButton>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {BUTTON_VARIANTS.map((variant) => (
                    <Button key={variant} variant={variant}>
                      {variant}
                    </Button>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {BUTTON_SIZES.map((size) => (
                    <Button key={size} size={size} variant="outline">
                      {size}
                    </Button>
                  ))}
                  <Button loading>Saving</Button>
                  <Button
                    disabled
                    disabledReason={t("common.disabledButtonExample")}
                    variant="outline"
                  >
                    Disabled
                  </Button>
                  <Button aria-label="Settings" size="icon" variant="ghost">
                    <CogIcon />
                  </Button>
                </div>
              </PlaygroundSection>

              <PlaygroundSection
                description="Menu items, shortcuts, checkbox items, radio items, and nested submenus."
                title="Menu"
              >
                <Menu>
                  <MenuTrigger render={<Button variant="outline" />}>
                    Actions
                    <ChevronDownIcon />
                  </MenuTrigger>
                  <MenuPopup align="start" className="w-56">
                    <MenuItem>
                      <FileTextIcon />
                      Open matter
                      <MenuShortcut>O</MenuShortcut>
                    </MenuItem>
                    <MenuItem>
                      <CopyFromMenuIcon />
                      Copy link
                      <MenuShortcut>C</MenuShortcut>
                    </MenuItem>
                    <MenuSeparator />
                    <MenuCheckboxItem checked variant="switch">
                      Notify followers
                    </MenuCheckboxItem>
                    <MenuGroup>
                      <MenuGroupLabel>Sort</MenuGroupLabel>
                      <MenuRadioGroup value="recent">
                        <MenuRadioItem value="recent">Recent</MenuRadioItem>
                        <MenuRadioItem value="name">Name</MenuRadioItem>
                      </MenuRadioGroup>
                    </MenuGroup>
                    <MenuSeparator />
                    <MenuSub>
                      <MenuSubTrigger>
                        <ArchiveIcon />
                        Archive
                      </MenuSubTrigger>
                      <MenuSubPopup>
                        <MenuItem>Archive selected</MenuItem>
                        <MenuItem>Archive all closed</MenuItem>
                      </MenuSubPopup>
                    </MenuSub>
                    <MenuItem variant="destructive">
                      <Trash2Icon />
                      Delete
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </PlaygroundSection>

              <PlaygroundSection
                description="Tooltip, preview card, and popover triggers."
                title="Inline Overlays"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Tooltip>
                    <TooltipTrigger
                      render={<Button size="sm" variant="outline" />}
                    >
                      <BellIcon />
                      Notifications
                    </TooltipTrigger>
                    <TooltipPopup>Three unread</TooltipPopup>
                  </Tooltip>

                  <PreviewCard>
                    <PreviewCardTrigger render={<Button variant="outline" />}>
                      Preview contact
                    </PreviewCardTrigger>
                    <PreviewCardPopup>
                      <div className="flex gap-3">
                        <Avatar>
                          <AvatarFallback>AN</AvatarFallback>
                        </Avatar>
                        <div className="min-w-0">
                          <div className="font-medium">Anna Novak</div>
                          <div className="text-muted-foreground text-sm">
                            External counsel, Prague
                          </div>
                        </div>
                      </div>
                    </PreviewCardPopup>
                  </PreviewCard>

                  <Popover>
                    <PopoverTrigger render={<Button variant="outline" />}>
                      Filter
                      <FilterIcon />
                    </PopoverTrigger>
                    <PopoverPopup className="w-72">
                      <div className="flex flex-col gap-3">
                        <PopoverTitle>Filters</PopoverTitle>
                        <PopoverDescription>
                          Limit the list by status and owner.
                        </PopoverDescription>
                        <Separator />
                        <Label htmlFor="playground-filter-owner">Owner</Label>
                        <Input
                          defaultValue="M. Novak"
                          id="playground-filter-owner"
                        />
                        <Button className="w-full" size="sm">
                          Apply
                        </Button>
                      </div>
                    </PopoverPopup>
                  </Popover>
                </div>
              </PlaygroundSection>

              <PlaygroundSection
                description="Compact and touch sizes. Click a segment to change the selection."
                title="SegmentedIconToggle"
              >
                <SegmentedIconTogglePlayground />
              </PlaygroundSection>
            </PlaygroundGrid>
          </TabsPanel>

          <TabsPanel value="forms">
            <PlaygroundGrid>
              <ControlSizesPlayground />

              <PlaygroundSection
                description="Inputs, textareas, labels, descriptions, invalid states, and grouped adornments."
                title="Fields"
              >
                <Form
                  onSubmit={(event) => {
                    event.preventDefault();
                    stellaToast.success("Form submitted");
                  }}
                >
                  <Field>
                    <FieldLabel>Matter name</FieldLabel>
                    <Input defaultValue="Supply agreement review" />
                    <FieldDescription>
                      Visible labels and helper text stay close to the control.
                    </FieldDescription>
                  </Field>

                  <Field>
                    <FieldLabel>Reference</FieldLabel>
                    <Input aria-invalid defaultValue="12345678901234567890" />
                    <FieldError match>Reference is too long.</FieldError>
                  </Field>

                  <Field>
                    <FieldLabel>Notes</FieldLabel>
                    <Textarea defaultValue="Counterparty requested a narrow confidentiality carve-out." />
                  </Field>

                  <InputGroup>
                    <InputGroupAddon>
                      <SearchIcon />
                    </InputGroupAddon>
                    <InputGroupInput
                      aria-label="Search matters"
                      placeholder="Search matters"
                    />
                    <InputGroupAddon align="inline-end">
                      <InputGroupText>⌘K</InputGroupText>
                    </InputGroupAddon>
                  </InputGroup>

                  <InputGroup>
                    <InputGroupAddon align="block-start">
                      <InputGroupText>Internal summary</InputGroupText>
                    </InputGroupAddon>
                    <InputGroupTextarea
                      aria-label="Internal summary"
                      defaultValue="Longer text keeps the same frame and focus treatment."
                    />
                  </InputGroup>

                  <Button className="w-fit" type="submit">
                    Submit
                  </Button>
                </Form>
              </PlaygroundSection>

              <PlaygroundSection
                description="Checkbox, select, combobox, OTP, date, and color controls."
                title="Inputs"
              >
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="flex items-center gap-2 text-sm">
                    <Checkbox
                      id="playground-checkbox-checked"
                      checked={checkboxChecked}
                      onCheckedChange={setCheckboxChecked}
                    />
                    <Label htmlFor="playground-checkbox-checked">
                      Checked checkbox
                    </Label>
                  </div>

                  <div className="flex items-center gap-2 text-sm">
                    <Checkbox id="playground-checkbox-mixed" indeterminate />
                    <Label htmlFor="playground-checkbox-mixed">
                      Indeterminate checkbox
                    </Label>
                  </div>
                </div>

                <Select
                  onValueChange={(value) => {
                    if (value) {
                      setSelectValue(value);
                    }
                  }}
                  value={selectValue}
                >
                  <SelectTrigger aria-label="Select matter type">
                    <SelectValue placeholder="Select matter type" />
                  </SelectTrigger>
                  <SelectPopup>
                    {MATTER_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>

                <Combobox<ComboboxOption>
                  itemToStringLabel={(option) => option.label}
                  onInputValueChange={setComboboxQuery}
                  onValueChange={setComboboxValue}
                  value={comboboxValue}
                >
                  <ComboboxInput
                    aria-label="Search contacts"
                    clearLabel={t("common.clearSelection")}
                    placeholder="Search contacts"
                    showClear={comboboxQuery.length > 0}
                    triggerLabel={t("common.showOptions")}
                    startAddon={<SearchIcon />}
                    value={comboboxQuery}
                  />
                  <ComboboxPopup>
                    <ComboboxList>
                      {filteredComboboxOptions.map((option) => (
                        <ComboboxItem key={option.id} value={option}>
                          <div className="flex min-w-0 flex-col">
                            <span>{option.label}</span>
                            <span className="text-muted-foreground text-xs">
                              {option.detail}
                            </span>
                          </div>
                        </ComboboxItem>
                      ))}
                    </ComboboxList>
                    {filteredComboboxOptions.length === 0 ? (
                      <ComboboxEmpty>No results</ComboboxEmpty>
                    ) : null}
                  </ComboboxPopup>
                </Combobox>

                <InputOTP
                  aria-label="Verification code"
                  maxLength={OTP_FIRST_GROUP.length + OTP_SECOND_GROUP.length}
                  onChange={setOtpValue}
                  value={otpValue}
                >
                  <InputOTPGroup>
                    {OTP_FIRST_GROUP.map((index) => (
                      <InputOTPSlot key={index} index={index} />
                    ))}
                  </InputOTPGroup>
                  <InputOTPSeparator />
                  <InputOTPGroup>
                    {OTP_SECOND_GROUP.map((index) => (
                      <InputOTPSlot key={index} index={index} />
                    ))}
                  </InputOTPGroup>
                </InputOTP>

                <div className="flex flex-wrap items-center gap-2">
                  <DatePickerPopover
                    day="personal"
                    onChange={setDateValue}
                    value={dateValue}
                  />
                  <ColorPicker
                    clearLabel={t("common.colorPicker.noColor")}
                    onClear={() => setColorValue("")}
                    onSelect={setColorValue}
                    presets={colorPickerText.presets}
                    trigger={
                      <Button variant="outline">
                        Color
                        <span
                          className="size-4 rounded-sm border"
                          style={{
                            backgroundColor: `var(--option-${colorValue})`,
                          }}
                        />
                      </Button>
                    }
                    value={colorValue}
                  />
                </div>
              </PlaygroundSection>
            </PlaygroundGrid>
          </TabsPanel>

          <TabsPanel value="overlays">
            <PlaygroundGrid>
              <PlaygroundSection
                description="Dialog and alert dialog layouts with header, panel, footer, and close actions."
                title="Dialogs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Dialog>
                    <DialogTrigger render={<Button variant="outline" />}>
                      Open dialog
                    </DialogTrigger>
                    <DialogPopup>
                      <DialogHeader>
                        <DialogTitle>Share matter</DialogTitle>
                        <DialogDescription>
                          Invite a collaborator and choose their access level.
                        </DialogDescription>
                      </DialogHeader>
                      <DialogPanel className="space-y-4">
                        <Field>
                          <FieldLabel>Email</FieldLabel>
                          <Input defaultValue="anna@example.com" dir="ltr" />
                        </Field>
                        <Field>
                          <FieldLabel>Message</FieldLabel>
                          <Textarea defaultValue="Please review the latest draft." />
                        </Field>
                      </DialogPanel>
                      <DialogFooter>
                        <DecisionBar
                          footer
                          cancel={
                            <DialogClose render={<Button variant="outline" />}>
                              Cancel
                            </DialogClose>
                          }
                          main={
                            <DialogClose render={<Button />}>Send</DialogClose>
                          }
                        />
                      </DialogFooter>
                    </DialogPopup>
                  </Dialog>

                  <AlertDialog>
                    <AlertDialogTrigger
                      render={
                        <span
                          className={cn(
                            buttonVariants({
                              variant: "destructive-outline",
                            }),
                          )}
                        />
                      }
                    >
                      Open alert
                    </AlertDialogTrigger>
                    <AlertDialogPopup>
                      <AlertDialogHeader>
                        <AlertDialogTitle>Delete draft?</AlertDialogTitle>
                        <AlertDialogDescription>
                          This removes the draft from the current matter.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <DecisionBar
                          footer
                          cancel={
                            <AlertDialogClose
                              render={<Button variant="outline" />}
                            >
                              Cancel
                            </AlertDialogClose>
                          }
                          main={
                            <AlertDialogClose
                              render={<Button variant="destructive" />}
                            >
                              Delete
                            </AlertDialogClose>
                          }
                        />
                      </AlertDialogFooter>
                    </AlertDialogPopup>
                  </AlertDialog>

                  <AlertDialog
                    onOpenChange={(open) => {
                      if (!open) {
                        destructiveConfirmation.reset();
                      }
                    }}
                  >
                    <AlertDialogTrigger
                      render={
                        <span
                          className={cn(
                            buttonVariants({
                              variant: "destructive-outline",
                            }),
                          )}
                        />
                      }
                    >
                      Typed confirmation
                    </AlertDialogTrigger>
                    <AlertDialogPopup>
                      <AlertDialogHeader>
                        <AlertDialogTitle>Delete workspace?</AlertDialogTitle>
                        <AlertDialogDescription>
                          This permanently removes the workspace, files,
                          metadata, and audit context from the app.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogPanel>
                        <DestructiveActionConfirmation
                          confirmation="delete this workspace"
                          description="This must match exactly before the action is enabled."
                          label="Type the confirmation phrase"
                          onValueChange={destructiveConfirmation.onValueChange}
                          placeholder="delete this workspace"
                          value={destructiveConfirmation.value}
                        />
                      </AlertDialogPanel>
                      <AlertDialogFooter>
                        <DecisionBar
                          footer
                          cancel={
                            <AlertDialogClose
                              render={<Button variant="outline" />}
                            >
                              Cancel
                            </AlertDialogClose>
                          }
                          main={
                            <AlertDialogClose
                              render={
                                <Button
                                  disabled={!destructiveConfirmation.confirmed}
                                  disabledReason={t(
                                    "common.enterConfirmationPhrase",
                                  )}
                                  variant="destructive"
                                />
                              }
                            >
                              Delete workspace
                            </AlertDialogClose>
                          }
                        />
                      </AlertDialogFooter>
                    </AlertDialogPopup>
                  </AlertDialog>
                </div>
              </PlaygroundSection>

              <PlaygroundSection
                description="Full typed-confirm dialog wrapper with title, description, and confirm action. Distinct from the DestructiveActionConfirmation field shown under Dialogs."
                title="DestructiveConfirmDialog"
              >
                <DestructiveConfirmDialogPlayground />
              </PlaygroundSection>

              <PlaygroundSection
                description="One question before one item is deleted. It stays open while the delete runs and keeps a failure on screen; the second button always fails."
                title="DestructiveConfirm"
              >
                <DestructiveConfirmPlayground />
              </PlaygroundSection>

              <PlaygroundSection
                description="Production BYOK setup dialog as shown when AI requires an organization key."
                title="BYOK dialog"
              >
                <Button
                  className="w-fit"
                  onClick={() => setByokDialogOpen(true)}
                  variant="outline"
                >
                  Open BYOK dialog
                </Button>
                <AuthenticatedUserProvider user={PLAYGROUND_USER}>
                  <AIKeyRequiredDialog
                    onEdit={() => undefined}
                    onOpenChange={setByokDialogOpen}
                    open={byokDialogOpen}
                  />
                </AuthenticatedUserProvider>
              </PlaygroundSection>

              <PlaygroundSection
                description="Sheet sides, inset treatment, scrolling panel, and footer actions."
                title="Sheet"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Sheet>
                    <SheetTrigger render={<Button variant="outline" />}>
                      Inline-end sheet
                    </SheetTrigger>
                    <SheetPopup
                      closeLabel={t("common.close")}
                      side="inline-end"
                      variant="inset"
                    >
                      <SheetHeader>
                        <SheetTitle>Matter details</SheetTitle>
                        <SheetDescription>
                          Inspect metadata without leaving the current page.
                        </SheetDescription>
                      </SheetHeader>
                      <SheetPanel className="space-y-4">
                        {TABLE_ROWS.map((row) => (
                          <div
                            className="flex items-center justify-between gap-4 border-b pb-3 text-sm last:border-b-0"
                            key={row.matter}
                          >
                            <span>{row.matter}</span>
                            <span className="text-muted-foreground">
                              {row.status}
                            </span>
                          </div>
                        ))}
                      </SheetPanel>
                      <SheetFooter>
                        <DecisionBar
                          footer
                          cancel={
                            <SheetClose render={<Button variant="outline" />}>
                              Close
                            </SheetClose>
                          }
                          main={<Button>Save</Button>}
                        />
                      </SheetFooter>
                    </SheetPopup>
                  </Sheet>

                  <Sheet>
                    <SheetTrigger render={<Button variant="outline" />}>
                      Bottom sheet
                    </SheetTrigger>
                    <SheetPopup closeLabel={t("common.close")} side="block-end">
                      <SheetHeader>
                        <SheetTitle>Batch actions</SheetTitle>
                        <SheetDescription>
                          Apply one action to selected rows.
                        </SheetDescription>
                      </SheetHeader>
                      <SheetFooter>
                        <DecisionBar
                          footer
                          cancel={
                            <SheetClose render={<Button variant="outline" />}>
                              Cancel
                            </SheetClose>
                          }
                          main={<Button>Apply</Button>}
                        />
                      </SheetFooter>
                    </SheetPopup>
                  </Sheet>
                </div>
              </PlaygroundSection>

              <PlaygroundSection
                description="Accordion open, closed, disabled, and long content states."
                title="Accordion"
              >
                <Accordion defaultValue={["scope"]} multiple>
                  <AccordionItem value="scope">
                    <AccordionTrigger>Scope</AccordionTrigger>
                    <AccordionPanel>
                      The component supports long explanatory content with a
                      smooth height transition and clear focus styling.
                    </AccordionPanel>
                  </AccordionItem>
                  <AccordionItem value="security">
                    <AccordionTrigger>Security</AccordionTrigger>
                    <AccordionPanel>
                      Access controls, audit trails, and workspace isolation are
                      handled outside this primitive.
                    </AccordionPanel>
                  </AccordionItem>
                  <AccordionItem disabled value="disabled">
                    <AccordionTrigger>Disabled item</AccordionTrigger>
                    <AccordionPanel>Unavailable content.</AccordionPanel>
                  </AccordionItem>
                </Accordion>
              </PlaygroundSection>
            </PlaygroundGrid>
          </TabsPanel>

          <TabsPanel value="navigation">
            <PlaygroundGrid>
              <PlaygroundSection
                description="Breadcrumb links, ellipsis, page state, and separator."
                title="Breadcrumb"
              >
                <Breadcrumb aria-label={t("common.breadcrumb")}>
                  <BreadcrumbList>
                    <BreadcrumbItem>
                      <BreadcrumbLink href="/workspaces">
                        Matters
                      </BreadcrumbLink>
                    </BreadcrumbItem>
                    <BreadcrumbSeparator />
                    <BreadcrumbItem>
                      <BreadcrumbEllipsis />
                    </BreadcrumbItem>
                    <BreadcrumbSeparator />
                    <BreadcrumbItem>
                      <BreadcrumbLink href="/workspaces/example">
                        Supply agreement
                      </BreadcrumbLink>
                    </BreadcrumbItem>
                    <BreadcrumbSeparator />
                    <BreadcrumbItem>
                      <BreadcrumbPage>Draft review</BreadcrumbPage>
                    </BreadcrumbItem>
                  </BreadcrumbList>
                </Breadcrumb>
              </PlaygroundSection>

              <PlaygroundSection
                description="Chevrons and arrows in default and RTL layouts."
                title="Directional Icon"
              >
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-3 rounded-md border p-3">
                    <span className="text-muted-foreground text-xs font-medium">
                      Default direction
                    </span>
                    <div className="flex items-center gap-2">
                      <DirectionalIcon
                        className="size-5"
                        icon={ChevronRightIcon}
                      />
                      <DirectionalIcon
                        className="size-5"
                        icon={ArrowRightIcon}
                      />
                    </div>
                  </div>

                  <div
                    className="flex flex-col gap-3 rounded-md border p-3"
                    dir="rtl"
                  >
                    <span className="text-muted-foreground text-xs font-medium">
                      RTL direction
                    </span>
                    <div className="flex items-center gap-2">
                      <DirectionalIcon
                        className="size-5"
                        icon={ChevronRightIcon}
                      />
                      <DirectionalIcon
                        className="size-5"
                        icon={ArrowRightIcon}
                      />
                    </div>
                  </div>
                </div>
              </PlaygroundSection>

              <PlaygroundSection
                description="Pagination links, active page, previous, next, and ellipsis."
                title="Pagination"
              >
                <Pagination aria-label="Pagination">
                  <PaginationContent>
                    <PaginationItem>
                      <PaginationPrevious
                        href="#previous"
                        label={t("common.previous")}
                      />
                    </PaginationItem>
                    <PaginationItem>
                      <PaginationLink href="#1">1</PaginationLink>
                    </PaginationItem>
                    <PaginationItem>
                      <PaginationLink href="#2" isActive>
                        2
                      </PaginationLink>
                    </PaginationItem>
                    <PaginationItem>
                      <PaginationEllipsis />
                    </PaginationItem>
                    <PaginationItem>
                      <PaginationNext href="#next" label={t("common.next")} />
                    </PaginationItem>
                  </PaginationContent>
                </Pagination>
              </PlaygroundSection>

              <PlaygroundSection
                description="Default and underline tabs, including a compact local example."
                title="Tabs"
              >
                <Tabs defaultValue="summary">
                  <TabsList>
                    <TabsTab value="summary">Summary</TabsTab>
                    <TabsTab value="files">Files</TabsTab>
                    <TabsTab disabled value="billing">
                      Billing
                    </TabsTab>
                  </TabsList>
                  <TabsPanel
                    className="rounded-lg border p-4 text-sm"
                    value="summary"
                  >
                    Summary panel
                  </TabsPanel>
                  <TabsPanel
                    className="rounded-lg border p-4 text-sm"
                    value="files"
                  >
                    Files panel
                  </TabsPanel>
                  <TabsPanel value="billing">Billing panel</TabsPanel>
                </Tabs>

                <Tabs defaultValue="first">
                  <TabsList variant="underline">
                    <TabsTab value="first">First</TabsTab>
                    <TabsTab value="second">Second</TabsTab>
                  </TabsList>
                </Tabs>
              </PlaygroundSection>
            </PlaygroundGrid>
          </TabsPanel>

          <TabsPanel value="feedback">
            <PlaygroundGrid>
              <PlaygroundSection
                description="Toast variants, promise handling, loading update, actions, persistence, and long text."
                title="Toast"
              >
                <div className="flex flex-wrap gap-2">
                  <Button
                    onClick={() => {
                      stellaToast.success("Saved");
                    }}
                  >
                    Success
                  </Button>
                  <Button
                    onClick={() => {
                      notifyUserProblem("expected", "Unable to save", {
                        description: "The server rejected the update.",
                      });
                    }}
                    variant="destructive-outline"
                  >
                    Error
                  </Button>
                  <Button
                    onClick={() => {
                      stellaToast.warning("Missing approver", {
                        action: {
                          label: "Assign",
                          onClick: () => {
                            stellaToast.info("Assignee picker opened");
                          },
                        },
                      });
                    }}
                    variant="outline"
                  >
                    Action
                  </Button>
                  <Button onClick={showUpdatingToast} variant="outline">
                    Loading update
                  </Button>
                  <Button onClick={showPromiseToast} variant="outline">
                    Promise
                  </Button>
                  <Button
                    onClick={() => {
                      stellaToast.info(
                        "This is a deliberately long notification title that should wrap cleanly inside the toast viewport",
                        {
                          description:
                            "Descriptions should wrap without pushing the close button out of the stellaToast.",
                        },
                      );
                    }}
                    variant="outline"
                  >
                    Long text
                  </Button>
                </div>
              </PlaygroundSection>

              <PlaygroundSection
                description="Skeleton blocks and scroll fade treatment."
                title="Loading"
              >
                <div className="space-y-3">
                  <Skeleton className="h-5 w-2/3" />
                  <Skeleton className="h-20 w-full rounded-lg" />
                  <div className="h-40 rounded-lg border">
                    <ScrollArea scrollFade scrollbarGutter>
                      <div className="space-y-3 p-4">
                        {Array.from({ length: 12 }, (_, index) => (
                          <div className="flex items-center gap-3" key={index}>
                            <Skeleton className="size-8 rounded-full" />
                            <div className="flex-1 space-y-2">
                              <Skeleton className="h-3 w-1/2" />
                              <Skeleton className="h-3 w-3/4" />
                            </div>
                          </div>
                        ))}
                      </div>
                    </ScrollArea>
                  </div>
                </div>
              </PlaygroundSection>

              <PlaygroundSection
                description="Avatars with image, fallback, sizes, and grouped text."
                title="Avatar"
              >
                <div className="flex items-center gap-4">
                  <Avatar className="size-10">
                    <AvatarImage
                      alt="Anna Novak"
                      src="https://images.unsplash.com/photo-1494790108377-be9c29b29330?auto=format&fit=crop&w=128&q=80"
                    />
                    <AvatarFallback>AN</AvatarFallback>
                  </Avatar>
                  <Avatar>
                    <AvatarFallback>MS</AvatarFallback>
                  </Avatar>
                  <Avatar className="text-3xs size-6">
                    <AvatarFallback>KL</AvatarFallback>
                  </Avatar>
                </div>
              </PlaygroundSection>
            </PlaygroundGrid>
          </TabsPanel>

          <TabsPanel value="data">
            <PlaygroundGrid>
              <PlaygroundSection
                description="Frame container, panel header, panel body, and footer slots."
                title="Frame"
              >
                <Frame>
                  <FrameHeader>
                    <FrameTitle>Workspace health</FrameTitle>
                    <FrameDescription>
                      Shared frame treatment for dense operational surfaces.
                    </FrameDescription>
                  </FrameHeader>
                  <FramePanel>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <Metric
                        icon={<SecurityIcon />}
                        label="Access"
                        value="24"
                      />
                      <Metric icon={<ClockIcon />} label="Due" value="7" />
                      <Metric icon={<MailIcon />} label="Unread" value="12" />
                    </div>
                  </FramePanel>
                  <FrameFooter>
                    <Button size="sm" variant="outline">
                      View audit log
                    </Button>
                  </FrameFooter>
                </Frame>
              </PlaygroundSection>

              <PlaygroundSection
                description="Table header, body, selected row, footer, caption, and overflow behavior."
                title="Table"
              >
                <Frame>
                  <FramePanel className="p-0">
                    <Table>
                      <TableCaption>Mock matters</TableCaption>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Matter</TableHead>
                          <TableHead>Owner</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead>Due</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {TABLE_ROWS.map((row, index) => (
                          <TableRow
                            data-state={index === 1 ? "selected" : undefined}
                            key={row.matter}
                          >
                            <TableCell>{row.matter}</TableCell>
                            <TableCell>{row.owner}</TableCell>
                            <TableCell>{row.status}</TableCell>
                            <TableCell>{row.due}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                      <TableFooter>
                        <TableRow>
                          <TableCell colSpan={3}>Total</TableCell>
                          <TableCell>3</TableCell>
                        </TableRow>
                      </TableFooter>
                    </Table>
                  </FramePanel>
                </Frame>
              </PlaygroundSection>

              <PlaygroundSection
                description="Separators, icon/text rows, and dense list content."
                title="Separator"
              >
                <div className="flex flex-col gap-3 text-sm">
                  <div className="flex items-center gap-2">
                    <UserIcon className="text-muted-foreground size-4" />
                    Owner changed to M. Novak
                  </div>
                  <Separator />
                  <div className="flex items-center gap-2">
                    <LinkIcon className="text-muted-foreground size-4" />
                    Link copied to clipboard
                  </div>
                  <Separator />
                  <div className="flex h-10 items-center gap-3">
                    <span>Left</span>
                    <Separator orientation="vertical" />
                    <span>Right</span>
                  </div>
                </div>
              </PlaygroundSection>

              <PlaygroundSection
                description="Weekly activity beside a muted count, as at the end of a list row; the time axis follows the reading direction."
                title="Sparkline"
              >
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-2 rounded-md border p-3">
                    <SparklineRows />
                  </div>
                  <div
                    className="flex flex-col gap-2 rounded-md border p-3"
                    dir="rtl"
                  >
                    <SparklineRows />
                  </div>
                </div>
              </PlaygroundSection>

              <PlaygroundSection
                description="dir isolation for mixed LTR/RTL user text. Compare an unwrapped string with BidiText so punctuation and neighboring runs stay in place."
                title="BidiText"
              >
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <span className="text-muted-foreground text-xs">
                      Unwrapped
                    </span>
                    <div className="rounded-lg border px-3 py-2 text-sm">
                      {BIDI_MIXED_PARTY}
                    </div>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-muted-foreground text-xs">
                      Isolated
                    </span>
                    <div className="rounded-lg border px-3 py-2 text-sm">
                      <BidiText>{BIDI_MIXED_PARTY}</BidiText>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-muted-foreground text-xs">
                    {'as="span" next to surrounding LTR'}
                  </span>
                  <p className="rounded-lg border px-3 py-2 text-sm">
                    Filed against{" "}
                    <BidiText as="span">{BIDI_MIXED_PARTY}</BidiText> yesterday.
                  </p>
                </div>

                <div className="flex flex-col gap-3 text-sm">
                  <div className="flex flex-col gap-1">
                    <span className="text-muted-foreground text-xs">
                      {'as="div"'}
                    </span>
                    <BidiText as="div">{BIDI_MIXED_CITATION}</BidiText>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-muted-foreground text-xs">
                      {'as="p"'}
                    </span>
                    <BidiText as="p">{BIDI_MIXED_CITATION}</BidiText>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-muted-foreground text-xs">
                      {'direction="rtl"'}
                    </span>
                    <BidiText as="div" direction="rtl">
                      {BIDI_MIXED_CITATION}
                    </BidiText>
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-muted-foreground text-xs">
                      {'direction="ltr"'}
                    </span>
                    <BidiText as="div" direction="ltr">
                      {BIDI_MIXED_CITATION}
                    </BidiText>
                  </div>
                </div>
              </PlaygroundSection>
            </PlaygroundGrid>
          </TabsPanel>

          <TabsPanel value="chat">
            <PlaygroundGrid>
              <PlaygroundSection
                description="Production streaming-step rows. Hover to reveal the disclosure control; expand a row to inspect its input and output."
                title="Tool activity"
              >
                <ToolActivityPlayground />
              </PlaygroundSection>
              <PlaygroundSection
                description="Production chat renderer sample. Use this to review shared assistant response controls."
                title="Shared renderer"
              >
                <SharedChatRendererSample />
              </PlaygroundSection>
              <PlaygroundSection
                description="Floating affordance that fades in once the container is scrolled past its threshold and jumps back to the top."
                title="Scroll to top"
              >
                <ScrollToTopPlayground />
              </PlaygroundSection>
            </PlaygroundGrid>
          </TabsPanel>
        </Tabs>
      </div>
    </div>
  );
}

const RATE_TABLE_NAME = "Standard 2026";
const RATE_TABLE_ENTRY_COUNT = 3;
const EXPENSE_NAME = "Court filing fee";
const EXPENSE_AMOUNT_CENTS = 12_500;
const INVOICE_LINE_DESCRIPTION = "Review of the draft supply agreement";

function DestructiveConfirmPlayground() {
  const t = useTranslations();
  const amount = formatCurrencyAmount(EXPENSE_AMOUNT_CENTS, "EUR");
  const rateTable = {
    confirmLabel: t("billing.rates.deleteRateTable"),
    description: t("billing.rates.deleteRateTableConsequence", {
      count: RATE_TABLE_ENTRY_COUNT,
    }),
    title: t("common.deleteNamedTitle", { name: RATE_TABLE_NAME }),
  };
  const examples = [
    { ...rateTable, id: "rate-table", outcome: "done" },
    {
      confirmLabel: t("billing.expenses.deleteExpense"),
      description: t("billing.expenses.deleteConsequence", { amount }),
      id: "expense",
      outcome: "done",
      title: t("common.deleteNamedTitle", { name: EXPENSE_NAME }),
    },
    {
      confirmLabel: t("billing.invoices.removeLine"),
      description: t("billing.invoices.removeRecordedLineConsequence"),
      id: "invoice-line",
      outcome: "done",
      title: t("billing.invoices.removeLineTitle", {
        description: INVOICE_LINE_DESCRIPTION,
      }),
    },
    {
      confirmLabel: t("common.deleteComment"),
      description: t("common.cannotBeUndone"),
      id: "comment",
      outcome: "done",
      title: t("common.deleteCommentTitle"),
    },
    { ...rateTable, id: "fails", outcome: "fails" },
  ] as const;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {examples.map(({ id, outcome, ...content }) => (
        <DestructiveConfirm
          {...content}
          cancelLabel={t("common.cancel")}
          describeFailure={(error) =>
            describeUserError(error, t("errors.actionFailed"))
          }
          key={id}
          onConfirm={async () => {
            await sleep(900);
            return outcome === "fails"
              ? { type: "failed", message: t("errors.actionFailed") }
              : outcome;
          }}
          trigger={
            <Button data-testid={`confirm-${id}`} variant="destructive-outline">
              {content.confirmLabel}
            </Button>
          }
        />
      ))}
    </div>
  );
}

const MATTER_CONFIRMATION = "Supply agreement review";
const CONTACT_CONFIRMATION = "Anna Novak";

function DestructiveConfirmDialogPlayground() {
  const t = useTranslations();
  const [matterOpen, setMatterOpen] = useState(false);
  const [contactOpen, setContactOpen] = useState(false);
  const [contactLoading, setContactLoading] = useState(false);

  const handleMatterConfirm = async () => {
    stellaToast.success(
      t("workspaces.deletedItem", { name: MATTER_CONFIRMATION }),
    );
    return await Promise.resolve("done" as const);
  };

  const handleContactConfirm = async () => {
    setContactLoading(true);
    await sleep(900);
    setContactLoading(false);
    stellaToast.success(
      t("workspaces.deletedItem", { name: CONTACT_CONFIRMATION }),
    );
    return "done" as const;
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          onClick={() => setMatterOpen(true)}
          variant="destructive-outline"
        >
          {t("workspaces.deleteWorkspace")}
        </Button>
        <Button
          onClick={() => setContactOpen(true)}
          variant="destructive-outline"
        >
          {t("contacts.deleteContact")}
        </Button>
      </div>
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmation={MATTER_CONFIRMATION}
        confirmLabel={t("workspaces.deleteWorkspace")}
        description={t("common.cannotBeUndone")}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        inputLabel={t("workspaces.deleteMatter.typeName")}
        nameCopyInTitle={(copy) => (
          <CopyControl
            {...copy}
            iconOnly
            label={t("workspaces.deleteMatter.copyName")}
            size="icon-xs"
            variant="ghost"
          />
        )}
        onConfirm={handleMatterConfirm}
        onOpenChange={setMatterOpen}
        open={matterOpen}
        title={t("workspaces.deleteMatter.title", {
          name: MATTER_CONFIRMATION,
        })}
      />
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmation={CONTACT_CONFIRMATION}
        confirmLabel={t("common.delete")}
        description={t("contacts.deleteContactConfirmDescription")}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        inputLabel={t("common.typeNameToConfirm")}
        loading={contactLoading}
        onConfirm={handleContactConfirm}
        onOpenChange={(open) => {
          setContactOpen(open);
          if (!open) {
            setContactLoading(false);
          }
        }}
        open={contactOpen}
        title={t("contacts.deleteContact")}
      />
    </>
  );
}

function SegmentedIconTogglePlayground() {
  const t = useTranslations();
  const [density, setDensity] = useState<"compact" | "comfortable">("compact");
  const [contentMode, setContentMode] = useState<"tight" | "fit-content">(
    "tight",
  );
  const [viewMode, setViewMode] = useState<"timeline" | "list">("timeline");

  const densityOptions = [
    { value: "compact", icon: Rows3Icon, label: t("common.compact") },
    {
      value: "comfortable",
      icon: Rows2Icon,
      label: t("common.comfortable"),
    },
  ] as const;
  const contentModeOptions = [
    {
      value: "tight",
      icon: AlignJustifyIcon,
      label: t("workspaces.table.tightContent"),
    },
    {
      value: "fit-content",
      icon: WrapTextIcon,
      label: t("workspaces.table.wrapContent"),
    },
  ] as const;
  const viewModeOptions = [
    {
      value: "timeline",
      icon: Clock3Icon,
      label: t("workspaces.overview.activity.views.timeline"),
    },
    {
      value: "list",
      icon: ListIcon,
      label: t("workspaces.overview.activity.views.list"),
    },
  ] as const;

  const densityLabel = densityOptions.find(
    (option) => option.value === density,
  )?.label;
  const contentModeLabel = contentModeOptions.find(
    (option) => option.value === contentMode,
  )?.label;
  const viewModeLabel = viewModeOptions.find(
    (option) => option.value === viewMode,
  )?.label;

  return (
    <>
      <div className="grid gap-2 rounded-md border p-3">
        <code className="text-muted-foreground text-xs">compact</code>
        <div className="flex flex-wrap items-center gap-3">
          <SegmentedIconToggle
            onChange={setDensity}
            options={densityOptions}
            value={density}
          />
          <span className="text-sm">{densityLabel}</span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <SegmentedIconToggle
            onChange={setContentMode}
            options={contentModeOptions}
            value={contentMode}
          />
          <span className="text-sm">{contentModeLabel}</span>
        </div>
      </div>
      <div className="grid gap-2 rounded-md border p-3">
        <code className="text-muted-foreground text-xs">touch</code>
        <div className="flex flex-wrap items-center gap-3">
          <SegmentedIconToggle
            onChange={setViewMode}
            options={viewModeOptions}
            size="touch"
            value={viewMode}
          />
          <span className="text-sm">{viewModeLabel}</span>
        </div>
      </div>
    </>
  );
}

function ScrollToTopPlayground() {
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  return (
    <div className="relative h-64 overflow-hidden rounded-lg border">
      <div ref={scrollContainerRef} className="h-full overflow-y-auto p-4">
        <div className="text-muted-foreground flex flex-col gap-4 text-sm">
          {Array.from({ length: 20 }, (_, index) => (
            <p key={index}>
              Scroll row {index + 1} — keep scrolling to reveal the
              scroll-to-top button.
            </p>
          ))}
        </div>
      </div>
      <ScrollToTop scrollContainerRef={scrollContainerRef} threshold={120} />
    </div>
  );
}

function PlaygroundGrid({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-5 py-5 lg:grid-cols-2">{children}</div>
  );
}

function PlaygroundSection({
  children,
  description,
  title,
}: {
  children: React.ReactNode;
  description: string;
  title: string;
}) {
  return (
    <section className="bg-background flex min-w-0 flex-col gap-4 rounded-lg border p-4 shadow-xs/5">
      <div className="flex flex-col gap-1">
        <Heading level={2} variant="label">
          {title}
        </Heading>
        <p className="text-muted-foreground text-sm">{description}</p>
      </div>
      <div className="flex min-w-0 flex-col gap-4">{children}</div>
    </section>
  );
}

function Metric({
  icon,
  label,
  value,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
}) {
  return (
    <div className="flex items-center gap-3 rounded-lg border p-3">
      <div className="text-muted-foreground [&_svg]:size-4">{icon}</div>
      <div className="min-w-0">
        <div className="text-lg leading-none font-semibold">{value}</div>
        <div className="text-muted-foreground mt-1 text-xs">{label}</div>
      </div>
    </div>
  );
}

const SHARED_CHAT_RENDERER_MESSAGES = [
  {
    id: "dev-user-copy-1",
    parts: [
      {
        type: "text",
        content: "Give me a quick first read on indemnity exposure.",
      },
    ],
    role: "user",
  },
  {
    id: "dev-assistant-copy-1",
    parts: [
      {
        type: "text",
        content:
          "The first read is medium exposure: broad carve-outs, a short survival period, and a relatively small escrow.",
      },
    ],
    role: "assistant",
  },
  {
    id: "dev-user-copy-2",
    parts: [
      {
        type: "text",
        content: "Now make that client-ready.",
      },
    ],
    role: "user",
  },
  {
    id: "dev-assistant-copy-2",
    parts: [
      {
        type: "text",
        content: [
          "**Indemnity position.** The draft creates a medium exposure profile.",
          "",
          "- Tax and environmental carve-outs sit outside the main cap.",
          "- The survival period is 24 months, shorter than the playbook standard.",
          "- The escrow covers only 10% of the purchase price.",
          "",
          "Recommended next step: ask for a 36-month survival period and bring tax claims back under a negotiated sub-cap.",
        ].join("\n"),
      },
    ],
    role: "assistant",
  },
] satisfies PersistedChatMessage[];

function SharedChatRendererSample() {
  const [activitySession] = useState(() => ({
    reportedUnknownActivityTypes: new Set<string>(),
  }));
  return (
    <div className="bg-popover/40 flex flex-col gap-4 rounded-2xl border p-4">
      <ChatMattersContext
        value={{
          createDocumentMattersView: { type: "empty" },
        }}
      >
        <ChatApprovalContext
          value={createPlaygroundChatApproval("dev-active-organization")}
        >
          <ChatThreadMessages
            threadAnonymization={{ status: "unknown" }}
            activitySession={activitySession}
            messages={SHARED_CHAT_RENDERER_MESSAGES}
            onAskUserSubmit={() => {
              /* no-op in playground */
            }}
            onCreateDocumentResolve={() => {
              /* no-op in playground */
            }}
            onOpenCreatedDocument={() => {
              /* no-op in playground */
            }}
            onResend={() => {
              /* no-op in playground */
            }}
            streamdownComponents={{
              a: renderPlaygroundAnchor,
            }}
          />
        </ChatApprovalContext>
      </ChatMattersContext>
    </div>
  );
}

const COMPLETED_TOOL_STEP = {
  type: "tool-call",
  id: "playground-tool-complete",
  name: "search-chat-history",
  arguments: JSON.stringify({ query: "indemnity survival period" }),
  state: "complete",
  input: { query: "indemnity survival period" },
  output: {
    query: "indemnity survival period",
    results: [
      {
        messageId: "playground-message-indemnity",
        role: "assistant",
        revision: 0,
        edited: false,
        excerpt: "The playbook uses a 36-month survival period.",
        createdAt: "2026-07-21T10:30:00.000Z",
      },
    ],
  },
} satisfies ChatToolCallPart;

const COMPLETED_CODE_TOOL_STEP = {
  type: "tool-call",
  id: "playground-tool-complete-second",
  name: "execute_typescript",
  arguments: JSON.stringify({
    typescriptCode:
      "const matches = await searchWorkspace({ query: 'environmental indemnity carve-outs' });",
  }),
  state: "complete",
  input: {
    typescriptCode: `const matches = await searchWorkspace({
  query: "environmental indemnity carve-outs",
  limit: 5,
});

return matches.map(({ title, excerpt }) => ({ title, excerpt }));`,
  },
  output: {
    logs: ["Found 3 matching clauses", "Normalized citations"],
    value: [
      { title: "Indemnity playbook", excerpt: "Excluded from the general cap" },
    ],
  },
} satisfies ChatToolCallPart;

const RUNNING_TOOL_STEP = {
  type: "tool-call",
  id: "playground-tool-running",
  name: "search-chat-history",
  arguments: JSON.stringify({ query: "closing conditions" }),
  state: "input-complete",
  input: { query: "closing conditions" },
} satisfies ChatToolCallPart;

function ToolActivityPlayground() {
  const t = useTranslations();

  return (
    <div className="flex flex-col">
      <div className="bg-muted/25 mb-3 flex flex-wrap gap-x-5 gap-y-2 rounded-lg px-3 py-2.5">
        <div className="text-muted-foreground flex items-center gap-2 text-xs">
          <StatusMark status="pending" />
          <span>{t("chat.toolCall.statusWaiting")}</span>
        </div>
        <div className="text-muted-foreground flex items-center gap-2 text-xs">
          <StatusMark status="running" />
          <span>{t("chat.thinking")}</span>
        </div>
        <div className="text-muted-foreground flex items-center gap-2 text-xs">
          <StatusMark status="done" />
          <span>{t("common.done")}</span>
        </div>
        <div className="text-muted-foreground flex items-center gap-2 text-xs">
          <StatusMark status="failed" />
          <span>{t("chat.toolCall.interrupted")}</span>
        </div>
      </div>
      <ToolCallCard
        activeOrganizationId="playground"
        failureOutcome="terminal"
        part={COMPLETED_TOOL_STEP}
      />
      <ToolCallCard
        activeOrganizationId="playground"
        failureOutcome="terminal"
        part={COMPLETED_CODE_TOOL_STEP}
        showDetails
      />
      <ToolCallCard
        activeOrganizationId="playground"
        failureOutcome="terminal"
        part={RUNNING_TOOL_STEP}
      />
    </div>
  );
}
