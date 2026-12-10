#!/usr/bin/env bash
set -euo pipefail

plugin_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
checkout="${DSH_CHECKOUT:-$HOME/ai/deepseek-harness}"
mirror="$checkout/packages/extensions/dsh-relay"

if [[ -e "$mirror" ]]; then
  echo "mirror path already exists: $mirror" >&2
  exit 1
fi
cleanup() { rm -rf "$mirror"; }
trap cleanup EXIT

mkdir -p "$mirror/src" "$mirror/tests"
cp "$plugin_dir/src/client.ts" "$mirror/src/client.ts"
cp "$plugin_dir/src/tools.ts" "$mirror/src/tools.ts"
cp "$plugin_dir/src/index.ts" "$mirror/src/index.ts"
cp "$plugin_dir/tests/plugin.spec.ts" "$mirror/tests/plugin.spec.ts"

cat > "$mirror/package.json" <<'EOF'
{
  "name": "@lathly/dsh-relay",
  "private": true,
  "type": "module"
}
EOF

cat > "$mirror/tsconfig.json" <<'EOF'
{
  "extends": "../../../tsconfig.base.json",
  "compilerOptions": {
    "rootDir": ".",
    "outDir": "build"
  },
  "include": ["src", "tests"],
  "references": [
    { "path": "../../../vendor/cordis" },
    { "path": "../../../vendor/schemastery" },
    { "path": "../../core/agent" },
    { "path": "../../core/session" },
    { "path": "../../core/system-prompt" },
    { "path": "../../core/tool-registry-native" },
    { "path": "../../core/tools" },
    { "path": "../../interaction/user-questions" },
    { "path": "../../session/session-projection" },
    { "path": "../../util/brand" },
    { "path": "../../util/values" }
  ]
}
EOF

cd "$checkout"
pnpm exec vitest run packages/extensions/dsh-relay/tests/plugin.spec.ts
pnpm exec tsc -b packages/extensions/dsh-relay/tsconfig.json
