---
"@stll/cli": minor
---

Standalone executables are released under `cli-v<version>`, and `stella update` installs from there. An executable installed earlier cannot update itself to this version: if you used the stella installer (`~/.local/bin`), run the installer again. To switch to npm instead, remove that file first, then run `npm install -g @stll/cli`; otherwise the old program stays first in `PATH`.
