// Passive regression fixture for `mobile-chevron-owner/mobile-chevron-owner`:
// a chevron's meaning is chosen by name.

// oxlint-disable-next-line mobile-chevron-owner/mobile-chevron-owner -- folds or opens a menu?
import { ChevronDownIcon } from "@/icons.gen";
// expect-clean: mobile-chevron-owner/mobile-chevron-owner
import { ChoiceIcon } from "@/components/direction-icons";

export const marks = [ChevronDownIcon, ChoiceIcon];
