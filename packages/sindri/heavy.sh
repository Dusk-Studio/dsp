#!/bin/bash
set -eu
count=$1
cache=$2
runtime=$3
entrypoint=$4
shift 4
mkdir -p -- "$cache"
declare -a descriptors=()
declare -A candidates=()
slot=''
cleanup() {
    local pid
    for pid in $(jobs -pr); do kill "$pid" 2>/dev/null || :; done
    wait 2>/dev/null || :
}
trap 'cleanup; trap - INT; kill -s INT "$$"' INT
trap 'cleanup; trap - TERM; kill -s TERM "$$"' TERM
trap 'cleanup; trap - HUP; kill -s HUP "$$"' HUP
for ((i=0; i<count; i++)); do
    exec {fd}<>"$cache/slot-$i"
    descriptors+=("$fd")
    if flock -xn "$fd"; then slot=$i; break; fi
done
if [[ -z "$slot" ]]; then
    printf 'dsp-heavy: waiting for a slot\n' >&2
    for ((i=0; i<count; i++)); do
        info=''
        IFS= read -r info < "$cache/slot-$i" || :
        [[ -z "$info" ]] || printf '  slot-%s: %s\n' "$i" "$info" >&2
        (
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
        printf 'dsp-heavy: flock failed while waiting\n' >&2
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
printf -v command '%q ' "$@"
printf 'PID %s %s\n' "$$" "$command" > "$cache/slot-$slot"
export DSP_HEAVY_ACTIVE=1
export DSP_HEAVY_SUPERVISE=1
trap - INT TERM HUP
exec "$runtime" "$entrypoint" "$@"
