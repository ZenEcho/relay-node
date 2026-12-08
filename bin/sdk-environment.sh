#!/bin/sh
set -eu
umask 077

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

find_browser() {
  case "$platform" in
    Linux)
      # Keep these paths aligned with findSdkBrowser in browser/configuration.ts.
      set -- /usr/bin/google-chrome-stable /usr/bin/google-chrome /usr/bin/chromium /usr/bin/chromium-browser /snap/bin/chromium
      ;;
    Darwin)
      set -- '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' '/Applications/Chromium.app/Contents/MacOS/Chromium'
      ;;
    *) return 1 ;;
  esac
  for candidate do
    if [ -f "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

apt() {
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=180 "$@" 9>&-
}

installed_package() {
  dpkg-query -W -f='${binary:Package} ${db:Status-Status}' "$1" 2>/dev/null
}

package_identity() {
  package_info=$(installed_package "$1") || return 1
  case "$package_info" in
    "$1 installed"|"$1:amd64 installed"|"$1:arm64 installed")
      # A replacement outside Relay invalidates the record, even at the same version.
      stat -c '%d:%i:%W:%Y:%Z' "/var/lib/dpkg/info/${package_info% installed}.list"
      ;;
    *) return 1 ;;
  esac
}

install_browser() {
  if browser=$(find_browser); then
    printf 'Chrome/Chromium 已就绪（%s）。\n' "$browser"
    return
  fi
  command -v apt-get >/dev/null && command -v dpkg-query >/dev/null ||
    fail '自动安装 Chrome/Chromium 需要 Ubuntu 或 Debian，请在此节点手动安装浏览器。'
  case "$(uname -m)" in
    x86_64|amd64) package=google-chrome-stable ;;
    aarch64|arm64) package=chromium ;;
    *) fail '此架构需要手动安装 Chrome/Chromium。' ;;
  esac
  if existing=$(installed_package "$package"); then
    case "$existing" in
      *' not-installed'|*' config-files') ;;
      *) fail "系统已有 $package，但找不到可执行浏览器，请先修复该安装。" ;;
    esac
  fi

  apt update -qq
  if [ "$package" = google-chrome-stable ]; then
    command -v curl >/dev/null || fail '请先安装 curl。'
    temporary=$(mktemp -d)
    curl --retry 3 --connect-timeout 15 --proto '=https' --proto-redir '=https' -fsSL \
      https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
      -o "$temporary/google-chrome.deb"
    chmod 0755 "$temporary"
    chmod 0644 "$temporary/google-chrome.deb"
    apt install -y -qq --no-install-recommends "$temporary/google-chrome.deb"
  else
    apt install -y -qq --no-install-recommends "$package" ||
      fail '软件源无法安装 Chromium，请手动安装 Chrome/Chromium 后重试。'
  fi
  identity=$(package_identity "$package") || fail '未能确认浏览器软件包的安装记录。'
  record=$(mktemp "$state_directory/browser-package.XXXXXX")
  printf '%s %s\n' "$package" "$identity" > "$record"
  mv -f "$record" "$ownership_file"
  browser=$(find_browser) || fail '浏览器已安装，但找不到可执行文件。'
  printf '已安装 Chrome/Chromium（%s）。\n' "$browser"
}

assert_no_other_nodes() {
  for base in /var/lib/relay-node "${RELAY_NODE_HOME:-/var/lib/relay-node}"; do
    for config in "$base"/*/config.json; do
      [ -f "$config" ] || continue
      directory=${config%/config.json}
      name=${directory##*/}
      [ "$name" = "$instance" ] || fail "节点 $name 仍可能使用此浏览器，已保留 SDK 环境。"
    done
  done
  for unit in /etc/systemd/system/relay-node-*.service; do
    [ -f "$unit" ] || continue
    # The service unit also covers instances installed under a custom node directory.
    grep -q '^ExecStart=/bin/sh ".*/launcher\.sh" ' "$unit" || continue
    name=${unit##*/relay-node-}
    name=${name%.service}
    [ "$name" = "$instance" ] || fail "节点 $name 仍可能使用此浏览器，已保留 SDK 环境。"
  done
}

uninstall_browser() {
  if [ ! -f "$ownership_file" ]; then
    printf '%s\n' '浏览器不由 Relay 安装，已保留系统现有环境。'
    return
  fi
  read -r package recorded_identity < "$ownership_file" || fail '浏览器安装记录无效，已保留系统现有环境。'
  case "$package" in
    google-chrome-stable|chromium) ;;
    *) fail '浏览器安装记录无效，已保留系统现有环境。' ;;
  esac
  if ! identity=$(package_identity "$package") || [ "$identity" != "$recorded_identity" ]; then
    fail '浏览器软件包已发生变化，已保留当前环境，请联系服务器管理员处理。'
  fi
  assert_no_other_nodes
  # apt may also remove packages that depend on the browser. Limit removal to this package.
  dpkg --remove "$package" 9>&-
  rm -f "$ownership_file"
  printf '%s\n' '已卸载 Relay 安装的浏览器。'
}

action=${1-}
instance=
case "$action:$#" in
  install:1|status:1|uninstall:1) ;;
  uninstall:3)
    [ "$2" = --instance ] || fail '用法：sdk-environment.sh uninstall [--instance <名称>]'
    instance=$3
    printf '%s\n' "$instance" | LC_ALL=C grep -Eq '^[a-z][a-z0-9-]{0,19}$' || fail '节点实例名无效。'
    ;;
  *) fail '用法：sdk-environment.sh install|status|uninstall [--instance <名称>]' ;;
esac

platform=$(uname -s)
if [ "$action" = status ]; then
  browser=$(find_browser) || fail '未找到可执行的 Chrome/Chromium。'
  printf 'Chrome/Chromium 已就绪（%s）。\n' "$browser"
  exit 0
fi
case "$platform" in
  Darwin)
    [ "$action" = install ] || fail 'macOS 由系统管理员管理 Chrome/Chromium。'
    browser=$(find_browser) || fail '请将 Chrome 或 Chromium 安装到 macOS 的「应用程序」目录。'
    printf 'Chrome/Chromium 已就绪（%s）。\n' "$browser"
    exit 0
    ;;
  Linux) ;;
  *) fail '此系统需要手动管理 Chrome/Chromium。' ;;
esac
[ "$(id -u)" -eq 0 ] || fail '请在 Linux 上以 root 身份运行 SDK 环境管理。'
state_directory=/var/lib/relay-node-sdk
ownership_file=$state_directory/browser-package
temporary=
trap 'if [ -n "$temporary" ]; then rm -rf "$temporary"; fi' EXIT
trap 'exit 1' INT TERM
install -d -m 0700 "$state_directory"
exec 9>"$state_directory/lock"
flock -x -w 180 9 || fail '另一个 SDK 环境操作尚未完成，请稍后重试。'

case "$action" in
  install) install_browser ;;
  uninstall) uninstall_browser ;;
esac
