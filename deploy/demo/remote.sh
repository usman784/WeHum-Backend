#!/usr/bin/env bash
set -euo pipefail
cd /opt/wehum
test -s .env

old_container=$(docker compose ps -q api)
test -n "$old_container"
old_image=$(docker inspect --format '{{.Image}}' "$old_container")
new_tag="wehum-backend:pre-reminder-timezone-$(date -u +%Y%m%d%H%M%S)"
docker tag "$old_image" "$new_tag"

docker compose build --quiet api
restart_app() {
  docker compose up -d --no-build --no-deps --force-recreate api worker scheduler
}
ready() {
  for attempt in $(seq 1 30); do
    if curl -fsS --max-time 3 http://127.0.0.1:3100/readyz >/dev/null &&
      [ "$(docker compose ps --status running --services api worker scheduler | wc -l)" -eq 3 ]; then
      docker compose ps --format 'table {{.Service}}	{{.Status}}'
      return 0
    fi
    sleep 2
  done
  return 1
}

if restart_app && ready; then
  exit 0
fi

echo "Release health check failed. Restoring the previous WeHum image." >&2
docker tag "$new_tag" wehum-backend:latest
restart_app
ready
exit 1
