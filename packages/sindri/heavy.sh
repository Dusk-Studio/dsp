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
    while IFS= read -r pid; do kill "$pid" 2>/dev/null || :; done < <(jobs -pr)
    wait 2>/dev/null || :
}
trap 'cleanup; trap - INT; kill -s INT "$$"' INT
trap 'cleanup; trap - TERM; kill -s TERM "$$"' TERM
trap 'cleanup; trap - HUP; kill -s HUP "$$"' HUP
printf -v command '%q ' "$@"
acquire() {
    local directory=$1 count=$2 pool=$3
    local i j fd other info slot='' read_fd write_fd
    local -a descriptors=()
    mkdir -p -- "$directory"
    for ((i=0; i<count; i++)); do
        exec {fd}<>"$directory/slot-$i"
        descriptors+=("$fd")
        if flock -xn "$fd"; then slot=$i; break; fi
    done
    if [[ -z "$slot" ]]; then
        printf 'dsp-heavy: waiting for %s\n' "$pool" >&2
        coproc SLOT_NOTIFY {
            for other in "${held_descriptors[@]}" "${descriptors[@]}"; do
                exec {other}>&-
            done
            exec cat
        }
        read_fd=${SLOT_NOTIFY[0]}
        write_fd=${SLOT_NOTIFY[1]}
        exec 9>&"$write_fd"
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
                flock -x "${descriptors[$i]}" &
                lock_pid=$!
                trap 'kill "$lock_pid" 2>/dev/null || :; wait "$lock_pid" 2>/dev/null || :; exit' TERM INT HUP
                if wait "$lock_pid"; then
                    printf '%s\n' "$i" >&9
                else
                    printf 'error\n' >&9
                fi
            ) &
        done
        if ! IFS= read -r slot <&"$read_fd" || [[ "$slot" == error ]]; then
            printf 'dsp-heavy: flock failed while waiting for %s\n' "$pool" >&2
            cleanup
            exit 2
        fi
        exec 9>&-
        exec {write_fd}>&-
        exec {read_fd}<&-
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
