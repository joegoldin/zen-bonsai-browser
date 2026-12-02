#!/usr/bin/env bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, you can obtain one at https://mozilla.org/MPL/2.0/.
set -euo pipefail

if [[ $# != 1 ]]; then
    echo 'Usage: build-nss-signmar-macos.sh OUTPUT' >&2
    exit 2
fi

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
output="$1"
if [[ -e "$output" || -L "$output" ]]; then
    echo 'Refusing to overwrite an existing signer' >&2
    exit 2
fi

lib="$root/engine/modules/libmar"
city="$root/engine/other-licenses/nsis/Contrib/CityHash/cityhash"
stage=$(mktemp -d "${TMPDIR:-/tmp}/bonsai-signmar.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
read -r -a nss_cflags <<< "$(pkg-config --cflags nss)"
read -r -a nss_libs <<< "$(pkg-config --libs nss)"

# The shipped macOS updater uses system crypto. Build just the CLI with NSS
# to sign and verify offline without changing the browser or its trust root.
xcrun clang++ -O2 -I"$city" -c "$city/city.cpp" -o "$stage/city.o"
for file in "$lib/tool/mar.c" "$lib/src/"{mar_create,mar_extract,mar_read}.c \
    "$lib/sign/"{mar_sign,nss_secutil}.c "$lib/verify/"{cryptox,mar_verify}.c; do
    xcrun clang -std=gnu11 -O2 -DMAR_NSS=1 -DMAR_CHANNEL_ID='"release"' \
        -DMOZ_APP_VERSION='"0"' -I"$lib/src" -I"$lib/sign" -I"$lib/verify" -I"$city" \
        "${nss_cflags[@]}" -c "$file" -o "$stage/${file##*/}.o"
done
xcrun clang++ -o "$output" "$stage/"*.o "${nss_libs[@]}"
