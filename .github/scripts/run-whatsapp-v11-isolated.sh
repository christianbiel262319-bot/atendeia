#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(git rev-parse --show-toplevel)"
guard=.github/scripts/whatsapp-v11-guard.mjs
node "$guard" authorize
[[ -d "$RUNNER_TEMP" && ! -L "$RUNNER_TEMP" && "$RUNNER_TEMP" == /* ]]
evidence="$RUNNER_TEMP/atendeia-wa11-evidence"
mkdir -- "$evidence"
nonce="$(openssl rand -hex 16)"
tag="atendeia-wa11-${GITHUB_RUN_ID}-${nonce:0:12}"
network="$tag-net"; pg="$tag-pg"; redis="$tag-redis"
made_network=0; ready=0; tmp=""; stage=integrity
owned=()
cleanup() {
  local rc=$? ok=1 i
  trap - EXIT
  set +e
  for ((i=${#owned[@]}-1; i>=0; i--)); do
    docker rm -fv "${owned[i]}" >/dev/null 2>&1 || ok=0
  done
  if [[ "$made_network" == 1 ]]; then docker network rm "$network" >/dev/null 2>&1 || ok=0; fi
  if [[ -n "$tmp" && "$tmp" == "$RUNNER_TEMP"/wa11.* && ! -L "$tmp" ]]; then
    rm -rf -- "$tmp" || ok=0
  fi
  if [[ "$ok" != 1 || "$ready" != 1 ]]; then rc=1; fi
  printf 'cleanup_ok=%s\n' "$ok" > "$evidence/cleanup.txt" || rc=1
  printf 'stage=%s\n' "$stage" > "$evidence/stage.txt" || rc=1
  printf 'exit_code=%s\n' "$rc" > "$evidence/exit.txt" || rc=1
  if [[ "$rc" == 0 ]]; then
    printf '%s\n' WHATSAPP_V11_BSUID_ISOLATED_OK | tee "$evidence/verdict.txt" || rc=1
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
tmp="$(mktemp -d "$RUNNER_TEMP/wa11.XXXXXXXX")"
candidate="$(git rev-parse HEAD^)"
git rev-parse HEAD "$candidate" 'HEAD~2' 'HEAD^{tree}' "$candidate^{tree}" > "$evidence/revisions.txt"
cp .github/scripts/whatsapp-v11-integrity.json "$evidence/integrity.json"
node -e 'const m = require("./.github/scripts/whatsapp-v11-integrity.json"); for (const p of Object.keys(m.bootstrap).sort()) console.log(m.bootstrap[p]+"  "+p); console.log(m.extra[m.ddl]+"  "+m.ddl)' > "$evidence/sql-sha256.txt"
mapfile -t migrations < <(find platform/apps/api/prisma/migrations -name migration.sql -type f | LC_ALL=C sort)
[[ "${#migrations[@]}" == 8 ]]
draft=.github/fixtures/whatsapp-v11/contatos-bsuid.sql.txt
sha256sum "${migrations[@]}" "$draft" | cmp - "$evidence/sql-sha256.txt"
sha256sum --check --strict "$evidence/sql-sha256.txt" >/dev/null

stage=dependencies
# Download phase on the hosted runner. No real integration or test credentials.
for image in node:24-bookworm postgres:16-bookworm redis:7.2-bookworm; do
  docker pull "$image" >/dev/null
  docker image inspect --format '{{.Id}} {{json .RepoDigests}}' "$image" >> "$evidence/images.txt"
done
node_id="$(docker image inspect --format '{{.Id}}' node:24-bookworm)"
pg_id="$(docker image inspect --format '{{.Id}}' postgres:16-bookworm)"
redis_id="$(docker image inspect --format '{{.Id}}' redis:7.2-bookworm)"
# Expose only the manifests and Prisma inputs during dependency preparation.
git archive HEAD platform/{package.json,package-lock.json,apps/web/package.json,apps/api/package.json,apps/api/prisma.config.ts,apps/api/prisma/schema.prisma} | tar -xf - -C "$tmp"
app="$tmp/platform"
uid="$(id -u):$(id -g)"
docker run --rm --user "$uid" --cap-drop ALL --security-opt no-new-privileges \
  --mount "type=bind,src=$app,dst=/app" -w /app \
  -e HOME=/tmp -e NODE_ENV=test -e EXTERNAL_INTEGRATIONS_ENABLED=false \
  -e DATABASE_URL=postgresql://fixture:fixture@127.0.0.1:1/unavailable \
  -e CHECKPOINT_DISABLE=1 -e PRISMA_GENERATE_SKIP_AUTOINSTALL=true \
  "$node_id" bash -euc 'npm ci --ignore-scripts --no-audit --no-fund --include=dev --include=optional --registry=https://registry.npmjs.org/
    cd apps/api
    ../../node_modules/.bin/prisma generate'
# No host workspace, secrets or live configuration are mounted in the test processes.
git archive HEAD platform/apps/api/{src,tests,tsconfig.json,vitest.whatsapp-isolated.config.ts,vitest.whatsapp-bsuid.config.ts} | tar -xf - -C "$tmp"
test -z "$(find "$app" -name '.env*' -not -path '*/node_modules/*' -print -quit)"
while IFS= read -r -d '' file; do
  cmp -s -- "$file" "$tmp/$file"
done < <(git ls-files -z -- platform/{package.json,package-lock.json,apps/web/package.json,apps/api/package.json,apps/api/prisma.config.ts,apps/api/prisma/schema.prisma,apps/api/src,apps/api/tests,apps/api/tsconfig.json,apps/api/vitest.whatsapp-isolated.config.ts,apps/api/vitest.whatsapp-bsuid.config.ts})
node "$guard" authorize
stage=services
docker network create --internal "$network" >/dev/null
made_network=1
test "$(docker network inspect --format '{{.Internal}}' "$network")" = true
assert_isolated() {
  test "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$1")" = "$network"
  test "$(docker inspect --format '{{len .NetworkSettings.Networks}}' "$1")" = 1
  test "$(docker inspect --format '{{if .HostConfig.PortBindings}}bound{{else}}none{{end}}' "$1")" = none
}
docker create --name "$pg" --network "$network" --network-alias wa-postgres \
  --tmpfs /var/lib/postgresql/data:rw,nosuid \
  -e POSTGRES_USER=wa_fixture -e POSTGRES_PASSWORD=wa_fixture_only \
  -e POSTGRES_DB=atendeia_wa_isolated "$pg_id" >/dev/null
owned+=("$pg")
docker create --name "$redis" --network "$network" --network-alias wa-redis \
  --tmpfs /data:rw,nosuid "$redis_id" redis-server --save "" --appendonly no >/dev/null
owned+=("$redis")
docker start "$pg" "$redis" >/dev/null
for service in "$pg" "$redis"; do assert_isolated "$service"; test -z "$(docker port "$service")"; done
for i in {1..60}; do
  if docker exec "$pg" pg_isready -h 127.0.0.1 -U wa_fixture -d atendeia_wa_isolated >/dev/null 2>&1 &&
     [[ "$(docker exec "$redis" redis-cli ping 2>/dev/null)" == PONG ]]; then break; fi
  sleep 1
done
docker exec "$pg" pg_isready -h 127.0.0.1 -U wa_fixture -d atendeia_wa_isolated >/dev/null
test "$(docker exec "$redis" redis-cli ping)" = PONG
stage=bootstrap
# Deliberately no input URL. Every database command targets this run's disposable container.
fixture_sql() { docker exec -i "$pg" psql -X -v ON_ERROR_STOP=1 -U wa_fixture -d atendeia_wa_isolated "$@"; }
test "$(fixture_sql -Atc "SELECT current_database(),current_user,count(*) FROM pg_tables WHERE schemaname='public'")" = 'atendeia_wa_isolated|wa_fixture|0'
test "$(docker exec "$redis" redis-cli DBSIZE)" = 0
sha256sum --check --strict "$evidence/sql-sha256.txt" >/dev/null
for file in "${migrations[@]}"; do fixture_sql < "$file" >/dev/null; done
test "$(fixture_sql -Atc 'SELECT count(*) FROM "Contact"')" = 0
fixture_sql < "$draft" >/dev/null
test "$(fixture_sql -Atc "SELECT count(*) FROM pg_constraint WHERE conrelid='\"Contact\"'::regclass AND convalidated AND conname IN ('Contact_whatsapp_identity_required','Contact_whatsapp_bsuid_pair','Contact_whatsapp_bsuid_format','Contact_whatsapp_bsuid_waba_format','Contact_whatsapp_phone_when_linked')")" = 5
fixture_sql -c "CREATE SCHEMA wa_harness; CREATE TABLE wa_harness.identity (nonce text PRIMARY KEY); INSERT INTO wa_harness.identity VALUES ('$nonce');" >/dev/null
test "$(docker exec "$redis" redis-cli SET wa:harness:identity "$nonce" NX)" = OK
printf '%s\n' 'historical_sql=8' 'disposable_bsuid_ddl=1' 'validated_checks=5' > "$evidence/bootstrap.txt"

run_suite() {
  local suite=$1 config=$2 name="$tag-$1" json="$tmp/$1.json"
  [[ "$suite:$config" == "v1:vitest.whatsapp-isolated.config.ts" ||
     "$suite:$config" == "bsuid:vitest.whatsapp-bsuid.config.ts" ]]
  stage="$suite"
  docker create --name "$name" --network "$network" --user "$uid" \
    --cap-drop ALL --security-opt no-new-privileges \
    --mount "type=bind,src=$app,dst=/app,readonly" -w /app/apps/api \
    -e HOME=/tmp -e NODE_ENV=test -e ATENDEIA_DEPLOYMENT_STAGE=test -e "ATENDEIA_WA_SUITE=$suite" \
    -e ATENDEIA_WA_ISOLATED_RUN=true -e "ATENDEIA_WA_RUN_NONCE=$nonce" \
    -e DATABASE_URL=postgresql://wa_fixture:wa_fixture_only@wa-postgres:5432/atendeia_wa_isolated \
    -e REDIS_URL=redis://wa-redis:6379/0 -e EXTERNAL_INTEGRATIONS_ENABLED=true \
    -e META_APP_SECRET=fixture-only-meta-app-secret -e WHATSAPP_WEBHOOK_VERIFY_TOKEN=fixture-only-webhook-verify \
    -e APP_ORIGIN=http://127.0.0.1:5173 -e COOKIE_SECURE=false -e LOG_LEVEL=silent \
    -e JWT_ACCESS_SECRET=fixture-only-not-a-real-jwt-secret-for-whatsapp \
    -e SECRETS_ENCRYPTION_KEY=BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc= \
    "$node_id" /app/node_modules/.bin/vitest run --config "$config" --configLoader runner --no-cache \
    --reporter=json --outputFile=/tmp/atendeia-wa-results.json >/dev/null
  owned+=("$name")
  assert_isolated "$name"
  docker start "$name" >/dev/null
  test "$(docker wait "$name")" = 0
  test "$(docker inspect --format '{{.State.ExitCode}}' "$name")" = 0
  # Always copy from the stopped container. Never publish its raw JSON or mount evidence there.
  test ! -e "$json"
  test ! -L "$json"
  docker cp "$name:/tmp/atendeia-wa-results.json" "$json"
  node "$guard" result "$suite" "$json" > "$tmp/$suite.filtered"
  mv "$tmp/$suite.filtered" "$evidence/$suite.json"
  printf 'suite=%s approved\n' "$suite"
}
run_suite v1 vitest.whatsapp-isolated.config.ts
# Continue with the same empty-at-start services. No second bootstrap, destructive reset or shared tenant.
fixture_sql -c "CREATE TABLE wa_harness.bsuid_gate (nonce text PRIMARY KEY); INSERT INTO wa_harness.bsuid_gate VALUES ('$nonce');" >/dev/null
test "$(docker exec "$redis" redis-cli SET wa:harness:bsuid "$nonce" NX)" = OK
run_suite bsuid vitest.whatsapp-bsuid.config.ts
test -s "$evidence/v1.json"
test -s "$evidence/bsuid.json"
stage=completed
ready=1
