#!/usr/bin/env bash
# Diagnose one internal k6 profile on the Debian VM without touching the stack.
set -euo pipefail
cd "$(dirname "$0")/.."
profile=${1:-journey}
case "$profile" in
  hot|mixed|writes|journey|catalog) ;;
  *) echo "Usage: bash scripts/profile-vm.sh [hot|mixed|writes|journey|catalog]"; exit 2 ;;
esac
umask 077
export LC_ALL=C TZ=UTC
mkdir -p "$HOME/blinkut-results"
exec 9>"$HOME/blinkut-results/runner.lock"
flock -n 9 || { echo "Another VM test is running."; exit 1; }
space=$(df -Pk / | awk 'NR==2{print $4}')
if ((space<4194304)); then echo "Less than 4 GiB free. Stopping before load."; exit 1; fi
sudo -v
db=$(sudo -n docker compose ps -q db)
[[ -n "$db" ]] || { echo "Database is not running."; exit 1; }
out=$(mktemp -d "$HOME/blinkut-results/$(date -u +%Y%m%dT%H%M%SZ)-$profile-XXXXXX")
echo "Private results: $out"
pids=()
stop_sampling(){
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null || true; done
  pids=()
}
trap stop_sampling EXIT
trap 'exit 130' INT TERM
if command -v vmstat >/dev/null; then
  vmstat -nt 1 > "$out/host.log" &
  pids+=("$!")
fi
# Stream stats from the Docker daemon, including the transient k6 container.
sudo -n docker stats --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}' > "$out/docker.log" 2>"$out/docker.err" &
pids+=("$!")
# Exclude the observer and idle sessions. Never record SQL text or credentials.
(
  while true; do
    timeout 5 sudo -n docker exec "$db" psql -X -U blinkut -Atc "
      SELECT extract(epoch from now())::bigint, coalesce(wait_event_type,'active'),
             coalesce(wait_event,'running'), count(*)
      FROM pg_stat_activity
      WHERE backend_type='client backend' AND state='active' AND pid<>pg_backend_pid()
      GROUP BY 2,3;" || exit 1
    sleep 2
  done
) > "$out/database.log" 2>"$out/database.err" &
pids+=("$!")
rc=0
sudo -n node load/run.mjs "$profile" > "$out/benchmark.log" 2>&1 || rc=$?
stop_sampling
cat "$out/benchmark.log"
{
  echo "=== Profile $profile, benchmark exit $rc ==="
  if [[ -s "$out/host.log" ]]; then
    awk 'NR>3 && $1~/^[0-9]+$/ {n++; idle+=$15; io+=$16; if ($15<5) busy++}
      END {if(n) printf "Host over %d samples: mean idle %.1f%%, mean I/O wait %.1f%%, samples below 5%% idle %d\n", n,idle/n,io/n,busy}' "$out/host.log"
  else echo "Host samples unavailable"; fi
  echo "Container CPU percent (one core = 100%)"
  awk '$2 ~ /%$/ {gsub(/\033\[[0-9;]*[A-Za-z]/,"",$1); v=$2+0; n[$1]++; sum[$1]+=v; if(v>peak[$1]) peak[$1]=v}
    END {for(k in n) printf "%s mean %.1f peak %.1f samples %d\n",k,sum[k]/n[k],peak[k],n[k]}' "$out/docker.log" | sort
  if [[ ! -s "$out/docker.log" || -s "$out/docker.err" ]]; then echo "Check docker.err for sampling problems"; fi
  echo "PostgreSQL active session observations by wait type and event"
  awk -F'|' 'NF==4 {count[$2"/"$3]+=$4} END {for(k in count) print k,count[k]}' "$out/database.log" | sort
  if [[ -s "$out/database.err" ]]; then echo "Check database.err for sampling problems"
  elif [[ ! -s "$out/database.log" ]]; then echo "No active sessions captured"; fi
} | tee "$out/summary.txt"
exit "$rc"
