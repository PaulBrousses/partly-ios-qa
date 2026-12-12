#!/usr/bin/env bash
# Local demo-partly emulators, Metro and Maestro. Tokens stay in RUNNER_TEMP.
set -euo pipefail

ROOT="${APP_ROOT:-$PWD}"
cd "$ROOT"
: "${PARTLY_APP:?PARTLY_APP must point at Partly.app}"
: "${HARNESS_DIR:?HARNESS_DIR must point at the public harness}"
: "${QA_PUBLISH:?QA_PUBLISH must be the artefact directory}"

WORK="${IOS_P0_WORK:-${RUNNER_TEMP:-/tmp}/ios-p0-work}"
mkdir -p "$WORK/maestro" "$WORK/video" "$QA_PUBLISH"
TOKEN_FILE="${RUNNER_TEMP:-/tmp}/ios-p0-tokens.json"
EMU_HOME="${RUNNER_TEMP:-/tmp}/ios-p0-emulators"
mkdir -p "$EMU_HOME/functions"

export FIREBASE_PROJECT_ID=demo-partly
export FIRESTORE_EMULATOR_HOST=127.0.0.1:8080
export FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099
export EXPO_PUBLIC_USE_FIREBASE_EMULATORS="${EXPO_PUBLIC_USE_FIREBASE_EMULATORS:-1}"
export EXPO_PUBLIC_FIREBASE_EMULATOR_HOST="${EXPO_PUBLIC_FIREBASE_EMULATOR_HOST:-127.0.0.1}"
export EXPO_PUBLIC_SCREENSHOT_AUTOMATION="${EXPO_PUBLIC_SCREENSHOT_AUTOMATION:-true}"
export CI=1
export EXPO_NO_TELEMETRY=1
export E2E_SEED_LANG=en
export DEMO_ZONE=eu_euro
export MAESTRO_CLI_NO_ANALYTICS=1
export MAESTRO_DRIVER_STARTUP_TIMEOUT="${MAESTRO_DRIVER_STARTUP_TIMEOUT:-180000}"
export IOS_P0_TOKEN_FILE="$TOKEN_FILE"

stop_video() {
  if [[ -n "${VIDEO_PID:-}" ]]; then
    # simctl recordVideo finalises the mp4 on SIGINT. SIGTERM leaves an empty file.
    kill -INT "$VIDEO_PID" 2>/dev/null || true
    wait "$VIDEO_PID" 2>/dev/null || true
    VIDEO_PID=""
  fi
}
restore_emulator_data_plane() {
  if [[ "${PF_RULES_ACTIVE:-0}" != 1 ]]; then
    return 0
  fi
  PF_RULES_ACTIVE=0
  if [[ "${PF_WAS_ENABLED:-0}" == 1 && -f /etc/pf.conf ]]; then
    sudo pfctl -f /etc/pf.conf || true
  else
    sudo pfctl -d || true
  fi
  echo "Restored emulator network"
}
raise_host_links() {
  if [[ ! -s "${WORK:-}/host-ifaces-down" ]]; then
    return 0
  fi
  local iface
  while IFS= read -r iface; do
    [[ -n "$iface" ]] || continue
    sudo ifconfig "$iface" up || true
    echo "Host link up: $iface"
  done < "$WORK/host-ifaces-down"
  : > "$WORK/host-ifaces-down"
}
cleanup() {
  local code=$?
  trap - EXIT
  if [[ -n "${HOST_LINK_PID:-}" ]]; then
    kill "$HOST_LINK_PID" 2>/dev/null || true
    wait "$HOST_LINK_PID" 2>/dev/null || true
    HOST_LINK_PID=""
  fi
  raise_host_links
  restore_emulator_data_plane
  stop_video
  publish_qa || true
  if [[ -n "${METRO_PID:-}" ]]; then kill "$METRO_PID" 2>/dev/null || true; fi
  if [[ -n "${EMU_PID:-}" ]]; then kill "$EMU_PID" 2>/dev/null || true; fi
  rm -f "$TOKEN_FILE"
  exit "$code"
}
trap cleanup EXIT

wait_port() {
  local port="$1"
  local attempt
  for attempt in $(seq 1 90); do
    if nc -z 127.0.0.1 "$port"; then return 0; fi
    sleep 2
  done
  echo "Port $port did not open" >&2
  return 1
}

# NetInfo on the iOS simulator follows the Mac's interfaces. Only isConnected
# false is offline while emulators are on, so the host links (not lo0) go down
# for the save. Loopback, Metro and the emulators stay up.
drop_host_links() {
  : > "$WORK/host-ifaces-down"
  local iface flags
  for iface in $(ifconfig -l); do
    case "$iface" in
      lo*) continue ;;
    esac
    flags="$(ifconfig "$iface" 2>/dev/null | awk 'NR==1 { print; exit }')"
    if [[ "$flags" == *"<UP,"* ]]; then
      echo "$iface" >> "$WORK/host-ifaces-down"
      sudo ifconfig "$iface" down && echo "Host link down: $iface" || echo "Could not down $iface"
    fi
  done
  echo "Host offline window: $(paste -sd, "$WORK/host-ifaces-down" 2>/dev/null || true)"
}
# NetInfo on the simulator stays "connected" while emulators are enabled, so the
# save is attempted online. Dropping these ports makes that write fail and hands
# it to the offline queue. Auth (9099) and Metro (8081) stay open.
block_emulator_data_plane() {
  local rules="$WORK/pf-f190.conf"
  cat > "$rules" <<'EOF'
block return quick proto tcp from any to 127.0.0.1 port 8080
block return quick proto tcp from any to 127.0.0.1 port 5001
block return quick proto tcp from any to 127.0.0.1 port 9199
pass in quick all
pass out quick all
EOF
  if sudo pfctl -s info 2>/dev/null | grep -q 'Status: Enabled'; then
    PF_WAS_ENABLED=1
  else
    PF_WAS_ENABLED=0
  fi
  sudo pfctl -f "$rules"
  sudo pfctl -e || true
  PF_RULES_ACTIVE=1
  if nc -z -G 2 127.0.0.1 8080; then
    echo "Firestore still accepts connections after the packet filter" >&2
    return 1
  fi
  echo "Blocked Firestore, Functions and Storage"
}

cat > "$EMU_HOME/firebase.json" <<'EOF'
{
  "emulators": {
    "auth": { "host": "127.0.0.1", "port": 9099 },
    "firestore": { "host": "127.0.0.1", "port": 8080 },
    "functions": { "host": "127.0.0.1", "port": 5001 },
    "storage": { "host": "127.0.0.1", "port": 9199 },
    "ui": { "enabled": false }
  },
  "firestore": { "rules": "firestore.rules" },
  "storage": { "rules": "storage.rules" },
  "functions": [{ "source": "functions", "codebase": "default" }]
}
EOF
printf '%s\n' "rules_version = '2';" "service cloud.firestore {" "  match /databases/{database}/documents {" "    match /{document=**} { allow read, write: if true; }" "  }" "}" > "$EMU_HOME/firestore.rules"
printf '%s\n' "rules_version = '2';" "service firebase.storage {" "  match /b/{bucket}/o {" "    match /{allPaths=**} { allow read, write: if true; }" "  }" "}" > "$EMU_HOME/storage.rules"
printf '%s\n' '{ "name": "ios-p0-functions", "private": true, "main": "index.js", "engines": { "node": "20" } }' > "$EMU_HOME/functions/package.json"
cat > "$EMU_HOME/functions/index.js" <<'EOF'
const functions = require('firebase-functions');
exports.ping = functions.https.onRequest((req, res) => { res.status(200).send('ok'); });
// Réponse perdue : ne pas renvoyer { success: true } ; le journal reste scellé.
exports.deleteUserData = functions.https.onCall(() => { throw new functions.https.HttpsError('unavailable', 'lost response'); });
exports.checkAccountDeletionReceipt = functions.https.onCall(() => ({ purgeLocal: false }));
EOF
(cd "$EMU_HOME/functions" && npm install --no-audit --no-fund firebase-functions@6.3.2) > "$WORK/functions-install.log" 2>&1

echo "Starting local emulators"
(
  cd "$EMU_HOME"
  npx --yes firebase-tools@13.29.1 emulators:start --only auth,firestore,functions,storage --project demo-partly
) > "$WORK/emulators.log" 2>&1 &
EMU_PID=$!
wait_port 9099
wait_port 8080
wait_port 5001
wait_port 9199

echo "Seeding local fixtures"
node scripts/staging/seed-emulator.cjs > "$WORK/seed-emulator.log" 2>&1
NODE_PATH="$ROOT/node_modules" node "$HARNESS_DIR/scripts/seed-ios-p0-spaces.cjs" > "$WORK/seed-spaces.log" 2>&1
TOKEN="$(node -e 'const t=require(process.argv[1]); if(!t.alice||!t.bob) process.exit(1); process.stdout.write(t.alice)' "$TOKEN_FILE")"
TOKEN_BOB="$(node -e 'const t=require(process.argv[1]); process.stdout.write(t.bob)' "$TOKEN_FILE")"

echo "Starting Metro"
npx expo start --dev-client --port 8081 > "$WORK/metro.log" 2>&1 &
METRO_PID=$!
wait_port 8081
echo "Waiting until Metro can serve the iOS bundle"
metro_ready=0
for attempt in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:8081/status" 2>/dev/null | grep -q 'packager-status:running'; then
    metro_ready=1
    break
  fi
  sleep 2
done
if [[ "$metro_ready" != 1 ]]; then
  echo "Metro status did not become running" >&2
  exit 1
fi
echo "Compiling the iOS bundle before the first launch"
bundle_ok=0
for attempt in $(seq 1 8); do
  if curl -fsS --max-time 180 -o /dev/null \
    "http://127.0.0.1:8081/index.bundle?platform=ios&dev=true&hot=false&lazy=true&transform.engine=hermes&transform.bytecode=1&transform.routerRoot=app&unstable_transformProfile=hermes-stable"; then
    bundle_ok=1
    break
  fi
  echo "Bundle request failed (attempt $attempt)" >&2
  sleep 5
done
if [[ "$bundle_ok" != 1 ]]; then
  echo "Metro did not serve the iOS bundle" >&2
  exit 1
fi

mkdir -p "$ROOT/maestro/ios-p0"
cp "$HARNESS_DIR/maestro/ios-p0/"*.yaml "$ROOT/maestro/ios-p0/"

if ! command -v maestro >/dev/null 2>&1; then
  export MAESTRO_VERSION="${MAESTRO_VERSION:-2.13.0}"
  curl -fsSL "https://get.maestro.mobile.dev" | bash
  export PATH="$PATH:$HOME/.maestro/bin"
fi
maestro --version | awk 'NR==1 || /[0-9]+\.[0-9]+/' | tail -1

export E2E_PLATFORM=ios
export E2E_DEVICE_SUFFIX=iphone
export MAESTRO_DEVICE_ID="$(
  node scripts/e2e/ensureIosSimulatorBooted.cjs --emit-shell-export \
    | awk -F"'" '/^export MAESTRO_DEVICE_ID=/{print $2}'
)"
: "${MAESTRO_DEVICE_ID:?no simulator udid}"
xcrun simctl bootstatus "$MAESTRO_DEVICE_ID" -b
# A simulator booted moments ago fails XCTest with "Timed out waiting for AX loaded".
# The workflow boots it before xcodebuild; this only waits if that boot did not stick.
boot_raw="$(xcrun simctl spawn "$MAESTRO_DEVICE_ID" sysctl -n kern.boottime 2>/dev/null || true)"
boot_sec="$(printf '%s' "$boot_raw" | sed -n 's/.*sec = \([0-9][0-9]*\).*/\1/p')"
if [[ -n "$boot_sec" ]]; then
  boot_age="$(( $(date +%s) - boot_sec ))"
  if (( boot_age < 180 )); then
    echo "Simulator booted ${boot_age}s ago; waiting $((180 - boot_age))s for accessibility"
    sleep "$((180 - boot_age))"
  else
    echo "Simulator booted ${boot_age}s ago"
  fi
fi
xcrun simctl install "$MAESTRO_DEVICE_ID" "$PARTLY_APP"
xcrun simctl io "$MAESTRO_DEVICE_ID" recordVideo --codec h264 "$WORK/video/ios-p0.mp4" > "$WORK/video/record.log" 2>&1 &
VIDEO_PID=$!

run_maestro() {
  local name="$1"
  shift
  mkdir -p "$WORK/maestro/output"
  set +e
  maestro test "$@" \
    --device "$MAESTRO_DEVICE_ID" \
    -e "TOKEN=$TOKEN" \
    -e "TOKEN_BOB=$TOKEN_BOB" \
    --format junit \
    --output "$WORK/maestro/${name}-junit.xml" \
    --debug-output "$WORK/maestro/debug-${name}" \
    --test-output-dir "$WORK/maestro/output-${name}" \
    > "$WORK/maestro/${name}.log" 2>&1
  local code=$?
  echo "Maestro phase $name exit $code"
  printf '\n===== %s exit %s =====\n' "$name" "$code" >> "$WORK/maestro/maestro.log"
  cat "$WORK/maestro/${name}.log" >> "$WORK/maestro/maestro.log"
  if [[ -d "$WORK/maestro/output-${name}" ]]; then
    cp -R "$WORK/maestro/output-${name}/." "$WORK/maestro/output/"
  fi
  cp "$WORK/maestro/${name}-junit.xml" "$WORK/maestro/junit.xml" 2>/dev/null || true
  return "$code"
}

run_f190_once() {
  set +e
  local label="$1"
  local code=0
  run_maestro "${label}-seal" "$ROOT/maestro/ios-p0/f190-deletion.yaml" || code=$?
  if [[ "$code" != 0 ]]; then return "$code"; fi
  echo "Waiting for the deletion callable to show its alert"
  sleep 600
  run_maestro "${label}-dismiss" "$ROOT/maestro/ios-p0/f190-dismiss.yaml" || code=$?
  if [[ "$code" != 0 ]]; then return "$code"; fi
  # Drop the Mac's links just as Maestro reaches the save, then bring them back.
  # lo0 stays up, so the emulators and the XCTest driver keep working.
  (
    sleep 12
    drop_host_links
    sleep 60
    raise_host_links
  ) >> "$WORK/host-link.log" 2>&1 &
  HOST_LINK_PID=$!
  run_maestro "${label}-offline" "$ROOT/maestro/ios-p0/f190-offline-save.yaml" || code=$?
  kill "$HOST_LINK_PID" 2>/dev/null || true
  wait "$HOST_LINK_PID" 2>/dev/null || true
  HOST_LINK_PID=""
  raise_host_links
  if [[ "$code" != 0 ]]; then return "$code"; fi
  wait_port 8080 || return 1
  run_maestro "${label}-online" "$ROOT/maestro/ios-p0/f190-back-online.yaml" || code=$?
  return "$code"
}

publish_qa() {
  if [[ "${QA_PUBLISHED:-0}" == 1 ]]; then
    return 0
  fi
  QA_PUBLISHED=1
  mkdir -p "$QA_PUBLISH/screenshots" "$QA_PUBLISH/video" "$QA_PUBLISH/logs"
  cp "$WORK/maestro/junit.xml" "$QA_PUBLISH/junit.xml" 2>/dev/null || true
  cp "$WORK/maestro/maestro.log" "$QA_PUBLISH/logs/maestro.log" 2>/dev/null || true
  cp "$WORK/host-link.log" "$QA_PUBLISH/logs/host-link.log" 2>/dev/null || true
  cp "$WORK/maestro/final-screen.png" "$QA_PUBLISH/screenshots/final-screen.png" 2>/dev/null || true
  if [[ -d "$WORK/maestro/output" ]]; then
    find "$WORK/maestro/output" -type f \( -name '*.png' -o -name 'crash-report.txt' -o -name 'maestro.log' \) -print0 \
      | while IFS= read -r -d '' file; do
          rel="${file#"$WORK/maestro/output/"}"
          dest="$QA_PUBLISH/screenshots/$rel"
          mkdir -p "$(dirname "$dest")"
          cp "$file" "$dest"
        done
  fi
  if [[ -f "$WORK/video/ios-p0.mp4" ]]; then cp "$WORK/video/ios-p0.mp4" "$QA_PUBLISH/video/ios-p0.mp4"; fi
  copy_text_logs() {
    local root="$1"
    [[ -d "$root" ]] || return 0
    find "$root" -type f \( -name '*.log' -o -name '*.txt' \) -print0 \
      | while IFS= read -r -d '' file; do
          rel="${file#"$root"/}"
          rel="${rel//\//__}"
          cp "$file" "$QA_PUBLISH/logs/$rel"
        done
  }
  copy_text_logs "$WORK/maestro/debug" || true
  copy_text_logs "$HOME/.maestro/tests" || true
  find "$QA_PUBLISH" -type f \( -name '*.log' -o -name '*.xml' -o -name '*.txt' \) -print0 \
    | while IFS= read -r -d '' file; do
        perl -i -pe 's/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*){1,2}/[redacted]/g; s/ghp_[A-Za-z0-9]+/[redacted]/g; s/github_pat_[A-Za-z0-9_]+/[redacted]/g; s/ghs_[A-Za-z0-9]+/[redacted]/g' "$file"
      done
  if grep -R -l -E 'eyJ[A-Za-z0-9_-]{8,}|ghp_|github_pat_|ghs_' "$QA_PUBLISH"; then
    echo "Refusing to publish artefacts that still contain a credential" >&2
    grep -R -l -E 'eyJ[A-Za-z0-9_-]{8,}|ghp_|github_pat_|ghs_' "$QA_PUBLISH" | while IFS= read -r file; do
      rm -f "$file"
    done
    return 1
  fi
}

if [[ "${IOS_P0_FLOWS:-}" == "f190" ]]; then
  set +e
  run_f190_once f190
  STATUS=$?
  if [[ "$STATUS" != 0 ]]; then
    echo "Retrying F190 once"
    restore_emulator_data_plane
    run_f190_once f190-retry
    STATUS=$?
  fi
else
set +e
maestro test "$ROOT/maestro/ios-p0" \
  --device "$MAESTRO_DEVICE_ID" \
  -e "TOKEN=$TOKEN" \
  -e "TOKEN_BOB=$TOKEN_BOB" \
  --format junit \
  --output "$WORK/maestro/junit.xml" \
  --debug-output "$WORK/maestro/debug" \
  --test-output-dir "$WORK/maestro/output" \
  > "$WORK/maestro/maestro.log" 2>&1
STATUS=$?
set -e
if [[ "$STATUS" != 0 && -f "$WORK/maestro/junit.xml" ]]; then
  retry_list="$(python3 - "$WORK/maestro/junit.xml" "$ROOT" <<'PY'
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
junit, root = sys.argv[1], Path(sys.argv[2])
for case in ET.parse(junit).getroot().iter("testcase"):
    if case.find("failure") is None:
        continue
    path = root / (case.get("file") or "")
    if path.is_file():
        print(path)
PY
)"
  if [[ -n "$retry_list" ]]; then
    retry_files=()
    while IFS= read -r line; do
      [[ -n "$line" ]] && retry_files+=("$line")
    done <<< "$retry_list"
    echo "Retrying ${#retry_files[@]} failed flow(s) once"
    set +e
    maestro test "${retry_files[@]}" \
      --device "$MAESTRO_DEVICE_ID" \
      -e "TOKEN=$TOKEN" \
      -e "TOKEN_BOB=$TOKEN_BOB" \
      --format junit \
      --output "$WORK/maestro/junit-retry.xml" \
      --debug-output "$WORK/maestro/debug-retry" \
      --test-output-dir "$WORK/maestro/output-retry" \
      > "$WORK/maestro/maestro-retry.log" 2>&1
    STATUS=$?
    set -e
    cat "$WORK/maestro/maestro-retry.log" >> "$WORK/maestro/maestro.log" || true
    if [[ -f "$WORK/maestro/junit-retry.xml" ]]; then
      cp "$WORK/maestro/junit-retry.xml" "$WORK/maestro/junit.xml"
    fi
    if [[ -d "$WORK/maestro/output-retry" ]]; then
      mkdir -p "$WORK/maestro/output"
      cp -R "$WORK/maestro/output-retry/." "$WORK/maestro/output/"
    fi
  fi
fi
fi
xcrun simctl io "$MAESTRO_DEVICE_ID" screenshot "$WORK/maestro/final-screen.png" || true
stop_video
echo "Maestro exit $STATUS"
publish_qa || true
exit "$STATUS"
