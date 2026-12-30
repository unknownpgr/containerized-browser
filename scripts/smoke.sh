#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
image="$1"
tag="$2"
mode="${3:-namespace}"
case "$mode" in
  namespace) security=(--security-opt seccomp=src/lib/chrome-seccomp.json) ;;
  landlock) security=() ;;
  *) echo "Unknown isolation mode: $mode" >&2; exit 1 ;;
esac
name="cb-smoke-$$"
export AUTH_PASSWORD="smoke-$(openssl rand -hex 16)"
export MANAGEMENT_KEY="$(openssl rand -hex 32)"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
docker run -d --name "$name" -p 127.0.0.1::8080 --read-only --tmpfs /tmp:size=1g \
  --tmpfs /state:uid=1000,gid=1000,mode=700,size=1g --cap-drop ALL \
  --security-opt no-new-privileges "${security[@]}" -e BROWSER_ISOLATION="$mode" \
  --memory=5g --cpus=4 --pids-limit=1024 -e AUTH_PASSWORD -e MANAGEMENT_KEY "$image" >/dev/null
port="$(docker port "$name" 8080/tcp | head -1 | sed 's/.*://')"
for _ in $(seq 30); do
  curl -fs -o /dev/null "http://127.0.0.1:$port/guide" && break
  sleep 0.5
done
docker logs "$name" 2>&1 | grep -qx "VERSION=$tag" || { docker logs "$name"; exit 1; }
timeout 120 docker exec -i "$name" node - < test/smoke.js

# Run the page-side input tests once per image with a synthetic HTTPS site.
if [[ "$mode" = namespace ]]; then
  timeout 45 docker run --rm --init --network none --cap-drop ALL --read-only \
    --tmpfs /tmp:size=512m -e HOME=/tmp -i "$image" node - < test/input.js
fi
