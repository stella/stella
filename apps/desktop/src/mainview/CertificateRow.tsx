import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { Button } from "@stll/ui/button";
import { FIELD_TRIGGER_CLASS_NAME } from "@stll/ui/field-trigger";
import { ChevronsUpDownIcon, InfoIcon } from "@stll/ui/icons";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

export const CERTIFICATE_FIELD_ID = "identities";
const LABEL_ID = "certificateLabel";

/** Draws the row into a plain dialog, which keeps its state and measures its
 *  content right after each drawing. */
export const mountCertificateRow = (host: HTMLElement) => {
  const root = createRoot(host);
  return (props: CertificateRowProps) => {
    flushSync(() => root.render(<CertificateRow {...props} />));
  };
};

type CertificateRowProps = {
  labels: {
    certificate: string;
    choose: string;
    details: string;
    search: string;
    searching: string;
  };
  /** The certificates to choose from; `null` leaves only the details button. */
  choices: { id: string; name: string }[] | null;
  /** Not among the choices once that certificate went away. */
  chosenId: string | null;
  isSearching: boolean;
  isMenuOpen: boolean;
  areDetailsOpen: boolean;
  onChoose: (id: string) => void;
  onMenuOpenChange: (isOpen: boolean) => void;
  onSearch: () => void;
  onToggleDetails: () => void;
};

const CertificateRow = ({
  areDetailsOpen,
  choices,
  onToggleDetails,
  ...field
}: CertificateRowProps) => (
  <>
    <div className="flex items-center justify-between gap-2">
      <span className="text-muted-foreground text-xs" id={LABEL_ID}>
        {choices ? field.labels.certificate : field.labels.details}
      </span>
      <Button
        aria-controls="more"
        aria-expanded={areDetailsOpen}
        aria-label={field.labels.details}
        className="pointer-coarse:size-11"
        size="icon-sm"
        tooltip={field.labels.details}
        type="button"
        variant="ghost"
        onClick={({ currentTarget }) => {
          // WebKit takes the focus away on a click instead of giving it.
          currentTarget.focus();
          onToggleDetails();
        }}
      >
        <InfoIcon />
      </Button>
    </div>
    {choices && <CertificateField {...field} choices={choices} />}
  </>
);

type CertificateFieldProps = Omit<
  CertificateRowProps,
  "areDetailsOpen" | "choices" | "onToggleDetails"
> & { choices: NonNullable<CertificateRowProps["choices"]> };

/**
 * A menu rather than a select: searching for a card is an action in the same
 * list, and a select on Windows picks what the arrow keys pass over.
 */
const CertificateField = ({
  labels,
  choices,
  chosenId,
  isSearching,
  isMenuOpen,
  onChoose,
  onMenuOpenChange,
  onSearch,
}: CertificateFieldProps) => (
  <Menu
    open={isMenuOpen}
    onOpenChange={(isOpen) => onMenuOpenChange(isOpen && !isSearching)}
  >
    <MenuTrigger
      aria-disabled={isSearching}
      aria-labelledby={`${LABEL_ID} ${CERTIFICATE_FIELD_ID}`}
      className={cn(
        FIELD_TRIGGER_CLASS_NAME,
        "mt-1 h-12 rounded-xl px-4 text-base font-medium before:rounded-xl sm:text-base",
        isSearching && "text-muted-foreground",
      )}
      id={CERTIFICATE_FIELD_ID}
    >
      {/* The open list shows a long name whole. */}
      <TruncatedText className="flex-1" hint={false}>
        <bdi>
          {isSearching
            ? labels.searching
            : (choices.find(({ id }) => id === chosenId)?.name ??
              labels.choose)}
        </bdi>
      </TruncatedText>
      <ChevronsUpDownIcon />
    </MenuTrigger>
    <MenuPopup
      align="start"
      className="w-(--anchor-width) rounded-xl before:rounded-xl"
      // Over the field, as a select opens: the small window has no room
      // below it.
      sideOffset={({ anchor }) => -anchor.height}
    >
      <MenuRadioGroup
        aria-labelledby={LABEL_ID}
        value={chosenId}
        onValueChange={(id) => {
          if (id !== null) {
            onChoose(id);
          }
        }}
      >
        {choices.map(({ id, name }) => (
          <MenuRadioItem
            className="py-2 text-base sm:text-base"
            closeOnClick
            key={id}
            value={id}
          >
            <span className="wrap-anywhere">
              <bdi>{name}</bdi>
            </span>
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
      <MenuSeparator />
      <MenuItem
        className="py-2 text-base sm:text-base"
        inset
        onClick={() => onSearch()}
      >
        {labels.search}
      </MenuItem>
    </MenuPopup>
  </Menu>
);
