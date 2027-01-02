#!/usr/bin/env bash
set -euo pipefail

# The pinned browser image only promises Playwright's internal encoder.
# The runner and browser both use Ubuntu Noble. Stage the distribution's
# encoder and probe in the workspace mount, with libraries scoped to those
# two commands so Chromium keeps the image's own libraries.
dir="$GITHUB_WORKSPACE/.playwright/codecs"
mkdir -p "$dir"/{bin,lib}
cp /usr/bin/{ffmpeg,ffprobe} "$dir/lib/"
ldd /usr/bin/{ffmpeg,ffprobe} | awk '$2 == "=>" && $3 ~ /^\// {print $3}' | sort -u |
  while IFS= read -r lib; do
    cp -L "$lib" "$dir/lib/"
  done
for tool in ffmpeg ffprobe; do
  cat >"$dir/bin/$tool" <<'WRAPPER'
#!/usr/bin/env bash
lib="$GITHUB_WORKSPACE/.playwright/codecs/lib"
exec /lib64/ld-linux-x86-64.so.2 --library-path "$lib" "$lib/${0##*/}" "$@"
WRAPPER
  chmod +x "$dir/bin/$tool"
done
