#!/bin/sh
# Build the local install kit on the same platform it will run on.
set -eu

repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$repo"
if [ "$(uname -s)/$(uname -m)" != 'Darwin/arm64' ]; then
  printf '%s\n' 'This installer kit currently builds on Apple Silicon Macs.' >&2
  exit 1
fi
out=${1:-"$repo/release/workbench-local"}
mkdir -p "$out"
out=$(CDPATH= cd -- "$out" && pwd)
vp_bin=$(
  IFS=:
  for directory in $PATH; do
    case "$directory" in (*/node_modules/.bin) continue ;; esac
    if [ -x "$directory/vp" ]; then
      printf '%s\n' "$directory/vp"
      exit 0
    fi
  done
  exit 1
) || { printf '%s\n' 'Workbench packaging requires the global Vite+ CLI.' >&2; exit 1; }
node_version=$(node -p 'require("./package.json").engines.node')
node=$("$vp_bin" env exec --node "$node_version" -- node -p 'process.execPath')
revision=$(git rev-parse HEAD)
source_dirty=false
if ! git diff --quiet HEAD --; then source_dirty=true; fi
version="$(git rev-parse --short=8 HEAD)-$(date -u +%Y%m%d%H%M%S)"
platform=darwin-arm64
archive="workbench-$version-$platform.tar.gz"
work=$(mktemp -d "${TMPDIR:-/tmp}/workbench-kit.XXXXXX")
trap 'rm -rf "$work"' EXIT
payload="$work/payload"
kit="$work/Agent Workbench Installer"
mkdir -p "$payload" "$kit"

"$vp_bin" run --filter t3 build:workbench
# Stage filesystem-loaded packages for the standalone entry.
"$node" --input-type=module - "$payload" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createStagePatchedDependencies, createStageWorkspaceConfig, resolveFffNativeDependencies } from './scripts/build-desktop-artifact.ts';
import { selectCliRuntimeExternalDependencies } from './scripts/lib/cli-external-packages.ts';
import { findEsmImportsOfExternalPackages } from './scripts/lib/cli-executable-imports.ts';
import { resolveCatalogDependencies } from './scripts/lib/resolve-catalog.ts';

const output = process.argv[2];
const readJson = (filename) => JSON.parse(fs.readFileSync(filename, 'utf8'));
const { parse, stringify } = createRequire(path.resolve('apps/server/package.json'))('yaml');
const root = readJson('package.json');
const server = readJson('apps/server/package.json');
const workspace = parse(fs.readFileSync('pnpm-workspace.yaml', 'utf8'));
const resolved = resolveCatalogDependencies(server.dependencies, workspace.catalog, 'apps/server');
const bundle = 'apps/server/dist-workbench';
const references = new Set();
for (const file of fs.readdirSync(bundle).filter((name) => name.endsWith('.mjs'))) {
  const source = fs.readFileSync(path.join(bundle, file), 'utf8');
  for (const specifier of findEsmImportsOfExternalPackages(source)) references.add(specifier);
  // Filesystem-loaded packages normally use createRequire or a named wrapper around it.
  for (const match of source.matchAll(/\(\s*["'](@?[\w./-]+)["']\s*\)/g)) references.add(match[1]);
}
const dependencies = Object.fromEntries(
  Object.entries(selectCliRuntimeExternalDependencies(resolved)).filter(([name]) =>
    references.has(name) || [...references].some((specifier) => specifier.startsWith(`${name}/`)),
  ),
);
if (dependencies['@ff-labs/fff-node']) {
  Object.assign(dependencies, resolveFffNativeDependencies('mac', 'arm64', dependencies['@ff-labs/fff-node']));
}
const patches = createStagePatchedDependencies(workspace.patchedDependencies ?? {}, dependencies);
const config = createStageWorkspaceConfig({
  platform: 'mac',
  arch: 'arm64',
  allowBuilds: workspace.allowBuilds,
  patchedDependencies: patches,
  overrides: resolveCatalogDependencies(workspace.overrides ?? {}, workspace.catalog, 'apps/server'),
});
fs.writeFileSync(path.join(output, 'package.json'), JSON.stringify({
  name: 'agent-workbench-runtime',
  version: server.version,
  private: true,
  packageManager: root.packageManager,
  dependencies,
}, null, 2));
fs.writeFileSync(path.join(output, 'pnpm-workspace.yaml'), stringify({ ...config, nodeLinker: 'hoisted' }));
for (const patch of Object.values(patches)) {
  const target = path.join(output, patch);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(patch, target);
}
JS
(cd "$payload" && "$vp_bin" install --prod)
mkdir -p "$payload/node/bin" "$payload/dist"
cp "$node" "$payload/node/bin/node"
node_license="$(dirname "$node")/../LICENSE"
if [ -f "$node_license" ]; then cp "$node_license" "$payload/node/LICENSE"; fi
rsync -a --exclude='*.map' "$repo/apps/server/dist-workbench/" "$payload/dist/"
cp "$repo/LICENSE" "$payload/LICENSE"
"$payload/node/bin/node" "$payload/dist/bin.mjs" --version >/dev/null
"$node" --input-type=module - "$payload" "$kit/dependencies.json" "$revision" "$platform" "$source_dirty" <<'JS'
import fs from 'node:fs';
import path from 'node:path';

const [payload, output, sourceRevision, platform, sourceDirty] = process.argv.slice(2);
const packages = [];
function inventory(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
    const location = path.join(directory, entry.name);
    if (entry.name.startsWith('@')) {
      inventory(location);
      continue;
    }
    const metadata = path.join(location, 'package.json');
    if (!fs.existsSync(metadata)) continue;
    const { name, version } = JSON.parse(fs.readFileSync(metadata, 'utf8'));
    packages.push({ name, version, location: path.relative(payload, location) });
    const nested = path.join(location, 'node_modules');
    if (fs.existsSync(nested)) inventory(nested);
  }
}
inventory(path.join(payload, 'node_modules'));
packages.sort((a, b) => a.location.localeCompare(b.location));
fs.writeFileSync(output, JSON.stringify({
  sourceRevision,
  sourceDirty: sourceDirty === 'true',
  platform,
  node: process.versions.node,
  launch: 'node/bin/node dist/bin.mjs',
  externalProviderRequirements: ['Pi', 'Codex', 'Claude Code (CLI login or configured authentication)'],
  packages,
}, null, 2) + '\n');
JS
cp "$kit/dependencies.json" "$payload/dependencies.json"

# The runtime bundle needs installed packages only. Omit build and pnpm metadata.
tar -C "$payload" -czf "$kit/$archive" \
  --exclude='node_modules/.pnpm' --exclude='node_modules/.bin' \
  --exclude='node_modules/.modules.yaml' --exclude='node_modules/.pnpm-workspace-state-v1.json' \
  node dist node_modules LICENSE dependencies.json
sum=$(shasum -a 256 < "$kit/$archive" | cut -d ' ' -f 1)
printf '%s %s\n' "$version" "$sum" > "$kit/$platform.txt"
install -m 0755 "$repo/scripts/install-workbench-local.sh" "$kit/Install Workbench.command"
(cd "$work" && ditto -c -k --sequesterRsrc --keepParent 'Agent Workbench Installer' "$out/workbench-$version-$platform.zip")
install -m 0755 "$repo/scripts/install-workbench-local.sh" "$out/install-workbench.sh"
cp "$kit/$archive" "$out/$archive"
cp "$kit/dependencies.json" "$out/dependencies-$version-$platform.json"
cp "$kit/$platform.txt" "$out/.$platform.txt"
mv "$out/.$platform.txt" "$out/$platform.txt"
printf '\nLocal install kit: %s/workbench-%s-%s.zip\n' "$out" "$version" "$platform"
