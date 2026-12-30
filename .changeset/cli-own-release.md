---
"@stll/cli": minor
---

Standalone executables are released under `cli-v<version>`, and `stella update` installs from there. An executable installed earlier cannot update itself to this version. If you used the stella installer, run the installer again. To switch to npm instead, first remove the file it placed (`~/.local/bin/stella`, on Windows `%USERPROFILE%\.local\bin\stella.exe`), then run `npm install -g @stll/cli`; otherwise the old program stays first in `PATH`.
