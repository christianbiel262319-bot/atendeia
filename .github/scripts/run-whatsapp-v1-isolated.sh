#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(git rev-parse --show-toplevel)"
node .github/scripts/whatsapp-v1-approval.mjs
[[ "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ && "${GITHUB_RUN_ATTEMPT:-}" =~ ^[0-9]+$ ]]
[[ -n "${RUNNER_TEMP:-}" && -d "$RUNNER_TEMP" ]]
evidence="$(mktemp -d "$RUNNER_TEMP/wa-evidence.XXXXXXXX")"
target="$RUNNER_TEMP/atendeia-wa-evidence"
# Never overwrite someone else's directory.
test ! -e "$target"
mv "$evidence" "$target"
evidence="$target"
nonce="$(openssl rand -hex 16)"
tag="atendeia-wa-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}-${nonce:0:12}"
network="$tag-net"; pg="$tag-pg"; redis="$tag-redis"
pg_created=0; redis_created=0; network_created=0; test_created=0
test_container="$tag-test"
cleanup() {
  local rc=$?
  trap - EXIT
  set +e
  local cleanup_ok=1
  [[ "$test_created" = 0 ]] || docker rm -fv "$test_container" >/dev/null 2>&1 || cleanup_ok=0
  [[ "$redis_created" = 0 ]] || docker rm -fv "$redis" >/dev/null 2>&1 || cleanup_ok=0
  [[ "$pg_created" = 0 ]] || docker rm -fv "$pg" >/dev/null 2>&1 || cleanup_ok=0
  [[ "$network_created" = 0 ]] || docker network rm "$network" >/dev/null 2>&1 || cleanup_ok=0
  printf 'cleanup_ok=%s\n' "$cleanup_ok" > "$evidence/cleanup.txt"
  if [[ "$cleanup_ok" != 1 && "$rc" = 0 ]]; then rc=1; fi
  if [[ "$rc" = 0 ]]; then echo "WHATSAPP_ISOLATED_OK" | tee "$evidence/verdict.txt"; fi
  printf 'exit_code=%s\n' "$rc" > "$evidence/exit.txt"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# The only network-enabled steps use official images and the committed lockfile.
# No app server/worker is started there. No environment secrets are passed.
node_image=node:24-bookworm
pg_image=postgres:16-bookworm
redis_image=redis:7.2-bookworm
for image in "$node_image" "$pg_image" "$redis_image"; do
  docker pull "$image"
  docker image inspect --format '{{.Id}} {{json .RepoDigests}}' "$image" >> "$evidence/images.txt"
done
node_id="$(docker image inspect --format '{{.Id}}' "$node_image")"
pg_id="$(docker image inspect --format '{{.Id}}' "$pg_image")"
redis_id="$(docker image inspect --format '{{.Id}}' "$redis_image")"
git rev-parse HEAD > "$evidence/commit.txt"
# No .env or credentials files are read or passed to the containers.
# Prisma generate creates client code, not database schema.
docker run --rm --mount "type=bind,src=$PWD/platform,dst=/app" -w /app \
  -e NODE_ENV=test -e EXTERNAL_INTEGRATIONS_ENABLED=false \
  -e DATABASE_URL=postgresql://fixture:fixture@127.0.0.1:1/no_database \
  "$node_id" bash -euc 'npm ci --no-audit --no-fund --include=dev && npm run db:generate'

docker network create --internal "$network" >/dev/null
network_created=1
test "$(docker network inspect --format '{{.Internal}}' "$network")" = true
docker run -d --name "$pg" --network "$network" --network-alias wa-postgres \
  --tmpfs /var/lib/postgresql/data:rw,nosuid \
  -e POSTGRES_USER=wa_fixture -e POSTGRES_PASSWORD=wa_fixture_only \
  -e POSTGRES_DB=atendeia_wa_isolated "$pg_id" >/dev/null
pg_created=1
docker run -d --name "$redis" --network "$network" --network-alias wa-redis \
  --tmpfs /data:rw,nosuid "$redis_id" redis-server --save "" --appendonly no >/dev/null
redis_created=1
for service in "$pg" "$redis"; do
  test "$(docker inspect --format '{{len .NetworkSettings.Networks}}' "$service")" = 1
  test -z "$(docker port "$service")"
done
for i in {1..60}; do
  if docker exec "$pg" pg_isready -h 127.0.0.1 -U wa_fixture -d atendeia_wa_isolated >/dev/null 2>&1 &&
    [[ "$(docker exec "$redis" redis-cli ping 2>/dev/null)" = PONG ]]; then break; fi
  sleep 1
done
docker exec "$pg" pg_isready -h 127.0.0.1 -U wa_fixture -d atendeia_wa_isolated >/dev/null
test "$(docker exec "$redis" redis-cli ping)" = PONG
sql() { docker exec -i "$pg" psql -X -v ON_ERROR_STOP=1 -U wa_fixture -d atendeia_wa_isolated "$@"; }
# This is a fresh private container, not Neon. Exactly eight committed SQL
# files initialize an empty disposable schema ONLY after the approval marker.
# There is no prisma migrate command or connection to any existing database.
test "$(sql -Atc "SELECT count(*) FROM pg_tables WHERE schemaname='public'")" = 0
test "$(docker exec "$redis" redis-cli DBSIZE)" = 0
mapfile -t migration_files < <(find platform/apps/api/prisma/migrations -mindepth 2 -maxdepth 2 -type f -name migration.sql | LC_ALL=C sort)
test "${#migration_files[@]}" = 8
for f in "${migration_files[@]}"; do
  sha256sum "$f" >> "$evidence/bootstrap-sql-sha256.txt"
  sql < "$f" >/dev/null
done
# Independent fresh-container markers validated before the test suite writes.
sql -c "CREATE SCHEMA wa_harness; CREATE TABLE wa_harness.identity (nonce text PRIMARY KEY); INSERT INTO wa_harness.identity VALUES ('$nonce');" >/dev/null
test "$(docker exec "$redis" redis-cli SET wa:harness:identity "$nonce" NX)" = OK

# The app code runs only with these explicit fake credentials in the internal
# network. No host networking, published port, Docker socket or provider key.
# A separate fixture fetch intercepts every HTTP attempt; Redis/Postgres are real.
docker create --name "$test_container" --network "$network" \
  --cap-drop ALL --security-opt no-new-privileges \
  --mount "type=bind,src=$PWD/platform,dst=/app" \
  -w /app/apps/api \
  -e NODE_ENV=test -e ATENDEIA_DEPLOYMENT_STAGE=test \
  -e ATENDEIA_WA_ISOLATED_RUN=true -e "ATENDEIA_WA_RUN_NONCE=$nonce" \
  -e DATABASE_URL=postgresql://wa_fixture:wa_fixture_only@wa-postgres:5432/atendeia_wa_isolated \
  -e REDIS_URL=redis://wa-redis:6379/0 -e EXTERNAL_INTEGRATIONS_ENABLED=true \
  -e META_APP_SECRET=fixture-only-meta-app-secret -e WHATSAPP_WEBHOOK_VERIFY_TOKEN=fixture-only-webhook-verify \
  -e APP_ORIGIN=http://127.0.0.1:5173 -e COOKIE_SECURE=false -e LOG_LEVEL=silent \
  -e JWT_ACCESS_SECRET=fixture-only-not-a-real-jwt-secret-for-whatsapp \
  -e SECRETS_ENCRYPTION_KEY=BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc= \
  "$node_id" /app/node_modules/.bin/vitest run --config vitest.whatsapp-isolated.config.ts \
  --reporter=default --reporter=json --outputFile=/tmp/atendeia-wa-results.json >/dev/null
test_created=1
docker start -a "$test_container"
test "$(docker inspect --format '{{.State.ExitCode}}' "$test_container")" = 0
# Copy only the synthetic result from the stopped container into the private
# runner-owned directory. The test container never mounts that directory.
test ! -e "$evidence/results.json"
test ! -L "$evidence/results.json"
docker cp "$test_container:/tmp/atendeia-wa-results.json" "$evidence/results.json"
test -f "$evidence/results.json"
test ! -L "$evidence/results.json"
test -s "$evidence/results.json"
# An empty / skipped run must not be accepted.
docker run --rm --network none --mount "type=bind,src=$evidence,dst=/evidence,readonly" "$node_id" \
  node -e 'const r=require("/evidence/results.json"); if (r.success!==true || r.numTotalTests!==9 || r.numPassedTests!==9 || r.numFailedTests!==0 || r.numPendingTests!==0 || r.numTodoTests!==0) process.exit(1); console.log("9/9 testes de integração aprovados")'
