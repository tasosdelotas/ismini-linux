#!/bin/bash
# push-to-github.sh — Push ismini to GitHub (source in repo + binaries as release asset).
#
# WHY THIS DESIGN (the fix for the "update failed" bug):
#   GitHub hard-blocks any regular-Git file larger than 100 MiB. ismini bundles
#   node/bin/node (~144 MB) and llama-cpp (~94 MB). Those CANNOT live in the repo
#   as normal git files. Git LFS "works" but then the automatic "Source code (zip)"
#   release asset only contains tiny LFS *pointer files* — NOT the real binaries —
#   so anyone installing from that zip gets a broken copy (node + llama.cpp missing).
#
#   The standard pattern (Ollama, llama.cpp, ComfyUI, Homebrew bottles…) is:
#     • REPO  = source only (.js, install.sh, web/, config.json, …). No binaries.
#     • ASSET = a real zip of the FULL app (source + node + llama-cpp) uploaded as
#               a GitHub Release asset. Asset limit is 2 GiB — ismini is ~190 MB.
#   The updater (web.js /api/download-update) downloads the ASSET, not the zipball.
#
# Your source folder is NEVER turned into a git repo. This script:
#   1. Clones the existing GitHub repo into a temp folder
#   2. Wipes all tracked files, then copies in the SOURCE (excluding the big binaries)
#   3. Commits + pushes the source
#   4. Builds a full app zip (source + node + llama-cpp) and uploads it as a release asset
#   5. Deletes the temp folders + the zip
#
# Usage:  bash push-to-github.sh
#
# You need a GitHub Personal Access Token (PAT) with `repo` scope.
# Get one at: https://github.com/settings/tokens
# Either export it before running:  export GITHUB_TOKEN=ghp_xxxx
# Or the script will prompt you for it.

set -euo pipefail

REPO_URL="https://github.com/tasosdelotas/ismini-linux.git"
OWNER="tasosdelotas"
REPO="ismini-linux"
API_BASE="https://api.github.com"
SRC="$(cd "$(dirname "$0")" && pwd)"
VERSION="$(node -e 'console.log(require(process.argv[1]).version)' "$SRC/package.json" 2>/dev/null || grep -o '"version"[^,]*' "$SRC/package.json" | head -1 | sed 's/.*"version"[^"]*"\([^"]*\)".*/\1/')"
TAG="v${VERSION}"
ASSET_NAME="ismini-${TAG}-linux-x64.zip"            # power users: extract + install.sh
APPIMAGE_NAME="ismini-${TAG}-linux-x64.AppImage"    # newcomers: double-click installer
STAGE=""
TMP=""

# ── Cleanup on exit ──────────────────────────────────────────────────────────
cleanup() {
  [ -n "$TMP" ]   && [ -d "$TMP" ]   && rm -rf "$TMP"
  [ -n "$STAGE" ] && [ -d "$STAGE" ] && rm -rf "$STAGE"
  echo "Cleaned up temp folders."
}
trap cleanup EXIT

# ── Get token ────────────────────────────────────────────────────────────────
if [ -z "${GITHUB_TOKEN:-}" ]; then
  echo -n "GitHub Personal Access Token (ghp_...): "
  read -r GITHUB_TOKEN
fi
if [ -z "$GITHUB_TOKEN" ]; then
  echo "ERROR: no token provided." >&2
  exit 1
fi
TOKEN_MASKED="${GITHUB_TOKEN:0:8}...${GITHUB_TOKEN: -4}"
AUTH_URL="https://${GITHUB_TOKEN}@github.com/${OWNER}/${REPO}.git"
# The bundled node (not on the user's PATH) is used for JSON parsing below.
ISMINI_NODE="$SRC/node/bin/node"
if [ ! -x "$ISMINI_NODE" ]; then ISMINI_NODE="node"; fi
# Tiny JSON helper: prints a top-level field or asset list as lines.
json_field() { # $1=json  $2=field
  printf '%s' "$1" | "$ISMINI_NODE" -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);const v=j[process.argv[1]];if(Array.isArray(v))v.forEach(x=>console.log(typeof x==="object"?JSON.stringify(x):x));else if(v!=null)console.log(v)}catch(e){}})' "$2"
}

echo "=============================================================="
echo " ismini v${VERSION} — push to GitHub"
echo "   Repo:   source only (no node/llama-cpp binaries)"
echo "   Asset:  ${ASSET_NAME} (full app, ~190 MB)"
echo "=============================================================="

# ── 1. Clone existing repo (preserves history) ──────────────────────────────
TMP="$(mktemp -d /tmp/ismini-push-XXXXXX)"
echo "[1/5] Cloning existing repo..."
git clone --quiet "$AUTH_URL" "$TMP/repo"
cd "$TMP/repo"

# ── 2. Wipe tracked files (removes dead/old files from GitHub) ──────────────
echo "[2/5] Removing old tracked files..."
git rm -rf --quiet . 2>/dev/null || true
find . -maxdepth 1 ! -name '.' ! -name '.git' -exec rm -rf {} +

# ── 3. Copy the SOURCE only (EXCLUDE the big binaries — they go in the asset) ─
echo "[3/5] Copying source (excluding node/ + llama-cpp/ binaries)..."
rsync -a \
  --exclude='HANDOFF.md' \
  --exclude='BUILD-APPIMAGE.md' \
  --exclude='system-prompt-draft.md' \
  --exclude='.git' \
  --exclude='push-to-github.sh' \
  --exclude='node' \
  --exclude='llama-cpp' \
  --exclude='__pycache__' \
  --exclude='*.pyc' \
  --exclude='.gitattributes' \
  --exclude='.uninstall-request' \
  --exclude='ismini-diag.log' \
  --exclude='ismini.log' --exclude='ismini.log.old' \
  --exclude='llama.log' --exclude='llama.log.old' \
  --exclude='server.log' --exclude='server.log.old' \
  --exclude='server.pid' \
  "$SRC/" "./"

# Belt & braces: make sure no binary leaked into the repo copy.
rm -rf node llama-cpp

# ── Verify the source copy ───────────────────────────────────────────────────
echo "     Verifying core source files..."
for f in web.js agent.js llama-backend.js sessions.js memory.js image-input.js \
         install.sh install-ismini.sh uninstall.sh uninstall-preserve.sh ismini ismini.desktop config.json package.json \
         README.md CHANGELOG.md LICENSE ismini.png web/index.html; do
  if [ ! -f "$f" ]; then
    echo "ERROR: missing $f in repo copy!" >&2
    exit 1
  fi
done
echo "     All core source files present."

# ── 4. Commit + push the source ──────────────────────────────────────────────
echo "[4/5] Committing + pushing source..."
git add .
if git -c user.name="tasosdelotas" -c user.email="tasosdelotas@users.noreply.github.com" \
    commit -m "ismini v${VERSION} — source (binaries shipped as release asset, 2026-10-26)"; then
  git push origin main
else
  # "nothing to commit" — source already matches. Still ensure it's pushed, then continue to the asset.
  echo "     (no source changes to commit — source already up to date)"
  git push origin main
fi

# ── 5. Build the full app zip + upload as a release asset ────────────────────
echo "[5/5] Building full-app zip (source + node + llama-cpp)..."
STAGE="$(mktemp -d /tmp/ismini-asset-XXXXXX)"
# Stage a clean tree: source + the REAL binaries (node/ + llama-cpp/).
# (Unlike step 3, we DO NOT exclude node/llama-cpp here — the asset needs them.)
rsync -a \
  --exclude='HANDOFF.md' \
  --exclude='BUILD-APPIMAGE.md' \
  --exclude='CHANGELOG.md' \
  --exclude='system-prompt-draft.md' \
  --exclude='push-to-github.sh' \
  --exclude='__pycache__' \
  --exclude='*.pyc' \
  --exclude='.git' \
  --exclude='.uninstall-request' \
  --exclude='ismini-diag.log' \
  --exclude='ismini.log' --exclude='ismini.log.old' \
  --exclude='llama.log' --exclude='llama.log.old' \
  --exclude='server.log' --exclude='server.log.old' \
  --exclude='server.pid' \
  "$SRC/" "$STAGE/ismini/"

# Sanity-check the binaries made it into the asset stage.
[ -f "$STAGE/ismini/node/bin/node" ]          || { echo "ERROR: node/bin/node missing from asset stage" >&2; exit 1; }
[ -f "$STAGE/ismini/llama-cpp/llama-server" ] || { echo "ERROR: llama-server missing from asset stage" >&2; exit 1; }

# Zip it (top-level folder = ismini/). Prefer `zip`; fall back to python3 (Info-ZIP not required).
ZIP="$TMP/${ASSET_NAME}"
if command -v zip >/dev/null 2>&1; then
  ( cd "$STAGE" && zip -q -r -9 "$ZIP" ismini )
else
  echo "     (zip not found — using python3 to build the archive)"
  ( cd "$STAGE" && python3 -c "import shutil,sys; shutil.make_archive(sys.argv[1],'zip',root_dir='.',base_dir='ismini')" "$ZIP" )
fi
ZIP_SIZE="$(du -h "$ZIP" | cut -f1)"
echo "     Asset built: ${ASSET_NAME} (${ZIP_SIZE})"

# ── 5b. Build the double-click installer (.AppImage = fat script + tar.gz payload) ──
# Same staged tree as the zip, but wrapped in install-ismini.sh: an executable
# bash script with a compressed tar.gz appended after its marker line. NO FUSE,
# NO AppImage runtime — works on any distro with bash + tar + gzip.
APPIMAGE="$TMP/${APPIMAGE_NAME}"
cp "$SRC/install-ismini.sh" "$APPIMAGE"
tar -czf "$TMP/payload.tar.gz" -C "$STAGE" ismini
cat "$TMP/payload.tar.gz" >> "$APPIMAGE"
rm -f "$TMP/payload.tar.gz"
chmod +x "$APPIMAGE"
# Sanity: the executable part (everything before the payload marker) must still be valid bash.
SCRIPT_LINES="$(grep -an "^__ISMINI_PAYLOAD_BELOW__$" "$APPIMAGE" | head -n1 | cut -d: -f1)"
[ -n "$SCRIPT_LINES" ] || { echo "ERROR: payload marker missing in ${APPIMAGE_NAME}" >&2; exit 1; }
bash -n <(head -n "$((SCRIPT_LINES - 1))" "$APPIMAGE") || { echo "ERROR: installer script part failed bash -n" >&2; exit 1; }
APPIMAGE_SIZE="$(du -h "$APPIMAGE" | cut -f1)"
echo "     Asset built: ${APPIMAGE_NAME} (${APPIMAGE_SIZE})"

# Upload via the Releases API (creates the release+tag if it doesn't exist).
echo "     Uploading asset to GitHub (this can take a minute)..."
# Create-or-fetch the release. The create-POST returns a FRESH upload_url; a stale
# one (from an earlier create) silently drops the upload, so prefer the fresh one.
RELEASE_JSON="$(curl -fsSL -H "Authorization: token ${GITHUB_TOKEN}" \
  -H "Accept: application/vnd.github+json" \
  "$API_BASE/repos/${OWNER}/${REPO}/releases/tags/${TAG}" 2>/dev/null || true)"
if [ -z "$RELEASE_JSON" ]; then
  echo "     Release ${TAG} not found — creating it..."
  RELEASE_JSON="$(curl -fsSL -X POST \
    -H "Authorization: token ${GITHUB_TOKEN}" \
    -H "Accept: application/vnd.github+json" \
    -d "{\"tag_name\":\"${TAG}\",\"target_commitish\":\"main\",\"name\":\"ismini ${TAG}\",\"draft\":false,\"prerelease\":false}" \
    "$API_BASE/repos/${OWNER}/${REPO}/releases")"
fi
RELEASE_ID="$(json_field "$RELEASE_JSON" id | tail -1)"
UPLOAD_URL="$(json_field "$RELEASE_JSON" upload_url | tail -1)"
UPLOAD_URL="${UPLOAD_URL%\{?name,label\}}"
[ -n "$RELEASE_ID" ] || { echo "ERROR: no release id" >&2; exit 1; }
[ -n "$UPLOAD_URL" ] || UPLOAD_URL="${API_BASE}/repos/${OWNER}/${REPO}/releases/${RELEASE_ID}/assets"
# Delete any pre-existing asset with this name (delete needs an asset ID).
OLD_ID="$(printf '%s' "$RELEASE_JSON" | "$ISMINI_NODE" -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);const a=(j.assets||[]).find(x=>x.name==="${ASSET_NAME}");if(a)console.log(a.id)}catch(e){}})')"
if [ -n "$OLD_ID" ]; then
  echo "     Removing old asset (id ${OLD_ID})..."
  curl -fsSL -X DELETE -H "Authorization: token ${GITHUB_TOKEN}" \
    -H "Accept: application/vnd.github+json" \
    "${API_BASE}/repos/${OWNER}/${REPO}/releases/assets/${OLD_ID}" >/dev/null
fi
# Upload. --data-binary is the correct form for a large binary body (-d can mangle it).
# Capture the upload response so a failure is visible instead of swallowed by -f.
UPLOAD_RESP="$(curl -sS -X POST \
  -H "Authorization: token ${GITHUB_TOKEN}" \
  -H "Accept: application/vnd.github+json" \
  -H "Content-Type: application/zip" \
  --data-binary @"$ZIP" \
  "${UPLOAD_URL}?name=${ASSET_NAME}")"
UPLOADED_SIZE="$(printf '%s' "$UPLOAD_RESP" | "$ISMINI_NODE" -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);console.log(j&&j.size?j.size:0)}catch(e){console.log(0)}})')"
EXPECTED="$(stat -c%s "$ZIP")"
# Authoritative check FIRST: the upload response is the asset GitHub just created,
# and it echoes back the real `size`. If that matches the local file, the upload
# succeeded. (The old code trusted ONLY the release-listing, which lags right after
# a large upload and returns size 0 → a false "size mismatch" warning + exit 1.)
if [ -n "$UPLOADED_SIZE" ] && [ "$UPLOADED_SIZE" = "$EXPECTED" ]; then
  echo "     Asset verified on GitHub: ${ASSET_NAME} (${UPLOADED_SIZE} bytes, matches local)"
else
  # Upload response was empty/mismatched — poll the release listing a few times in
  # case GitHub simply lagged; a real asset will appear there shortly.
  echo "     Upload response missing/unclear — polling the release listing..."
  GOT=""
  for i in 1 2 3 4 5 6; do
    GOT="$(curl -fsSL -H "Authorization: token ${GITHUB_TOKEN}" \
      "$API_BASE/repos/${OWNER}/${REPO}/releases/${RELEASE_ID}" 2>/dev/null \
      | "$ISMINI_NODE" -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);const a=(j.assets||[]).find(x=>x.name==="${ASSET_NAME}");console.log(a?a.size:0)}catch(e){console.log(0)}})')"
    [ -n "$GOT" ] && [ "$GOT" = "$EXPECTED" ] && break
    sleep 2
  done
  if [ -n "$GOT" ] && [ "$GOT" = "$EXPECTED" ]; then
    echo "     Asset verified on GitHub: ${ASSET_NAME} (${GOT} bytes, matches local)"
  else
    echo "     WARNING: could not verify asset (local=${EXPECTED}, upload=${UPLOADED_SIZE:-?}, github=${GOT:-missing})" >&2
    [ -n "$UPLOAD_RESP" ] && echo "     upload response: $(printf '%s' "$UPLOAD_RESP" | head -c 300)" >&2
    exit 1
  fi
fi

# ── Upload the .AppImage (same release, same verify logic) ───────────────────
echo "     Uploading ${APPIMAGE_NAME} to GitHub..."
OLD_ID2="$(printf '%s' "$RELEASE_JSON" | "$ISMINI_NODE" -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);const a=(j.assets||[]).find(x=>x.name==="${APPIMAGE_NAME}");if(a)console.log(a.id)}catch(e){}})')"
if [ -n "$OLD_ID2" ]; then
  echo "     Removing old asset (id ${OLD_ID2})..."
  curl -fsSL -X DELETE -H "Authorization: token ${GITHUB_TOKEN}" \
    -H "Accept: application/vnd.github+json" \
    "${API_BASE}/repos/${OWNER}/${REPO}/releases/assets/${OLD_ID2}" >/dev/null
fi
UPLOAD_RESP2="$(curl -sS -X POST \
  -H "Authorization: token ${GITHUB_TOKEN}" \
  -H "Accept: application/vnd.github+json" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @"$APPIMAGE" \
  "${UPLOAD_URL}?name=${APPIMAGE_NAME}")"
UPLOADED_SIZE2="$(printf '%s' "$UPLOAD_RESP2" | "$ISMINI_NODE" -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);console.log(j&&j.size?j.size:0)}catch(e){console.log(0)}})')"
EXPECTED2="$(stat -c%s "$APPIMAGE")"
if [ -n "$UPLOADED_SIZE2" ] && [ "$UPLOADED_SIZE2" = "$EXPECTED2" ]; then
  echo "     Asset verified on GitHub: ${APPIMAGE_NAME} (${UPLOADED_SIZE2} bytes, matches local)"
else
  echo "     Upload response missing/unclear — polling the release listing..."
  GOT2=""
  for i in 1 2 3 4 5 6; do
    GOT2="$(curl -fsSL -H "Authorization: token ${GITHUB_TOKEN}" \
      "$API_BASE/repos/${OWNER}/${REPO}/releases/${RELEASE_ID}" 2>/dev/null \
      | "$ISMINI_NODE" -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);const a=(j.assets||[]).find(x=>x.name==="${APPIMAGE_NAME}");console.log(a?a.size:0)}catch(e){console.log(0)}})')"
    [ -n "$GOT2" ] && [ "$GOT2" = "$EXPECTED2" ] && break
    sleep 2
  done
  if [ -n "$GOT2" ] && [ "$GOT2" = "$EXPECTED2" ]; then
    echo "     Asset verified on GitHub: ${APPIMAGE_NAME} (${GOT2} bytes, matches local)"
  else
    echo "     WARNING: could not verify AppImage asset (local=${EXPECTED2}, upload=${UPLOADED_SIZE2:-?}, github=${GOT2:-missing})" >&2
    [ -n "$UPLOAD_RESP2" ] && echo "     upload response: $(printf '%s' "$UPLOAD_RESP2" | head -c 300)" >&2
    exit 1
  fi
fi

echo ""
echo "=============================================================="
echo " ✅ Done."
echo "    Repo source:  $REPO_URL  (source only, no LFS, no 144MB blob)"
echo "    Release assets: $REPO_URL/releases/tag/${TAG}"
echo "                   → ${APPIMAGE_NAME} (${APPIMAGE_SIZE})  ← newcomers: double-click"
echo "                   → ${ASSET_NAME} (${ZIP_SIZE})          ← power users: extract + install.sh"
echo "    The updater in web.js now downloads THIS asset (real binaries)."
echo "    Your source folder was untouched."
echo "=============================================================="
