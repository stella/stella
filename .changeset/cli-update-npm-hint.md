---
"@stll/cli": patch
---

When `stella update` cannot download the standalone executable, the message names the file to remove before switching to npm. An executable installed before the CLI had its own releases cannot update itself: run the stella installer again. To switch to npm instead, first remove the file the installer placed (`~/.local/bin/stella`, on Windows `%USERPROFILE%\.local\bin\stella.exe`), then run `npm install -g @stll/cli`; otherwise the old program stays first in `PATH`.
