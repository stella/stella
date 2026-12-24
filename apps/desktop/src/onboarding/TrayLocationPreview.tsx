import type { ReactElement } from "react";

import { useLocale, useNow } from "use-intl";

import { DirectionalIcon } from "@stll/ui/directional-icon";
import {
  BatteryFullIcon,
  ChevronRightIcon,
  SearchIcon,
  Settings2Icon,
  WifiIcon,
} from "@stll/ui/icons";
import { StellaMark } from "@stll/ui/stella-mark";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import trayTile from "../../src-tauri/icons/32x32.png";
import { DESKTOP_PLATFORM } from "../shared/use-clipboard-shortcut";
import type {
  MenuBarIcons,
  TrayLocation,
  TrayMenuEntry,
} from "./onboarding-types";

const CLOCK_UPDATE_MS = 1000;

/** The app's language in the region the system is set to (English on a Czech
 *  computer), which decides the order of the date and a 12 or 24 hour clock. */
const systemLocale = (locale: string) => {
  const { language } = new Intl.Locale(locale);
  return (
    navigator.languages.find(
      (candidate) => new Intl.Locale(candidate).language === language,
    ) ?? locale
  );
};

/** The computer's own clock, ticking, as the system bar writes it: one line
 *  in the menu bar, the time over the date in the Windows taskbar. */
const Clock = ({ taskbarDate }: { taskbarDate: string | null }) => {
  const locale = systemLocale(useLocale());
  const now = useNow({ updateInterval: CLOCK_UPDATE_MS });
  const time = { hour: "numeric", minute: "2-digit" } as const;
  if (DESKTOP_PLATFORM === "windows") {
    return (
      <span className="ms-1.5 flex flex-col text-end text-xs leading-tight whitespace-nowrap tabular-nums">
        <span>{new Intl.DateTimeFormat(locale, time).format(now)}</span>
        <span>
          {taskbarDate ??
            new Intl.DateTimeFormat(locale, { dateStyle: "short" }).format(now)}
        </span>
      </span>
    );
  }
  return (
    <span className="ms-1.5 text-xs whitespace-nowrap tabular-nums">
      {new Intl.DateTimeFormat(locale, {
        ...time,
        day: "numeric",
        month: "short",
        weekday: "short",
      }).format(now)}
    </span>
  );
};

/** The symbols of the Windows taskbar, from the icon font every supported
 *  Windows ships. */
const WINDOWS_SYMBOLS = {
  battery: "\uE83F",
  volume: "\uE767",
  wifi: "\uE701",
} as const;

const WINDOWS_SYMBOL_FONT = {
  fontFamily: '"Segoe Fluent Icons", "Segoe MDL2 Assets"',
};

const WindowsSymbol = ({ name }: { name: keyof typeof WINDOWS_SYMBOLS }) => (
  <span className="text-base leading-none" style={WINDOWS_SYMBOL_FONT}>
    {WINDOWS_SYMBOLS[name]}
  </span>
);

/** One of the menu bar's own symbols, black as the system hands it over. */
const MenuBarSymbol = ({
  className,
  fallback,
  source,
}: {
  className: string;
  fallback: ReactElement;
  source: string | null;
}) =>
  source === null ? (
    fallback
  ) : (
    <img alt="" className={cn("w-auto dark:invert", className)} src={source} />
  );

/** What sits between the app's icon and the end of the bar. */
const SystemItems = ({
  icons,
  taskbarDate,
  vertical,
}: {
  icons: MenuBarIcons;
  taskbarDate: string | null;
  vertical: boolean;
}) => {
  if (DESKTOP_PLATFORM === "windows") {
    return (
      <>
        <WindowsSymbol name="wifi" />
        <WindowsSymbol name="volume" />
        <WindowsSymbol name="battery" />
        {vertical ? null : <Clock taskbarDate={taskbarDate} />}
      </>
    );
  }
  return (
    <>
      <MenuBarSymbol
        className="h-3"
        fallback={<WifiIcon className="size-4" />}
        source={icons.wifi}
      />
      <MenuBarSymbol
        className="h-3"
        fallback={<BatteryFullIcon className="size-4.5" />}
        source={icons.battery}
      />
      {vertical ? null : (
        <>
          <MenuBarSymbol
            className="h-3.5"
            fallback={<SearchIcon className="size-3.5" />}
            source={icons.search}
          />
          <MenuBarSymbol
            className="h-3.5"
            fallback={<Settings2Icon className="size-3.5" />}
            source={icons.controlCenter}
          />
          <Clock taskbarDate={taskbarDate} />
        </>
      )}
    </>
  );
};

type EdgeLayout = {
  bar: string;
  menu: string;
  /** Windows keeps a menu on the screen by moving it to the bar's end; a Mac
   *  opens it from its icon. */
  menuFrom: "bar" | "icon";
  vertical: boolean;
};

const EDGE_LAYOUTS = {
  top: {
    bar: "inset-x-0 top-0 h-9 border-b px-3",
    menu:
      DESKTOP_PLATFORM === "windows"
        ? "end-3 top-full mt-2"
        : "start-0 top-full mt-2",
    menuFrom: DESKTOP_PLATFORM === "windows" ? "bar" : "icon",
    vertical: false,
  },
  bottom: {
    bar: "inset-x-0 bottom-0 h-11 border-t px-3",
    menu: "end-3 bottom-full mb-3",
    menuFrom: "bar",
    vertical: false,
  },
  left: {
    bar: "inset-y-0 start-0 w-11 flex-col border-e py-3",
    menu: "start-full bottom-0 ms-3",
    menuFrom: "icon",
    vertical: true,
  },
  right: {
    bar: "inset-y-0 end-0 w-11 flex-col border-s py-3",
    menu: "end-full bottom-0 me-3",
    menuFrom: "icon",
    vertical: true,
  },
} as const satisfies Record<TrayLocation["edge"], EdgeLayout>;

/** The bar and its menu are the whole picture, so they are drawn as large as
 *  the narrowest stage holds. */
const CLOSER = { zoom: 1.4 } as const;

/**
 * The corner of the user's screen where the app lives, seen closer: the
 * system bar at the edge the OS reports, with its clock running, and the
 * app's menu open under its icon, listing what the native menu lists.
 */
export const TrayLocationPreview = ({
  highlighted,
  icons,
  location,
  menu,
  taskbarDate,
}: {
  /** The feature the text beside points at. */
  highlighted: TrayMenuEntry["feature"];
  icons: MenuBarIcons;
  location: TrayLocation;
  menu: readonly (readonly TrayMenuEntry[])[];
  taskbarDate: string | null;
}) => {
  const {
    bar,
    menu: menuPlace,
    menuFrom,
    vertical,
  } = EDGE_LAYOUTS[location.edge];
  // Right-to-left systems keep the icons at the other end of the bar.
  const direction = location.along < 0.5 && !vertical ? "rtl" : "ltr";
  return (
    <div
      aria-hidden="true"
      className="absolute inset-0"
      dir="ltr"
      style={CLOSER}
    >
      <div
        className={cn(
          "bg-background absolute z-10 flex items-center justify-end gap-2.5",
          bar,
        )}
        data-tray-bar=""
        dir={direction}
      >
        <span
          className={cn(menuFrom === "icon" && "relative")}
          data-tray-icon=""
        >
          <span className="bg-accent grid size-6.5 place-items-center rounded-md">
            <AppStatusIcon />
          </span>
          <TrayMenu
            className={menuPlace}
            highlighted={highlighted}
            menu={menu}
          />
        </span>
        <SystemItems
          icons={icons}
          taskbarDate={taskbarDate}
          vertical={vertical}
        />
      </div>
    </div>
  );
};

/** The icon as the app draws it there: the bare symbol in a Mac's menu bar,
 *  the shipped tile everywhere else (`tauri.conf.json`). */
const AppStatusIcon = () =>
  DESKTOP_PLATFORM === "mac" ? (
    <StellaMark className="size-4" />
  ) : (
    <img alt="" className="size-4" draggable={false} src={trayTile} />
  );

/** The app's menu, in the proportions the system draws its menus. */
const TrayMenu = ({
  className,
  highlighted,
  menu,
}: {
  className: string;
  highlighted: TrayMenuEntry["feature"];
  menu: readonly (readonly TrayMenuEntry[])[];
}) => (
  <div
    className={cn(
      "bg-popover text-popover-foreground absolute w-56 rounded-lg border p-1.25 text-sm shadow-xl",
      className,
    )}
    data-tray-menu=""
  >
    {menu.map((group, index) => (
      <div
        className={cn(index > 0 && "mt-1.25 border-t pt-1.25")}
        dir="auto"
        key={group.map(({ label }) => label).join("|")}
      >
        {group.map(({ feature, label, submenu }) => (
          <span
            className={cn(
              "flex items-center gap-2 rounded-md px-2.5 py-1",
              feature !== null &&
                feature === highlighted &&
                "text-primary-foreground dark:text-foreground bg-(--option-blue)",
            )}
            key={label}
          >
            <TruncatedText className="flex-1" hint={false}>
              {label}
            </TruncatedText>
            {submenu ? (
              <DirectionalIcon
                className="size-3.5 shrink-0 opacity-64"
                icon={ChevronRightIcon}
              />
            ) : null}
          </span>
        ))}
      </div>
    ))}
  </div>
);
