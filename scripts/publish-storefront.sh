#!/usr/bin/env bash
# Run from the existing Blinkut deployment. Never print .env or reset stock.
set -euo pipefail
cd "$(dirname "$0")/.."
domain=${1:?Supply the existing Caddy hostname without https://}
[[ "$domain" =~ ^[a-zA-Z0-9.-]+$ && "$domain" != -* ]] || { echo "Expected a hostname."; exit 1; }
test -f .env || { echo "Run inside the existing configured deployment."; exit 1; }
config=/etc/caddy/Caddyfile
tmp=$(mktemp -d)
trap 'rm -f "$tmp/old" "$tmp/Caddyfile"; rmdir "$tmp"' EXIT
sudo cat "$config" > "$tmp/old"
# Restrict this automatic change to a single, known Blinkut reverse proxy.
node scripts/caddy-routes.mjs "$tmp/old" "$domain" > "$tmp/Caddyfile"
sudo caddy validate --adapter caddyfile --config "$tmp/Caddyfile"
sudo docker compose build migrate
sudo docker compose up -d --no-deps inventory gateway ops
ready=false
for attempt in {1..60}; do
  if curl -fsS --max-time 3 http://127.0.0.1:8000/ | grep -q 'shop/shop.js' &&
     curl -fsS --max-time 3 -X POST -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:8000/api/storefront/session -o /dev/null; then
    ready=true; break
  fi
  sleep 2
done
$ready || { echo "Check gateway, inventory and EVAL_ENABLED. Caddy has not changed."; exit 1; }
sudo docker compose exec -T inventory node src/festival.js
ready=false
for attempt in {1..90}; do
  if curl -fsS --max-time 3 http://127.0.0.1:8000/api/stores/festival-1/products | node -e 'const x=JSON.parse(require("fs").readFileSync(0,"utf8")); process.exit(x.products.length>=20?0:1)'; then
    ready=true; break
  fi
  sleep 1
done
$ready || { echo "Catalog is not ready. Check relay and projector."; exit 1; }
sudo cmp -s "$config" "$tmp/old" || { echo "Caddy changed during deployment. Run again."; exit 1; }
backup="$config.before-blinkut-$(date +%s)"
if ! cmp -s "$tmp/old" "$tmp/Caddyfile"; then
  sudo cp -p "$config" "$backup"
  echo "Caddy backup saved at $backup"
  sudo install -o root -g caddy -m 0640 "$tmp/Caddyfile" "$config"
fi
verify(){
  curl -fsS --max-time 10 --resolve "$domain:443:127.0.0.1" "https://$domain/" | grep -q 'shop/shop.js' &&
  curl -fsSI --max-time 10 --resolve "$domain:443:127.0.0.1" "https://$domain/shop/shop.js" | grep -qi 'content-type:.*javascript' &&
  curl -fsS --max-time 10 --resolve "$domain:443:127.0.0.1" "https://$domain/health" | grep -q gateway
}
if ! sudo systemctl reload caddy || ! verify; then
  echo "HTTPS verification failed."
  if sudo test -f "$backup"; then
    sudo cp -p "$backup" "$config"
    sudo systemctl reload caddy
    echo "Previous Caddy configuration restored."
  fi
  exit 1
fi
echo "Verified storefront and API via HTTPS on this VM. Open https://$domain/"
