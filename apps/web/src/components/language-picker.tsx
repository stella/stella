import { useQueryClient } from "@tanstack/react-query";

import { Button } from "@stll/ui/button";
import { GlobeIcon } from "@stll/ui/icons";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@stll/ui/menu";

import {
  PickerTriggerIcon,
  pickerTriggerProps,
} from "@/components/picker-trigger.pending";
import { setLang } from "@/i18n/client-document-locale";
import {
  LANG_ENDONYMS,
  selectLang,
  supportedLanguages,
  useI18nStore,
} from "@/i18n/i18n-store";
import { detached } from "@/lib/detached";

export const LanguagePicker = () => {
  const lang = useI18nStore(selectLang);

  return (
    <Menu>
      <MenuTrigger render={<Button {...pickerTriggerProps} />}>
        <PickerTriggerIcon icon={GlobeIcon} />
        {LANG_ENDONYMS[lang]}
      </MenuTrigger>
      <MenuPopup side="bottom">
        <LanguageMenuItems />
      </MenuPopup>
    </Menu>
  );
};

/** The app's languages, as the choices of an open menu. */
export const LanguageMenuItems = () => {
  const queryClient = useQueryClient();
  const lang = useI18nStore(selectLang);
  return (
    <MenuRadioGroup value={lang}>
      {supportedLanguages.map((code) => (
        <MenuRadioItem
          key={code}
          onClick={() =>
            detached(setLang(queryClient, code), "language-picker.set-lang")
          }
          value={code}
        >
          {LANG_ENDONYMS[code]}
        </MenuRadioItem>
      ))}
    </MenuRadioGroup>
  );
};
