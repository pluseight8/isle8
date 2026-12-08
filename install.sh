#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 zickrian
# Builds Isle (or takes a release package's ready-built programs from bin/) and installs it for the user,
# no root: programs in ~/.local/bin, the extension, D-Bus and systemd user files, and the Adwaita Sans font.
set -euo pipefail

cd "$(dirname "$0")"
UUID="isle@zickrian.github.io"
# The extension's id before 0.1.0; an install under it is replaced.
OLD_UUID="isle@isle.github.io"
BINDIR="$HOME/.local/bin"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}"

# A bold heading for each stage.
step() { printf '\033[1m==> %s\033[0m\n' "$*"; }

[ "$(id -u)" -ne 0 ] || { echo "Запустите скрипт от своего имени, без sudo. Isle8 устанавливается в домашнюю папку." >&2; exit 1; }
# Rustup may have been installed after this shell started. The release archive already contains isled.
if [ ! -f bin/isled ] && ! command -v cargo >/dev/null; then
    for cargo_bin in "${CARGO_HOME:-$HOME/.cargo}/bin" "$HOME/.cargo/bin"; do
        if [ -f "$cargo_bin/cargo" ] && [ -x "$cargo_bin/cargo" ]; then
            export PATH="$cargo_bin:$PATH"
            break
        fi
    done
    if ! command -v cargo >/dev/null; then
        printf '%s\n' 'Для сборки Isle8 нужен Cargo. Установите Rust через https://rustup.rs/.' \
            "Затем выполните source \"\$HOME/.cargo/env\" и повторите ./install.sh." \
            'Готовый архив устанавливается без Rust: https://github.com/pluseight8/isle8/releases' >&2
        exit 1
    fi
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# One install at a time (an update clicked in Settings and one run in a terminal): the second stops.
mkdir -p "$DATA/isle"
if command -v flock >/dev/null; then
    exec 9>"$DATA/isle/install.lock"
    flock -n 9 || { echo "Установка Isle8 уже запущена. Дождитесь её завершения и повторите попытку." >&2; exit 1; }
fi
# Put in place whole or not at all: copied beside it, then renamed over it (a full disk leaves the old one).
put() {
    install -Dm755 "$1" "$2.new"
    mv -f "$2.new" "$2"
}
VERSION="$(grep -oE '"version-name": *"[^"]*"' gnome-extension/metadata.json | cut -d'"' -f4)"
# Distinguish an update from a new install without writing appearance settings.
# Settings still saved (Isle uninstalled, now back) count as an update too; so does Isle's own data, which
# uninstall.sh keeps, where no dconf command can say whether settings are saved.
if [ -d "$DATA/gnome-shell/extensions/$UUID" ] || [ -x "$BINDIR/isled" ] ||
    [ -n "$(dconf list /org/gnome/shell/extensions/isle/ 2>/dev/null)" ] ||
    [ -n "$(find "$DATA/isle" -mindepth 1 -maxdepth 1 ! -name install.lock ! -name 'extension-new*' -print -quit 2>/dev/null)" ]; then
    FIRST=0
else
    FIRST=1
fi

# Installs a service file from data/, pointing it at the installed binaries.
install_service() {
    sed "s|@BINDIR@|$BINDIR|" "data/$1" > "$WORK/$1"
    install -Dm644 "$WORK/$1" "$2/$1"
}

SHELF=0
WHISPER=0
# -f, not -x: unpacked where files cannot run (a /tmp mounted noexec), they still install.
if [ -f bin/isled ]; then
    # A release package: the programs come built.
    BUILT=bin
    [ -f bin/isle-shelf ] && SHELF=1
    [ -f bin/isle-whisper ] && WHISPER=1
else
    BUILT=target/release
    step "Сборка isled"
    cargo build --release -p isle-daemon
    if pkg-config --exists gtk4; then
        step "Сборка isle-shelf"
        # It needs a newer Rust than isled (1.92); without it the rest still installs.
        if cargo build --release -p isle-shelf; then
            SHELF=1
        else
            echo "Не удалось собрать isle-shelf. Для перетаскивания файлов на полку нужен Rust 1.92 или новее (rustup update)."
        fi
    else
        echo "Для перетаскивания файлов на полку нужны файлы разработки GTK 4."
        echo "В Ubuntu и Debian выполните sudo apt install libgtk-4-dev, затем повторите установку."
    fi
    # The voice assistant's speech recognition: whisper.cpp, built with cmake; Vulkan for the GPU.
    if command -v cmake >/dev/null && command -v c++ >/dev/null; then
        step "Сборка isle-whisper"
        if command -v glslc >/dev/null && pkg-config --exists vulkan; then
            FEATURES=()
        else
            echo "Не найдены заголовки Vulkan или glslc. Распознавание речи будет работать на центральном процессоре."
            echo "Для работы на видеокарте в Ubuntu и Debian выполните sudo apt install libvulkan-dev glslc, затем повторите установку."
            FEATURES=(--no-default-features)
        fi
        if cargo build --release -p isle-whisper "${FEATURES[@]}"; then
            WHISPER=1
        else
            echo "Не удалось собрать isle-whisper для распознавания речи. Установите libclang (в Ubuntu и Debian: sudo apt install libclang-dev), затем повторите установку."
        fi
    else
        echo "Для сборки isle-whisper и распознавания речи нужны CMake и компилятор C++."
        echo "В Ubuntu и Debian выполните sudo apt install cmake g++ libclang-dev, затем повторите установку."
    fi
fi

step "Установка программ в $BINDIR"
put "$BUILT/isled" "$BINDIR/isled"
if [ "$SHELF" = 1 ]; then
    put "$BUILT/isle-shelf" "$BINDIR/isle-shelf"
    # A running helper is the old version; it starts again, updated, when needed.
    pkill -x isle-shelf 2>/dev/null || true
fi
if [ "$WHISPER" = 1 ]; then
    put "$BUILT/isle-whisper" "$BINDIR/isle-whisper"
fi

step "Установка служб"
# The D-Bus names before 0.1.0.
rm -f "$DATA/dbus-1/services/io.github.isle.Daemon.service" \
      "$DATA/dbus-1/services/io.github.isle.ShelfWindow.service"
install_service io.github.zickrian.isle.Daemon.service "$DATA/dbus-1/services"
# Also for a helper from an earlier install, when it was not rebuilt now.
if [ "$SHELF" = 1 ] || [ -x "$BINDIR/isle-shelf" ]; then
    install_service io.github.zickrian.isle.ShelfWindow.service "$DATA/dbus-1/services"
fi
install_service isled.service "$CONFIG/systemd/user"
install -Dm644 README.md "$DATA/doc/isle/README.md"
install -Dm755 uninstall.sh "$BINDIR/isle-uninstall"
# The voice assistant: `isle-setup-voice` downloads the speech model once.
install -Dm755 scripts/setup-voice.sh "$BINDIR/isle-setup-voice"
# Sets a lasting battery charge limit; the assistant types it into a terminal when asked.
install -Dm755 scripts/isle-charge-limit "$BINDIR/isle-charge-limit"

step "Установка шрифта Adwaita Sans"
# Keep legacy Inter files in the old install until Adwaita Sans is installed.
install -Dm644 data/fonts/AdwaitaSans-Regular.ttf "$DATA/fonts/isle/AdwaitaSans-Regular.ttf"
install -Dm644 data/fonts/AdwaitaSans-LICENSE.txt "$DATA/fonts/isle/AdwaitaSans-LICENSE.txt"
rm -f "$DATA/fonts/isle/InterVariable.ttf" "$DATA/fonts/isle/Inter-LICENSE.txt"
fc-cache "$DATA/fonts/isle" >/dev/null 2>&1 || true

step "Установка расширения GNOME Shell"
# Replace an install under the old id, so two islands never run at once.
# Settings carry over: the settings schema did not change.
if [ -d "$DATA/gnome-shell/extensions/$OLD_UUID" ]; then
    gnome-extensions disable "$OLD_UUID" 2>/dev/null || true
    rm -rf "$DATA/gnome-shell/extensions/$OLD_UUID"
    current=$(gsettings get org.gnome.shell enabled-extensions)
    updated=$(printf '%s' "$current" | sed -e "s/, '$OLD_UUID'//" -e "s/'$OLD_UUID', //" -e "s/\['$OLD_UUID'\]/@as []/")
    [ "$updated" != "$current" ] && gsettings set org.gnome.shell enabled-extensions "$updated"
    echo "Заменена предыдущая установка с идентификатором $OLD_UUID."
fi
DEST="$DATA/gnome-shell/extensions/$UUID"
# Made aside (not among the extensions, where GNOME would read it), then swapped in: a copy that fails
# (a full disk) leaves the old one whole.
rm -rf "$DATA/isle"/extension-new*
STAGE="$(mktemp -d "$DATA/isle/extension-new.XXXXXX")"
chmod 755 "$STAGE"
mkdir -p "$(dirname "$DEST")"
cp -R gnome-extension/. "$STAGE/"
glib-compile-schemas "$STAGE/schemas"
rm -rf "$DEST"
mv "$STAGE" "$DEST"

step "Запуск isled"
# Let the session bus see the new activation files.
busctl --user call org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus ReloadConfig >/dev/null 2>&1 || true
# Without a user service manager (over SSH, say) isled still starts on its
# own when the extension first calls it.
if systemctl --user daemon-reload 2>/dev/null; then
    systemctl --user enable isled.service >/dev/null 2>&1 ||
        echo "Не удалось настроить запуск isled при входе в сеанс. Служба запустится при обращении из расширения."
    # A failure here is reported, not fatal: the extension still goes in, and isled starts once called.
    systemctl --user restart isled.service ||
        echo "Не удалось запустить isled. Подробности: journalctl --user -u isled."
else
    # An isled started by D-Bus would go on running the old version from its replaced file: stopped, it
    # starts anew as the island calls it again (within seconds; see the extension's service check).
    pkill -u "$(id -u)" -x isled 2>/dev/null || true
fi

# The voice assistant set up with an older Isle used Python (up to 3 GB): moved to isle-whisper,
# with the model chosen then, and the old setup deleted. Offline, it stays for isle-setup-voice.
if [ "$WHISPER" = 1 ] && { [ -d "$DATA/isle/voice-venv" ] || [ -f "$DATA/isle/isle-whisper.py" ]; }; then
    step "Обновление распознавания речи"
    "$BINDIR/isle-setup-voice" --remove-old </dev/null ||
        echo "Обновление не завершилось. Выполните isle-setup-voice позже."
fi

# A running GNOME Shell on Wayland does not know a new extension until the
# next login, so add it to the enabled list directly when enabling fails.
if ! gnome-extensions enable "$UUID" 2>/dev/null; then
    # On the disabled list (turned off before an uninstall), it would stay off whatever the enabled one says.
    current=$(gsettings get org.gnome.shell disabled-extensions)
    updated=$(printf '%s' "$current" | sed -e "s/, '$UUID'//" -e "s/'$UUID', //" -e "s/\['$UUID'\]/@as []/")
    [ "$updated" = "$current" ] || gsettings set org.gnome.shell disabled-extensions "$updated"
    current=$(gsettings get org.gnome.shell enabled-extensions)
    case "$current" in
        *"'$UUID'"*) ;;
        "@as []") gsettings set org.gnome.shell enabled-extensions "['$UUID']" ;;
        *) gsettings set org.gnome.shell enabled-extensions "${current%]}, '$UUID']" ;;
    esac
fi

# Respect the user's global choice in the Extensions app.
if [ "$(gsettings get org.gnome.shell disable-user-extensions 2>/dev/null)" = "true" ]; then
    echo "В GNOME выключены пользовательские расширения. Чтобы запустить Isle8, включите их в приложении «Расширения»."
fi

# Other extensions are never changed; ones that fight with the island get a recommendation.
ENABLED="$(gsettings get org.gnome.shell enabled-extensions 2>/dev/null || true)"
# Whether another extension is installed (for the user or system-wide) and turned on.
extension_on() {
    case "$ENABLED" in *"'$1'"*) ;; *) return 1 ;; esac
    [ -d "$DATA/gnome-shell/extensions/$1" ] || [ -d "/usr/share/gnome-shell/extensions/$1" ]
}
RECOMMEND=()
BLUR="blur-my-shell@aunetx"
if extension_on "$BLUR"; then
    # Its settings schema: in its own folder, else among the system's.
    schema=()
    blur_command="gsettings"
    for dir in "$DATA/gnome-shell/extensions/$BLUR/schemas" "/usr/share/gnome-shell/extensions/$BLUR/schemas"; do
        if [ -f "$dir/gschemas.compiled" ]; then
            schema=(--schemadir "$dir")
            blur_command="gsettings --schemadir $(printf '%q' "$dir")"
            break
        fi
    done
    # Blur my Shell's top bar blur also darkens it, and the glass bar has no colour of its own.
    if [ "$(gsettings "${schema[@]}" get org.gnome.shell.extensions.blur-my-shell.panel blur 2>/dev/null)" = true ]; then
        RECOMMEND+=("Blur my Shell затемняет панель за Isle8. Чтобы убрать это размытие, выключите Blur my Shell → Panel → Blur или выполните: $blur_command set org.gnome.shell.extensions.blur-my-shell.panel blur false")
    fi
fi
for uuid in dynamic-island@bjagetic hidetopbar@mathieu.bidon.ca; do
    if extension_on "$uuid"; then
        RECOMMEND+=("$uuid может перекрывать Isle8. Его можно выключить в приложении «Расширения» или командой gnome-extensions disable $uuid")
    fi
done
if [ "${#RECOMMEND[@]}" -gt 0 ]; then
    step "Совместимость расширений"
    printf -- '- %s\n' "${RECOMMEND[@]}"
fi
if [ -d "/usr/share/gnome-shell/extensions/$UUID" ]; then
    echo "В системе также установлен пакет Isle. В вашем сеансе приоритет имеет копия из домашней папки."
fi

if [ "$FIRST" = 1 ]; then
    step "Isle8 $VERSION установлен"
else
    step "Isle8 обновлён до $VERSION"
fi
SHELL_VERSION="$(gnome-shell --version 2>/dev/null | grep -oE '[0-9]+' | head -n1 || true)"
# Only an X11 session of GNOME 48 or older restarts the shell in place; Wayland needs a new login.
if [ "${XDG_SESSION_TYPE:-}" = "x11" ] && [ -n "$SHELL_VERSION" ] && [ "$SHELL_VERSION" -le 48 ]; then
    echo "Чтобы перезапустить GNOME Shell, нажмите Alt+F2, введите r и нажмите Enter."
else
    echo "Выйдите из сеанса и войдите снова, чтобы GNOME Shell загрузил расширение."
fi
# Some systems put ~/.local/bin on the PATH only once it exists, at the next login; others never.
case ":$PATH:" in
    *":$BINDIR:"*) ;;
    *) echo "Папка $BINDIR отсутствует в PATH. Используйте полные пути: $BINDIR/isled --doctor и $BINDIR/isle-setup-voice." ;;
esac
