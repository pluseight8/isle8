#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 zickrian
# Installs the latest ready-built Isle release into the user's home folder, usually piped from curl.
# ISLE_VERSION=1.0.5 picks a release, ISLE_PACKAGE=<tarball> installs a downloaded one, ISLE_FORCE=1 any GNOME.
set -euo pipefail

REPO="pluseight8/isle8"
ARCH="$(uname -m)"
# A release just tagged may take a few minutes to get its files.
RETRIES=6
RETRY_WAIT=20
# GitHub now and then times out or is busy for a moment (a 408, 429 or 5xx): curl asks again a few times.
# The time limit keeps an answer of "come back in an hour" from holding the install up; the API's is
# shorter, as its own limit has a way around it (web_package).
CURL_RETRY=(--retry 4 --retry-delay 3 --retry-max-time 120)
API_RETRY=(--retry 3 --retry-delay 3 --retry-max-time 20)

# A step's heading, in bold.
say() { printf '\033[1m==> %s\033[0m\n' "$*"; }
# Says what went wrong and stops.
fail() { printf 'Isle8: %s\n' "$*" >&2; exit 1; }

# Turns away root, missing tools and a GNOME Shell outside 46 to 51 (unless ISLE_FORCE=1).
check() {
    # Everything goes to your own home folder: sudo would put it in root's, where your desktop never looks.
    [ "$(id -u)" -ne 0 ] || fail "запустите скрипт от своего имени, без sudo. Isle8 устанавливается в домашнюю папку."
    local tool
    for tool in curl tar sha256sum gsettings glib-compile-schemas; do
        command -v "$tool" >/dev/null || fail "сначала установите $tool."
    done
    command -v gnome-shell >/dev/null || fail "для работы Isle8 нужен GNOME Shell."
    case "${XDG_CURRENT_DESKTOP:-}" in
        *GNOME*) ;;
        *) echo "Текущая среда: ${XDG_CURRENT_DESKTOP:-неизвестно}. Isle8 появится после входа в сеанс GNOME." ;;
    esac
    local version
    version="$(gnome-shell --version 2>/dev/null | grep -oE '[0-9]+' | head -n1 || true)"
    if [ -z "$version" ] || [ "$version" -lt 46 ] || [ "$version" -gt 51 ]; then
        [ "${ISLE_FORCE:-}" = 1 ] ||
            fail "Isle8 поддерживает GNOME Shell с 46 по 51 версию. Обнаружена версия ${version:-неизвестно}. Для принудительной установки задайте ISLE_FORCE=1."
        echo "Продолжаем установку для GNOME Shell ${version:-неизвестно} вне списка поддерживаемых версий."
    fi
}

# The download found without GitHub's API, which answers an address 60 times an hour: the latest
# release's tag from where its page leads, and the file by its name.
web_package() {
    local tag="v${ISLE_VERSION:-}" url
    if [ -z "${ISLE_VERSION:-}" ]; then
        tag="$(curl -fsLI "${CURL_RETRY[@]}" -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest")" || return 1
        tag="${tag##*/}"
    fi
    [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || return 1
    url="https://github.com/$REPO/releases/download/$tag/isle-${tag#v}-$ARCH-linux.tar.gz"
    curl -fsLI "${CURL_RETRY[@]}" -o /dev/null "$url" || return 1
    printf '%s\n' "$url"
}

# The release's download for this computer, waiting a little for one just published.
find_package() {
    local api reply url attempt
    if [ -n "${ISLE_VERSION:-}" ]; then
        api="https://api.github.com/repos/$REPO/releases/tags/v$ISLE_VERSION"
    else
        # The newest releases, newest first: the newest with this computer's package is taken, so a release for
        # Windows only (or a pre-release) is passed over whatever GitHub marks as latest. A version asked for by
        # name is taken as it is, a pre-release too.
        api="https://api.github.com/repos/$REPO/releases?per_page=30"
    fi
    for attempt in $(seq "$RETRIES"); do
        if ! reply="$(curl -sSL "${API_RETRY[@]}" -w '\n%{http_code}' "$api" 2>&1)"; then
            fail "не удалось подключиться к GitHub ($reply). Проверьте подключение к интернету и повторите попытку."
        fi
        case "${reply##*$'\n'}" in
            200) ;;
            403 | 429)
                url="$(web_package)" || fail "достигнут предел запросов GitHub. Повторите попытку через час."
                printf '%s\n' "$url"
                return ;;
            404) fail "выпуск ${ISLE_VERSION:+v$ISLE_VERSION }не найден на github.com/$REPO/releases." ;;
            *) fail "GitHub вернул код ${reply##*$'\n'}. Повторите попытку позже." ;;
        esac
        url="$(printf '%s' "$reply" |
            grep -oE "\"prerelease\": *(true|false)|\"browser_download_url\": *\"[^\"]*-$ARCH-linux\\.tar\\.gz\"" |
            awk -v asked="${ISLE_VERSION:+1}" '/"prerelease"/ { pre = ($0 ~ /true/); next }
                asked || !pre { split($0, part, "\""); print part[4]; exit }' || true)"
        if [ -n "$url" ]; then
            printf '%s\n' "$url"
            return
        fi
        # Skip retries when the repository has no releases yet.
        if [[ "${reply%$'\n'*}" =~ ^[[:space:]]*\[[[:space:]]*\][[:space:]]*$ ]]; then
            break
        fi
        # x86_64 is always built: a release without it is still getting its files.
        if [ "$ARCH" != x86_64 ] || [ "$attempt" -ge "$RETRIES" ]; then
            break
        fi
        echo "Готовый пакет ещё не появился. Повторная проверка через $RETRY_WAIT с." >&2
        sleep "$RETRY_WAIT"
    done
    fail "нет готового пакета Isle8 для $ARCH. Инструкция по сборке: github.com/$REPO/blob/main/docs/install.md#build."
}

# Downloads and checks the package (or takes ISLE_PACKAGE), then runs its installer.
main() {
    check
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT

    if [ -n "${ISLE_PACKAGE:-}" ]; then
        cp "$ISLE_PACKAGE" "$WORK/isle.tar.gz"
    else
        say "Поиск выпуска"
        local url expected actual
        url="$(find_package)"
        say "Загрузка $(basename "$url")"
        curl -fsSL "${CURL_RETRY[@]}" "$url" -o "$WORK/isle.tar.gz" || fail "не удалось загрузить пакет. Повторите попытку."
        curl -fsSL "${CURL_RETRY[@]}" "$url.sha256" -o "$WORK/isle.tar.gz.sha256" || fail "не удалось загрузить пакет. Повторите попытку."
        expected="$(cut -d' ' -f1 "$WORK/isle.tar.gz.sha256")"
        actual="$(sha256sum "$WORK/isle.tar.gz" | cut -d' ' -f1)"
        [ "$expected" = "$actual" ] || fail "контрольная сумма пакета не совпала. Загрузите пакет заново."
    fi

    tar -C "$WORK" -xzf "$WORK/isle.tar.gz"
    local package
    package="$(find "$WORK" -mindepth 1 -maxdepth 1 -type d -name 'isle-*' | head -n1)"
    [ -n "$package" ] || fail "неожиданная структура архива."
    # Through bash: a /tmp mounted noexec runs no file in it directly.
    bash "$package/install.sh"

    echo
    # Not when a speech model is there already (an update, or a voice setup it moved over).
    if ! compgen -G "${XDG_DATA_HOME:-$HOME/.local/share}/isle/models/ggml-*-q8_0.bin" >/dev/null; then
        echo "Чтобы включить распознавание речи, нажмите Super+I и выберите «Настроить» или выполните ~/.local/bin/isle-setup-voice."
    fi
    echo "Диагностика: ~/.local/bin/isled --doctor. Удаление: ~/.local/bin/isle-uninstall."
}

# All read before anything runs: a download cut short never runs half a script.
main "$@"
