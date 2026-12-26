#!/usr/bin/env bash
# Run from the VM as the deployment user. Only --full adds the 3,100 RPS runs.
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:---quick}" in
  --quick|--full) ;;
  *) echo 'Usage: bash scripts/test-vm.sh [--quick|--full]'; exit 2;;
esac
umask 077
mkdir -p "$HOME/blinkut-results"
exec 9>"$HOME/blinkut-results/runner.lock"
flock -n 9 || { echo "Another VM test is running."; exit 1; }
out=$(mktemp -d "$HOME/blinkut-results/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
echo "Private results: $out"
exec > >(tee "$out/console.log") 2>&1
sudo -v
dc(){ sudo docker compose "$@"; }
run(){
  local name=$1
  shift
  echo "=== $name ==="
  if "$@" > "$out/$name.log" 2>&1; then
    cat "$out/$name.log"
    echo "PASS $name" | tee -a "$out/summary.txt"
  else
    tail -n 55 "$out/$name.log"
    echo "FAIL $name" | tee -a "$out/summary.txt"
    return 1
  fi
}
git rev-parse --short HEAD
date -u
df -h /
free -h
dc ps
run health curl -fsS --max-time 10 http://127.0.0.1:8000/health
run integration dc exec -T checkout npm test
run mcp node test/ops.js
run smoke node test/public-smoke.mjs "${BLINKUT_URL:-http://127.0.0.1:8000}"
run inventory dc exec -T db psql -U blinkut -At -v ON_ERROR_STOP=1 -c "
  WITH festival AS (
    SELECT 'festival-'||s AS store_id,'hot-'||p AS product_id
    FROM generate_series(1,500) s CROSS JOIN generate_series(1,20) p
  )
  SELECT count(*) AS matched, sum(on_hand), sum(reserved),sum(on_hand-reserved)
  FROM festival JOIN flash.stock USING(store_id,product_id)
  WHERE reserved BETWEEN 0 AND on_hand"
grep -q '^10000|' "$out/inventory.log" || { echo "Missing festival rows";exit 1; }
echo "Inventory columns: store-product pairs | on hand | reserved | available"
run recovery sudo node test/vm-recovery.mjs
run reserve dc run --rm -T k6 run --quiet /scripts/k6.js
run checkout dc run --rm -T -e MODE=checkout -e STOCK=12 -e VUS=8 -e ATTEMPTS=24 k6 run --quiet /scripts/k6.js
fail=0
if [[ ${1:-} == --full ]]; then
  for profile in hot mixed writes journey; do
    echo "Running $profile against the internal gateway. Keep the VM free of other tests."
    space=$(df -Pk / | awk 'NR==2{print $4}')
    if ((space<4194304)); then echo "Less than 4 GiB free. Stopping before load."; exit 1; fi
    sudo -v
    timeout 155 sudo -n docker stats --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}' > "$out/$profile-resources.log" 2>&1 &
    sampler=$!
    if ! run "$profile" sudo node load/run.mjs "$profile"; then fail=1; fi
    kill "$sampler" 2>/dev/null || true
    wait "$sampler" 2>/dev/null || true
    sleep 10
  done
fi
run post-health curl -fsS --max-time 10 http://127.0.0.1:8000/health
dc ps
echo "=== Summary ==="
cat "$out/summary.txt"
echo "Private results: $out"
exit "$fail"
