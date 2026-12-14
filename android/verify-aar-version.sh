#!/usr/bin/env bash
set -euo pipefail

aar="${1:?usage: verify-aar-version.sh <aar> <expected-version>}"
expected="${2:?usage: verify-aar-version.sh <aar> <expected-version>}"
test -s "$aar"

temp_dir="$(mktemp -d "${TMPDIR:-/tmp}/gamealgo-aar-version.XXXXXX")"
trap 'rm -rf "$temp_dir"' EXIT

classes_jar="$temp_dir/classes.jar"
unzip -p "$aar" classes.jar > "$classes_jar"

check_constant() {
    local class_name="$1"
    local field_name="$2"
    local line actual

    line="$(javap -cp "$classes_jar" -constants "$class_name" | awk -v field="$field_name" '$0 ~ (" " field " = \"") { print; exit }')"
    if [[ -z "$line" ]]; then
        echo "Missing compile-time String constant $class_name.$field_name in $aar" >&2
        exit 1
    fi
    actual="$(printf '%s\n' "$line" | sed -E 's/^.* = "([^"]*)";$/\1/')"
    if [[ "$actual" != "$expected" ]]; then
        echo "Version mismatch in $aar: $class_name.$field_name is \"$actual\", expected \"$expected\"" >&2
        exit 1
    fi
}

check_constant "com.gamealgo.sdk.GameAlgoClient" "DEFAULT_SDK_VERSION"
check_constant "com.gamealgo.sdk.BuildConfig" "VERSION_NAME"

echo "AAR version constants match $expected"
