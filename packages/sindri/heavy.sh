#!/bin/bash
set -eu
count=$1
repo_count=$2
cache=$3
repo_key=$4
runtime=$5
entrypoint=$6
shift 6
declare -a held_descriptors=()
cleanup() {
    local pid
    for pid in $(jobs -pr); do kill "$pid" 2>/dev/null || :; done
    wait 2>/dev/null || :
}
trap 'cleanup; trap - INT; kill -s INT "$$"' INT
trap 'cleanup; trap - TERM; kill -s TERM "$$"' TERM
trap 'cleanup; trap - HUP; kill -s HUP "$$"' HUP
printf -v command '%q ' "$@"
acquire() {
    local directory=$1 count=$2 pool=$3
    local i j fd other info winner slot=''
    local -a descriptors=()
    local -A candidates=()
    mkdir -p -- "$directory"
    for ((i=0; i<count; i++)); do
        exec {fd}<>"$directory/slot-$i"
        descriptors+=("$fd")
        if flock -xn "$fd"; then slot=$i; break; fi
    done
    if [[ -z "$slot" ]]; then
        printf 'dsp-heavy: waiting for %s\n' "$pool" >&2
        for ((i=0; i<count; i++)); do
            info=''
            IFS= read -r info < "$directory/slot-$i" || :
            [[ -z "$info" ]] || printf '  slot-%s: %s\n' "$i" "$info" >&2
            (
                # Waiters must not retain an already acquired repo lock if the wrapper dies.
                for other in "${held_descriptors[@]}"; do exec {other}>&-; done
                for ((j=0; j<count; j++)); do
                    if [[ "$i" != "$j" ]]; then
                        other=${descriptors[$j]}
                        exec {other}>&-
                    fi
                done
                exec flock -x "${descriptors[$i]}"
            ) &
            candidates[$!]=$i
        done
        winner=''
        if ! wait -n -p winner; then
            printf 'dsp-heavy: flock failed while waiting for %s\n' "$pool" >&2
            cleanup
            exit 2
        fi
        slot=${candidates[$winner]}
        cleanup
    fi
    for ((i=0; i<${#descriptors[@]}; i++)); do
        if [[ "$i" != "$slot" ]]; then
            fd=${descriptors[$i]}
            exec {fd}>&-
        fi
    done
    held_descriptors+=("${descriptors[$slot]}")
    printf 'PID %s %s\n' "$$" "$command" > "$directory/slot-$slot"
}
acquire "$cache/repos/$repo_key" "$repo_count" 'repo cap'
acquire "$cache" "$count" 'global pool'
export DSP_HEAVY_ACTIVE=1
export DSP_HEAVY_SUPERVISE=1
trap - INT TERM HUP
exec "$runtime" "$entrypoint" "$@"
