#!/usr/bin/env bash
# The outer gate's socket and signal scope can cause a false EXDEV in a second Landlock
# domain. Keep Bubblewrap in the gate. Exercise Landlock in a disposable guest.
set -euo pipefail
file=$1
check() {
  local backend=$1 report
  report=$(mktemp)
  node node_modules/vitest/vitest.mjs run "$file" --testNamePattern="^$backend " --reporter=json --outputFile="$report" ||
    { cat "$report" >&2; exit 1; }
  # The developer suite conditionally skips unavailable backends. Both are mandatory here.
  node --input-type=module - "$report" "$backend" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const [, , report, backend] = process.argv
const { testResults } = JSON.parse(readFileSync(report))
const required = new Set(['host', 'pi'])
for (const test of testResults.flatMap(file => file.assertionResults)) {
  assert.match(test.fullName, /^(bwrap|landlock) /)
  if (!test.fullName.startsWith(backend + ' ')) continue
  console.log(test.status, test.fullName)
  assert.equal(test.status, 'passed')
  required.delete(test.title.split(' ')[0])
}
assert.deepEqual([...required], [])
JS
  rm -f -- "$report"
}

if [ "$#" -eq 2 ]; then
  test -f /etc/hostlab-base-ready
  test "$(id -u)" -gt 0
  cd "$HOME"
  test "$(git rev-parse HEAD)" = "$2"
  git diff --quiet HEAD --
  export TMPDIR=/dev/shm
  check landlock
  exit
fi

test -n "$BEELINK_GATE_LEDGER_SOCKET"
host_home=$(getent passwd "$(id -u)" | cut -d: -f6)
guest() (
  stage=$(mktemp -d "$PWD/.git-grants.XXXXXX")
  trap 'HOME="$host_home" hostlab guests-done || echo "Gate will return the guest place on exit" >&2; rm -rf -- "$stage"' EXIT
  # Only the requested revision, the gate's Node executable and the frozen install cross into the guest. OpenCode stays
  # out: the one test file that runs there does not use it, and vitest.config.ts refuses to start without it otherwise.
  git clone --quiet --depth=1 --no-local . "$stage/source"
  git -C "$stage/source" remote remove origin
  mkdir -p "$stage/source/.local/bin"
  cp -L "$(command -v node)" "$stage/source/.local/bin/node"
  tar -I 'gzip -1' -cf "$stage/checkout.tgz" -C "$stage/source" . -C "$PWD" node_modules
  HOME="$host_home" hostlab run --mem 2G --cpus 2 --scratch 1G --work "$stage" -- bash -ec '
    test -f /etc/hostlab-base-ready
    useradd -m publisher
    runuser -u publisher -- tar xzf - -C /home/publisher < checkout.tgz
    exec runuser -u publisher -- env -i HOME=/home/publisher PATH=/home/publisher/.local/bin:/usr/bin:/bin CLI_BRIDGE_SKIP_REAL_OPENCODE=1 \
      bash /home/publisher/tools/check-git-grants.sh "$@"
  ' guest "$file" "$(git rev-parse HEAD)"
)
guest
check bwrap
