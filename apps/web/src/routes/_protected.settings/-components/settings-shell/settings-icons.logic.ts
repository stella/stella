import type { ComponentType } from "react";

import {
  BanknoteIcon,
  BrainIcon,
  BuildingIcon,
  CpuIcon,
  GaugeIcon,
  PlugIcon,
  SecurityIcon,
  ShieldCheckIcon,
  UserIcon,
  UsersIcon,
} from "@stll/ui/icons";

import {
  MATTERS_NAV_ITEM,
  SIDEBAR_BELL,
} from "@/components/workspace-primary-nav";
import type { SettingsMenuEntry } from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";

/** Each menu entry's icon; a new entry needs one here. What the sidebar has a
 *  row for keeps the sidebar's icon. */
export const SETTINGS_ENTRY_ICONS = {
  "/settings/account/profile": UserIcon,
  "/settings/account/notifications": SIDEBAR_BELL.icon,
  "/settings/account/security": SecurityIcon,
  "/settings/account/connections": PlugIcon,
  "/settings/account/memory": BrainIcon,
  "/settings/organization/general": BuildingIcon,
  "/settings/organization/members": UsersIcon,
  "/settings/organization/security": ShieldCheckIcon,
  "/settings/organization/ai": CpuIcon,
  "/settings/organization/matters": MATTERS_NAV_ITEM.icon,
  "/settings/organization/billing": BanknoteIcon,
  "/settings/organization/usage": GaugeIcon,
} as const satisfies Record<
  SettingsMenuEntry["to"],
  ComponentType<{ className?: string }>
>;
