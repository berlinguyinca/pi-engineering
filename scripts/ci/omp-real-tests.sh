#!/usr/bin/env bash
# Run every OMP_BIN-gated test file against a real omp, plus the legacy-golden parity gate with PARITY_PATH=omp.
# Fails if any test fails OR SKIPS: a skip here means provisioning regressed (the tests skip when OMP_BIN is unset),
# which must never read as green. OMP_BIN/OMP_BIN_ARGS are honoured when already set (local runs); otherwise the
# pinned omp is provisioned by scripts/ci/provision-omp.sh.
set -euo pipefail
cd "$(dirname "$0")/../.."

if [ -z "${OMP_BIN:-}" ]; then
  prov=$(scripts/ci/provision-omp.sh) || { echo "provisioning failed: scripts/ci/provision-omp.sh exited $? (see its log above); refusing to run the real-omp tests" >&2; exit 1; }
  OMP_BIN=$(printf '%s\n' "$prov" | sed -n 's/^OMP_BIN=//p')
  OMP_BIN_ARGS=$(printf '%s\n' "$prov" | sed -n 's/^OMP_BIN_ARGS=//p')
  [ -n "$OMP_BIN" ] || { echo "provisioning failed: provision-omp.sh printed no OMP_BIN" >&2; exit 1; }
fi
[ -n "${OMP_BIN:-}" ] && [ -x "$OMP_BIN" ] || { echo "OMP_BIN is not an executable: '${OMP_BIN:-}'" >&2; exit 1; }
export OMP_BIN OMP_BIN_ARGS="${OMP_BIN_ARGS:-}"

# The provisioned omp must not reach the network at test time: the scripted model is on loopback.
export HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 ALL_PROXY=http://127.0.0.1:9
export http_proxy=$HTTP_PROXY https_proxy=$HTTPS_PROXY all_proxy=$ALL_PROXY NO_PROXY=127.0.0.1,localhost,::1 no_proxy=127.0.0.1,localhost,::1

# Linux: process cwd comes from /proc (no lsof needed); pgrep (procps) is required by two tests.
command -v pgrep >/dev/null || { echo "pgrep (procps) is required by the real-omp tests" >&2; exit 1; }

# Derived, not listed: a new gated file is picked up by the grep and cannot be forgotten. legacy-golden is
# gated through test/support and runs separately under PARITY_PATH=omp.
FILES=()
while IFS= read -r f; do FILES+=("$f"); done < <(grep -lE 'realOmpEnv\(|process\.env\.OMP_BIN' test/unit/*.test.ts test/integration/*.test.ts | sort)
# EXPECTED_GATED_FILES is the count recorded when the gate was written. A renamed or de-gated file drops the count
# and fails here; adding a gated file means raising this number in the same commit.
EXPECTED_GATED_FILES=10
[ "${#FILES[@]}" -ge "$EXPECTED_GATED_FILES" ] || { echo "expected at least $EXPECTED_GATED_FILES OMP_BIN-gated test files, found ${#FILES[@]}: ${FILES[*]}" >&2; exit 1; }

# Sharding. CI runs this script once per shard workflow with OMP_SHARD=a|b; unset runs everything (local runs).
# scripts/ci/omp-shards.txt assigns each gated file to exactly one shard; the discovered set and the table must be
# identical in EVERY shard (not only the one that runs), so a file that belongs to no shard fails all of them.
GOLDEN_SHARD=a
SHARDS_TABLE=scripts/ci/omp-shards.txt
SHARD_NAMES="a b"
TABLE_FILES=$(grep -vE '^[[:space:]]*(#|$)' "$SHARDS_TABLE" | awk '{print $2}' | sort)
DISCOVERED=$(printf '%s\n' "${FILES[@]}")
if [ "$TABLE_FILES" != "$DISCOVERED" ]; then
  echo "scripts/ci/omp-shards.txt and the gated files disagree (a file in no shard would silently never run; a duplicate would run twice)." >&2
  echo "only in the gated files:" >&2; comm -13 <(printf '%s\n' "$TABLE_FILES") <(printf '%s\n' "$DISCOVERED") >&2
  echo "only in the table (or listed twice):" >&2; comm -23 <(printf '%s\n' "$TABLE_FILES") <(printf '%s\n' "$DISCOVERED") >&2
  printf '%s\n' "$TABLE_FILES" | uniq -d | sed 's/^/listed twice: /' >&2
  exit 1
fi
while read -r sh _f; do
  case " $SHARD_NAMES " in *" $sh "*) ;; *) echo "unknown shard '$sh' in $SHARDS_TABLE" >&2; exit 1;; esac
done < <(grep -vE '^[[:space:]]*(#|$)' "$SHARDS_TABLE")
OMP_SHARD=${OMP_SHARD:-}
if [ -n "$OMP_SHARD" ]; then
  case " $SHARD_NAMES " in *" $OMP_SHARD "*) ;; *) echo "OMP_SHARD='$OMP_SHARD' is not one of: $SHARD_NAMES" >&2; exit 1;; esac
  FILES=()
  while IFS= read -r f; do FILES+=("$f"); done < <(grep -vE '^[[:space:]]*(#|$)' "$SHARDS_TABLE" | awk -v s="$OMP_SHARD" '$1==s {print $2}')
fi
RUN_GOLDEN=0
if [ -z "$OMP_SHARD" ] || [ "$OMP_SHARD" = "$GOLDEN_SHARD" ]; then RUN_GOLDEN=1; fi
# shellcheck disable=SC2086
echo "real omp: $OMP_BIN $OMP_BIN_ARGS -> $("$OMP_BIN" $OMP_BIN_ARGS --version 2>&1 | head -1)"
echo "shard: ${OMP_SHARD:-all}; gated files (${#FILES[@]}): ${FILES[*]}; legacy-golden: $RUN_GOLDEN"

CONC=$(( ${PE_TEST_CONCURRENCY:-4} / 2 ))
[ "$CONC" -ge 1 ] || CONC=1
run() { # label, then env assignments and files passed via the globals below
  local label=$1; shift
  local log; log=$(mktemp); trap 'rm -f "$log"' RETURN
  local rc=0
  # 20 minutes per file, not the 10 the other suites use: omp-ledger-parity runs 14 scenarios on a real omp and needs
  # more than 10 minutes on an agent that is five times slower than usual (pipeline 710).
  timeout -k 30 25m node --test --test-concurrency="$CONC" --test-force-exit --test-timeout=1200000 \
    --import ./test/support/isolatedState.ts "$@" >"$log" 2>&1 || rc=$?
  # Each failure with its YAML diagnostic (error, expected/actual, location): a bare "not ok" line cannot be diagnosed.
  grep -E -A30 '^ *not ok' "$log" | head -400 || true
  grep -E '^# (tests|pass|fail|cancelled|skipped|todo|duration_ms)' "$log" || true
  # Per-file wall time, for balancing scripts/ci/omp-shards.txt (top-level TAP entries only).
  awk '/^(not )?ok [0-9]+ - .*\.test\.ts/ {n=$0; getline; getline; if (n !~ /^ /) print "  file-time: " n " " $0}' "$log" | cut -c1-200 || true
  local tests skipped
  tests=$(sed -n 's/^# tests \([0-9]*\).*/\1/p' "$log" | tail -1)
  skipped=$(sed -n 's/^# skipped \([0-9]*\).*/\1/p' "$log" | tail -1)
  [ "$rc" -eq 0 ] || { echo "$label: node --test exited $rc" >&2; return 1; }
  [ "${tests:-0}" -gt 0 ] || { echo "$label: no tests ran" >&2; return 1; }
  [ "${skipped:-x}" = "0" ] || { echo "$label: skipped=${skipped:-unparsed}, expected 0 (provisioning regression?)" >&2; return 1; }
  echo "$label: $tests tests, 0 skipped, 0 failed"
}

# Not a test: a cold first start must not count against the start limit of whichever test comes first.
node scripts/ci/omp-warmup.ts || true

run "omp-gated[${OMP_SHARD:-all}]" "${FILES[@]}"
if [ "$RUN_GOLDEN" = 1 ]; then
  PARITY_PATH=omp run "legacy-golden PARITY_PATH=omp" test/integration/legacy-golden.test.ts
fi
