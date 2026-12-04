#!/usr/bin/env bash
# Builds oracle-pt and oracle-en side by side, niced, logging to <outDir>/logs/. Re-running resumes:
# finished stages and parts are skipped. Exits nonzero if either build fails.
#   NODE=/path/to/node scripts/build-oracle-all.sh
set -u
cd "$(dirname "$0")/.."
NODE=${NODE:-node}
OUT=${OUT:-$HOME/.cache/boar-oracle}
mkdir -p "$OUT/logs"
run() { # lang jobs
  /usr/bin/time -v nice -n 10 "$NODE" scripts/oracle-build.mjs --lang "$1" --jobs "$2" >>"$OUT/logs/build-$1.log" 2>&1
  local status=$?
  echo "[$(date -u +%FT%TZ)] build-$1 exit $status" >>"$OUT/logs/build-$1.log"
  return $status
}
run pt 3 & pt=$!
run en 6 & en=$!
status=0
wait "$pt" || status=1
wait "$en" || status=1
exit $status
