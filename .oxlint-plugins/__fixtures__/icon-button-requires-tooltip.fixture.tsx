import { Button } from "@stll/ui/button";
import { PrinterIcon, SettingsIcon, XIcon } from "@stll/ui/icons";
import { MenuTrigger } from "@stll/ui/menu";
import { PopoverTrigger } from "@stll/ui/popover";
import {
  Tooltip as TooltipRoot,
  TooltipPopup,
  TooltipTrigger,
} from "@stll/ui/tooltip";

import Tooltip from "@/components/tooltip";

const t = (key: string) => key;

export const Fixture = () => (
  <div>
    {/* oxlint-disable-next-line icon-button-requires-tooltip/tooltip-is-not-a-name -- fixture: tooltip content alone does not name an icon Button */}
    <Tooltip content={t("settings")} render={<Button size="icon" />}>
      <SettingsIcon />
    </Tooltip>

    <TooltipRoot>
      {/* expect-clean: icon-button-requires-tooltip/tooltip-is-not-a-name */}
      <TooltipTrigger
        aria-label={t("close")}
        render={<Button size="icon-xs" />}
      >
        <XIcon />
      </TooltipTrigger>
      <TooltipPopup>{t("close")}</TooltipPopup>
    </TooltipRoot>

    <Tooltip content={t("settings")} render={<span />}>
      {/* oxlint-disable-next-line icon-button-requires-tooltip/tooltip-is-not-a-name -- fixture: an icon control inside a tooltip trigger still needs its own name */}
      <Button size="icon">
        <SettingsIcon />
      </Button>
    </Tooltip>

    {/* expect-clean: icon-button-requires-tooltip/tooltip-is-not-a-name */}
    <Tooltip content={t("settings")} render={<span />}>
      <Button aria-label={t("settings")} size="icon">
        <SettingsIcon />
      </Button>
    </Tooltip>

    {/* expect-clean: icon-button-requires-tooltip/tooltip-is-not-a-name */}
    <Tooltip content={t("settings")} render={<Button size="sm" />}>
      {t("settings")}
    </Tooltip>

    <Button size="sm">
      <SettingsIcon />
      {t("settings")}
    </Button>

    {/* expect-clean: icon-button-requires-tooltip/icon-button-requires-tooltip */}
    <Button aria-label={t("settings")} size="icon" tooltip={t("shortcut")}>
      <SettingsIcon />
    </Button>

    {/* oxlint-disable-next-line icon-button-requires-tooltip/tooltip-is-not-a-name -- fixture: a tooltip prop alone does not name an icon Button */}
    <Button size="icon-xs" tooltip={t("print")}>
      <PrinterIcon />
    </Button>

    {/* expect-clean: icon-button-requires-tooltip/tooltip-is-not-a-name */}
    <Button aria-label={t("print")} size="icon-xs">
      <PrinterIcon />
    </Button>

    {/* oxlint-disable-next-line icon-button-requires-tooltip/tooltip-is-not-a-name -- fixture: a tooltip prop on the rendered Button does not name the trigger */}
    <MenuTrigger render={<Button size="icon-xs" tooltip={t("more")} />}>
      <SettingsIcon />
    </MenuTrigger>

    {/* expect-clean: icon-button-requires-tooltip/tooltip-is-not-a-name */}
    <PopoverTrigger aria-label={t("search")} tooltip={t("search")}>
      <SettingsIcon />
    </PopoverTrigger>

    {/* oxlint-disable-next-line icon-button-requires-tooltip/tooltip-is-not-a-name -- fixture: a tooltip around a menu trigger does not name it */}
    <Tooltip
      content={t("more")}
      render={<MenuTrigger render={<Button size="icon-xs" />} />}
    >
      <SettingsIcon />
    </Tooltip>

    {/* expect-clean: icon-button-requires-tooltip/tooltip-is-not-a-name */}
    <MenuTrigger
      aria-label={t("more")}
      render={<Button size="icon-xs" />}
    >
      <SettingsIcon />
    </MenuTrigger>

    {/* oxlint-disable-next-line icon-button-requires-tooltip/icon-button-requires-tooltip -- fixture: unlabeled icon-only Button must be reported */}
    <Button size="icon">
      <SettingsIcon />
    </Button>

    <Button aria-label={t("close")} size="icon-xs">
      <XIcon />
    </Button>

    {/* oxlint-disable-next-line icon-button-requires-tooltip/icon-button-requires-tooltip -- fixture: a text-size Button derives no tooltip from its label */}
    <Button aria-label={t("close")} size="sm">
      <XIcon />
    </Button>

    {/* oxlint-disable-next-line icon-button-requires-tooltip/icon-button-requires-tooltip -- fixture: native icon-only button without tooltip must be reported */}
    <button aria-label={t("close")} type="button">
      <XIcon />
    </button>

    {/* oxlint-disable-next-line icon-button-requires-tooltip/icon-button-requires-tooltip -- fixture: trigger rendered as an icon Button without tooltip must be reported */}
    <MenuTrigger render={<Button size="icon-xs" />}>
      <SettingsIcon />
    </MenuTrigger>
  </div>
);
