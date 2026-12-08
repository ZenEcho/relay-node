#!/bin/sh
set -eu
umask 077
repository=ZenEcho/relay-node
sdk_only=0
sdk_instance=${RELAY_NODE_INSTANCE:-main}
if [ "${1-}" = --sdk-only ]; then
  sdk_only=1
  shift
  case "$#:${1-}" in
    0:) ;;
    2:--instance) sdk_instance=$2 ;;
    *) printf '%s\n' '用法：sh install.sh --sdk-only [--instance <名称>]' >&2; exit 1 ;;
  esac
fi
case "$(uname -s)" in Linux) platform=linux;; Darwin) platform=darwin;; *) printf '%s\n' '支持 Linux 与 macOS。' >&2; exit 1;; esac
case "$(uname -m)" in x86_64|amd64) arch=x64;; aarch64|arm64) arch=arm64;; *) printf '%s\n' '支持 amd64 与 arm64。' >&2; exit 1;; esac
command -v curl >/dev/null 2>&1 || { printf '%s\n' '请先安装 curl。' >&2; exit 1; }
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT INT TERM
curl -fsSL --proto '=https' "https://api.github.com/repos/$repository/releases/latest" -o "$temporary/release.json"
version=$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"v\([0-9][0-9.]*\)".*/\1/p' "$temporary/release.json" | head -n 1)
printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { printf '%s\n' '尚无完整的正式版本。' >&2; exit 1; }
asset="relay-node-$version-$platform-$arch.tar.gz"
url="https://github.com/$repository/releases/download/v$version"
printf '正在下载 Relay Node %s（%s/%s）…\n' "$version" "$platform" "$arch"
curl -fsSL --proto '=https' "$url/SHA256SUMS" -o "$temporary/SHA256SUMS"
curl -fSL --proto '=https' "$url/$asset" -o "$temporary/package.tar.gz"
expected=$(awk -v asset="$asset" '$2 == asset {print $1}' "$temporary/SHA256SUMS")
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$temporary/package.tar.gz" | awk '{print $1}'); else actual=$(shasum -a 256 "$temporary/package.tar.gz" | awk '{print $1}'); fi
[ -n "$expected" ] && [ "$expected" = "$actual" ] || { printf '%s\n' '安装包校验失败。' >&2; exit 1; }
tar -tzf "$temporary/package.tar.gz" > "$temporary/files"
awk '/^\// || /(^|\/)\.\.(\/|$)/ || /\\/ {bad=1} END {exit bad}' "$temporary/files" || { printf '%s\n' '安装包路径无效。' >&2; exit 1; }
tar -tvzf "$temporary/package.tar.gz" | awk 'substr($0,1,1) != "-" && substr($0,1,1) != "d" {bad=1} END {exit bad}' || { printf '%s\n' '安装包文件类型无效。' >&2; exit 1; }
mkdir "$temporary/package"
tar -xzf "$temporary/package.tar.gz" -C "$temporary/package" --no-same-owner
package_directory=$temporary/package
node=$package_directory/runtime/bin/node
cli=$package_directory/dist/apps/worker/src/cli.js
helper=$package_directory/bin/sdk-environment.sh
"$node" "$package_directory/dist/apps/worker/src/entry.js" --self-test "$package_directory"
if [ ! -f "$helper" ]; then
  printf '%s\n' '当前正式发布未包含 SDK 环境管理脚本，请安装系统 Chrome/Chromium，或等待包含该功能的新版本。' >&2
  [ "$sdk_only" -eq 0 ] || exit 1
  "$node" "$cli" install "$@"
  exit 0
fi

run_as_root() {
  if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo -- "$@"; fi
}

if [ "$platform" = linux ]; then
  (
    unset NODE_TOKEN CONSOLE_URL
    run_as_root /bin/sh -s -- "$helper" <<'INSTALL_SDK_HELPER'
set -eu
umask 077
for parent in /usr /usr/local /usr/local/lib; do
  if [ ! -e "$parent" ] && [ ! -L "$parent" ]; then
    install -d -o root -g root -m 0755 "$parent"
  fi
  [ -d "$parent" ] && [ ! -L "$parent" ] || {
    printf 'SDK 环境管理目录不可信：%s\n' "$parent" >&2
    exit 1
  }
  case "$(stat -c '%u:%a' "$parent")" in
    0:*[2367][0-7]|0:*[0-7][2367])
      printf 'SDK 环境管理目录可由非 root 用户写入：%s\n' "$parent" >&2
      exit 1
      ;;
    0:*) ;;
    *) printf 'SDK 环境管理目录须由 root 持有：%s\n' "$parent" >&2; exit 1 ;;
  esac
done
directory=/usr/local/lib/relay-node
if [ -e "$directory" ] || [ -L "$directory" ]; then
  [ ! -L "$directory" ] && [ -d "$directory" ] && [ "$(stat -c '%u:%g:%a' "$directory")" = 0:0:755 ] || {
    printf '%s\n' 'SDK 环境管理目录的属主或权限异常。' >&2
    exit 1
  }
fi
install -d -o root -g root -m 0755 "$directory"
staged=$(mktemp "$directory/.sdk-environment.XXXXXX")
trap 'rm -f "$staged"' EXIT
trap 'exit 1' INT TERM
install -o root -g root -m 0755 "$1" "$staged"
mv -fT "$staged" "$directory/sdk-environment.sh"
INSTALL_SDK_HELPER
    if [ "$sdk_only" -eq 1 ]; then
      run_as_root "$node" "$cli" install-sdk-service --instance "$sdk_instance"
    fi
    run_as_root /bin/sh /usr/local/lib/relay-node/sdk-environment.sh install
  )
  [ "$sdk_only" -eq 0 ] || exit 0
elif [ "$sdk_only" -eq 1 ]; then
  /bin/sh "$helper" install
  exit 0
else
  # macOS launchd nodes can run without the system browser until SDK is needed.
  /bin/sh "$helper" install || :
fi

"$node" "$cli" install "$@"
