#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -n "${JAVA_BIN:-}" ]]; then
  JAVA="$JAVA_BIN"
elif [[ -x /opt/homebrew/opt/openjdk@21/bin/java ]]; then
  JAVA="/opt/homebrew/opt/openjdk@21/bin/java"
elif java -version >/dev/null 2>&1; then
  JAVA="$(command -v java)"
else
  echo "error: Java 17+ not found. Set JAVA_BIN or install openjdk@21." >&2
  exit 1
fi

if [[ -n "${TLA_JAR:-}" ]]; then
  JAR="$TLA_JAR"
elif [[ -f "$HOME/.cache/mizar-formal/tla2tools-v1.7.4.jar" ]]; then
  JAR="$HOME/.cache/mizar-formal/tla2tools-v1.7.4.jar"
else
  echo "error: tla2tools.jar not found. Set TLA_JAR to a tla2tools-v1.7.4.jar path." >&2
  exit 1
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/tlc-lifeline.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

SPEC="$DIR/LifelineQueue.tla"
CFG="$DIR/LifelineQueue.cfg"
INV=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --inv)
      INV="$2"
      shift 2
      ;;
    --spec)
      SPEC="$2"
      shift 2
      ;;
    --cfg)
      CFG="$2"
      shift 2
      ;;
    *)
      echo "usage: $0 [--inv <InvariantName>] [--spec <file.tla>] [--cfg <file.cfg>]" >&2
      exit 2
      ;;
  esac
done

cp "$SPEC" "$WORK/LifelineQueue.tla"
if [[ -n "$INV" ]]; then
  cat > "$WORK/run.cfg" <<EOF
SPECIFICATION Spec
CONSTANTS
  Msgs = {m1, m2}
  NONE = NONE
INVARIANTS
  $INV
EOF
else
  cp "$CFG" "$WORK/run.cfg"
fi

(
  cd "$DIR/../../.."
  awk '{print $2}' "$DIR/coverage.sha256" | diff -u "$DIR/coverage.txt" - &&
    shasum -a 256 -c "$DIR/coverage.sha256"
) || { echo 'Covered code changed; review LifelineQueue before claiming a pass.' >&2; exit 2; }
cd "$WORK"
"$JAVA" "-Djava.io.tmpdir=$WORK" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC \
  -metadir "$WORK/meta" \
  -workers 1 \
  -config run.cfg \
  LifelineQueue.tla
