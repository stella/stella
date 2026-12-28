"""Configure the Finder window and assets for the Stella disk image."""

from pathlib import Path
from typing import Literal


def _asset(inputs: object, key: Literal["app", "background", "volume_icon"]) -> Path:
    if isinstance(inputs, dict) and isinstance(value := inputs.get(key), str):
        return Path(value).resolve()
    message = f"Expected a dmgbuild path for {key}"
    raise ValueError(message)


# dmgbuild injects its -D arguments into the settings namespace.
_inputs: object = locals()["defines"]

APP_ICON_POSITION = (180, 210)
APPLICATIONS_ICON_POSITION = (480, 210)
DMG_WINDOW_POSITION = (200, 120)
DMG_WINDOW_SIZE = (660, 400)

app_path = _asset(_inputs, "app")
background_path = _asset(_inputs, "background")
volume_icon_path = _asset(_inputs, "volume_icon")

app_name = app_path.name
files = [str(app_path)]
symlinks = {"Applications": "/Applications"}
icon = str(volume_icon_path)
background = str(background_path)

format = "UDZO"  # ruff: ignore[builtin-variable-shadowing]
filesystem = "HFS+"
window_rect = (DMG_WINDOW_POSITION, DMG_WINDOW_SIZE)
default_view = "icon-view"
show_status_bar = False
show_tab_view = False
show_toolbar = False
show_pathbar = False
show_sidebar = False

icon_size = 112
text_size = 14
label_pos = "bottom"
icon_locations = {
    app_name: APP_ICON_POSITION,
    "Applications": APPLICATIONS_ICON_POSITION,
}
hide_extensions = [app_name]
