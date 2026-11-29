#!/bin/sh
set -eu

shared=/opt/shared-codex
bundled=/opt/codex

if [ "${1:-}" = publish ]; then
    exec 9>"$shared/.publish.lock"
    flock -x 9

    release=$(cat "$bundled/.supplier-release")
    destination="$shared/releases/$release"
    target="../releases/$release/bin/codex"
    previous=$(readlink "$shared/bin/codex" || :)
    stage="$shared/.publish"

    # Recover staging left by an interrupted publisher while holding the lock.
    rm -rf -- "$stage"
    mkdir -m 700 "$stage"
    trap 'rm -rf -- "$stage"' EXIT
    if [ ! -d "$destination" ]; then
        cp -a --no-preserve=ownership "$bundled" "$stage/release"
        mv -T -- "$stage/release" "$destination"
    fi
    test -x "$destination/bin/codex"

    if [ "$previous" != "$target" ]; then
        # Keep the active release while pruning, then leave it available for
        # processes that still use its companions after the switch.
        for directory in "$shared/releases/"*; do
            [ -d "$directory" ] || continue
            name=${directory##*/}
            case "$previous" in
                "../releases/$name/bin/codex"|"../releases/$name/codex") continue ;;
            esac
            [ "$directory" = "$destination" ] || rm -rf -- "$directory"
        done
        ln -s -- "$target" "$stage/codex"
        mv -Tf -- "$stage/codex" "$shared/bin/codex"
    fi
    exit 0
fi

if [ -n "${OCX_API_TOKEN_FILE:-}" ] && [ -z "${OPENCODEX_API_AUTH_TOKEN:-}" ]; then
    if ! OPENCODEX_API_AUTH_TOKEN=$(cat -- "$OCX_API_TOKEN_FILE" 2>/dev/null); then
        echo "OCX_API_TOKEN_FILE is not readable" >&2
        exit 1
    fi
    if [ -z "$OPENCODEX_API_AUTH_TOKEN" ]; then
        echo "OCX_API_TOKEN_FILE is empty" >&2
        exit 1
    fi
    export OPENCODEX_API_AUTH_TOKEN
fi

if [ -x "$shared/bin/codex" ]; then
    exec "$shared/bin/codex" "$@"
fi
exec "$bundled/bin/codex" "$@"
