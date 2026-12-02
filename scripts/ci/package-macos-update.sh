#!/usr/bin/env bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at https://mozilla.org/MPL/2.0/.
set -euo pipefail

if [[ $# != 4 ]]; then
    echo 'Usage: package-macos-update.sh APP OBJDIR CHANNEL OUTPUT_DIR' >&2
    exit 2
fi

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
app=$(cd -- "$1" && pwd)
objdir=$(cd -- "$2" && pwd)
channel=$3
output=$4
if [[ "$channel" != release && "$channel" != twilight ]]; then
    echo 'Expected the release or twilight update channel' >&2
    exit 2
fi
if [[ -e "$output" || -L "$output" ]]; then
    echo 'Refusing to overwrite an existing update directory' >&2
    exit 2
fi

codesign --verify --strict --deep "$app"
xcrun stapler validate "$app"
if [[ $(lipo -archs "$app/Contents/MacOS/zen") != arm64 ]]; then
    echo 'The Mac update payload must be Apple Silicon only' >&2
    exit 1
fi
updater="$app/Contents/MacOS/updater.app/Contents/MacOS/org.mozilla.updater"
if [[ $("$updater" --channels-allowed) != "Channels Allowed: '$channel'" ]]; then
    echo 'The packaged Mac updater does not accept the requested channel' >&2
    exit 1
fi
# Firefox's full-MAR packager collects regular files, not symlinks.
if [[ -n $(find "$app" -type l -print -quit) ]]; then
    echo 'The Mac update payload contains a symlink that would not be packaged' >&2
    exit 1
fi

version=$(python3 - "$root" "$app" "$objdir" "$channel" <<'PY'
import configparser
import json
import re
import sys
from pathlib import Path

root, app, objdir = map(Path, sys.argv[1:4])
channel = sys.argv[4]
sys.path.insert(0, str(root / "scripts"))
from bonsai_mar import validate_update_endpoint

resources = app / "Contents/Resources"
application = configparser.ConfigParser(interpolation=None)
application.read(resources / "application.ini")
validate_update_endpoint(application)
platform = configparser.ConfigParser(interpolation=None)
platform.read(resources / "platform.ini")
version = application.get("App", "Version")
build_id = application.get("App", "BuildID")
source = json.loads((root / "surfer.json").read_text())["version"]["version"]
config = json.loads((objdir / "config.status.json").read_text())["substs"]
if not re.fullmatch(r"[0-9][0-9A-Za-z.]*-bonsai\.[0-9]+", version):
    raise SystemExit("Invalid Bonsai application version")
if not re.fullmatch(r"[0-9]{14}", build_id) or platform.get("Build", "BuildID") != build_id:
    raise SystemExit("Inconsistent Mac application and platform build IDs")
if platform.get("Build", "Milestone") != source:
    raise SystemExit("Mac Firefox milestone does not match the source pin")
if any(config.get(flag) not in (True, 1, "1") for flag in ("MOZ_UPDATER", "MOZ_VERIFY_MAR_SIGNATURE")):
    raise SystemExit("The Mac build must include the signed updater")
if config.get("MAR_CHANNEL_ID") != channel or config.get("MOZ_UPDATE_CHANNEL") != channel:
    raise SystemExit("The Mac build uses a different update channel")
print(version)
PY
)

mkdir -p -- "$(dirname -- "$output")"
stage=$(mktemp -d "$(dirname -- "$output")/.macos-update.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
stage=$(cd -- "$stage" && pwd)
mkdir -- "$stage/payload" "$stage/artifacts"
payload="$stage/payload/Zen Bonsai.app"
ditto "$app" "$payload"
cp -- "$payload/Contents/Resources/application.ini" "$stage/artifacts/macos.application.ini"
cp -- "$payload/Contents/Resources/platform.ini" "$stage/artifacts/macos.platform.ini"
MAR="$objdir/dist/host/bin/mar" MOZ_PRODUCT_VERSION="$version" MAR_CHANNEL_ID="$channel" \
    bash "$root/engine/tools/update-packaging/make_full_update.sh" -q \
    "$stage/artifacts/macos.unsigned.mar" "$payload" zen
mv -- "$stage/artifacts" "$output"
