#!/bin/sh
# Install a built Workbench kit from beside this file or an HTTPS download directory.
set -eu
umask 077

fail() {
  printf 'Workbench: %s\n' "$1" >&2
  exit 1
}

[ "$(uname -s)/$(uname -m)" = 'Darwin/arm64' ] || fail 'This kit requires an Apple Silicon Mac.'
platform=darwin-arm64
home=${WORKBENCH_HOME:-"$HOME/.t3-workbench"}
case "$home" in /*) ;; *) fail 'WORKBENCH_HOME must be an absolute path.' ;; esac
[ "$home" != / ] || fail 'The filesystem root cannot be used as a Workbench home.'
base=${WORKBENCH_DOWNLOAD_BASE:-}
local_kit=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
case "$base" in ''|https://*) ;; *) fail 'The download directory must use HTTPS.' ;; esac

mkdir -p "$home/runtime/versions" "$home/userdata"
launcher="$home/Open Workbench.command"
app="$home/Agent Workbench.app"
if [ -e "$app" ] || [ -L "$app" ]; then
  [ ! -L "$app" ] && [ -f "$app/Contents/Resources/.workbench-managed" ] ||
    fail 'An existing app is already using that filename.'
fi
if [ -e "$launcher" ] || [ -L "$launcher" ]; then
  [ ! -L "$launcher" ] && [ -f "$launcher" ] && grep -Fxq '# Managed by the Agent Workbench installer.' "$launcher" ||
    fail 'An existing launcher is already using that filename.'
fi
lock="$home/runtime/install.lock"
mkdir "$lock" 2>/dev/null || fail 'Another installation is in progress.'
stage=
backup_dir=
cleanup() {
  if [ -n "$stage" ]; then rm -rf "$stage"; fi
  if [ -n "$backup_dir" ]; then rmdir "$backup_dir" 2>/dev/null || true; fi
  rmdir "$lock"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM
stage=$(mktemp -d "$home/runtime/.staging.XXXXXX")

/usr/bin/osacompile -o "$stage/Agent Workbench.app" <<'APP'
on run
  set appPath to POSIX path of (path to me)
  set launcher to appPath & "../Open Workbench.command"
  try
    do shell script "/bin/sh " & quoted form of launcher & " --open-app"
  on error errorText
    display alert "Agent Workbench" message errorText as warning
  end try
end run
APP
touch "$stage/Agent Workbench.app/Contents/Resources/.workbench-managed"

get_file() {
  if [ -n "$base" ]; then
    curl --proto '=https' --proto-redir '=https' --retry 3 -fsSL "${base%/}/$1" -o "$2"
  else
    cp "$local_kit/$1" "$2"
  fi
}

get_file "$platform.txt" "$stage/manifest" || fail "Could not read $platform.txt. Keep the installer and its bundle together."
IFS=' ' read -r version expected extra < "$stage/manifest"
case "$version" in ''|*[!a-zA-Z0-9-]*) fail 'Invalid bundle version.' ;; esac
case "$expected" in ''|*[!a-f0-9]*) fail 'Invalid bundle checksum.' ;; esac
[ "${#expected}" -eq 64 ] && [ -z "$extra" ] || fail 'Invalid bundle manifest.'
archive="workbench-$version-$platform.tar.gz"
target="$home/runtime/versions/$version"
get_file "$archive" "$stage/$archive" || fail "Could not download or copy $archive."
actual=$(shasum -a 256 < "$stage/$archive" | cut -d ' ' -f 1)
[ "$actual" = "$expected" ] || fail 'Bundle checksum mismatch. The previous installation was kept.'
runtime="$target"
if [ -d "$target" ]; then
  [ -f "$target/.install-complete" ] && [ "$(cat "$target/.install-complete")" = "$expected" ] ||
    fail 'This version already exists with a different or incomplete installation.'
else
  printf 'Installing Workbench %s…\n' "$version"
  runtime="$stage/runtime"
  mkdir "$runtime"
  tar -xzf "$stage/$archive" -C "$runtime"
fi
[ -f "$runtime/dist/client/index.html" ] || fail 'The bundle is missing the Workbench UI.'
[ -f "$runtime/dependencies.json" ] || fail 'The bundle is missing its runtime inventory.'
"$runtime/node/bin/node" "$runtime/dist/bin.mjs" --check-install --base-dir "$stage/preflight" ||
  fail 'The staged Workbench runtime failed its startup check. The installed version was kept.'
if [ "$runtime" != "$target" ]; then
  printf '%s\n' "$expected" > "$runtime/.install-complete"
  mv "$runtime" "$target"
fi

previous=legacy
if [ -f "$home/runtime/current" ]; then
  previous=$(cat "$home/runtime/current")
  case "$previous" in ''|*[!a-zA-Z0-9-]*) fail 'Invalid installed version.' ;; esac
fi
if [ "$version" != "$previous" ] && {
  [ -f "$home/userdata/statev2.sqlite" ] ||
  [ -f "$home/userdata/state.sqlite" ] ||
  [ -f "$home/userdata/workbench/files/files.sqlite" ] ||
  [ -f "$home/userdata/settings.json" ]
}; then
  label="codes.t3.workbench.$(printf '%s' "$home" | shasum -a 256 | cut -c1-20)"
  /bin/launchctl remove "$label" >/dev/null 2>&1 || true
  mkdir -p "$home/runtime/backups"
  backup_dir=$(mktemp -d "$home/runtime/backups/$previous.XXXXXX")
  "$target/node/bin/node" "$target/dist/bin.mjs" --base-dir "$home" --backup-to "$backup_dir/home" ||
    fail 'Could not back up existing data. Stop the previous Workbench and retry. The installed version was kept.'
  backup_dir=
fi

cat > "$stage/Open Workbench.command" <<'LAUNCHER'
#!/bin/sh
# Managed by the Agent Workbench installer.
set -eu
home=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
label="codes.t3.workbench.$(printf '%s' "$home" | shasum -a 256 | cut -c1-20)"
case "${1:-}" in
  --open-app)
    port=${2:-3773}
    case "$port" in ''|*[!0-9]*) exit 2 ;; esac
    url="http://127.0.0.1:$port/"
    if /bin/launchctl list "$label" >/dev/null 2>&1; then
      if /usr/bin/curl -fsS --max-time 2 "$url" >/dev/null; then
        exec /usr/bin/open "$url"
      fi
      /bin/launchctl remove "$label" >/dev/null 2>&1 || true
    fi
    if /usr/sbin/lsof -nP "-iTCP:$port" -sTCP:LISTEN -t >/dev/null 2>&1; then
      printf 'Port %s is in use. Close the previous Workbench or the app using that port and try again.\n' "$port" >&2
      exit 1
    fi
    /bin/launchctl submit -l "$label" -o /dev/null -e /dev/null -- /bin/sh "$home/Open Workbench.command" --port "$port"
    for attempt in 1 2 3 4 5 6 7 8 9 10; do
      if /usr/bin/curl -fsS --max-time 1 "$url" >/dev/null; then exit 0; fi
      sleep 1
    done
    /bin/launchctl remove "$label" >/dev/null 2>&1 || true
    printf '%s\n' 'Workbench did not start. Open Open Workbench.command for diagnostics.' >&2
    exit 1
    ;;
  --stop-background)
    /bin/launchctl remove "$label" >/dev/null 2>&1 || true
    exit 0
    ;;
esac
version=$(cat "$home/runtime/current")
base="$home/runtime/versions/$version"
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH:$base/node/bin"
cd "$home"
exec "$base/node/bin/node" "$base/dist/bin.mjs" --base-dir "$home" "$@"
LAUNCHER
chmod 0755 "$stage/Open Workbench.command"
mv -f "$stage/Open Workbench.command" "$launcher"
printf '%s\n' "$version" > "$stage/current"
mv -f "$stage/current" "$home/runtime/current"
if [ -d "$app" ]; then mv "$app" "$stage/previous.app"; fi
if ! mv "$stage/Agent Workbench.app" "$app"; then
  if [ -d "$stage/previous.app" ]; then mv "$stage/previous.app" "$app"; fi
  fail 'Could not install Agent Workbench.app.'
fi
printf 'Installed. To open again, double-click %s/Agent Workbench.app\n' "$home"
cleanup
trap - EXIT HUP INT TERM
[ "${WORKBENCH_INSTALL_ONLY:-0}" = 1 ] || exec /usr/bin/open "$app"
