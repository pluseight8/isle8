# Участие в разработке Isle8

Пользовательские сообщения, справку и документацию пишите по-русски. В интерфейсе используйте системные символические значки, краткие названия действий и элементы Libadwaita в окне настроек. При изменении поведения обновляйте описание и проверяйте работу с клавиатурой, при увеличенном тексте и в обеих цветовых схемах. [GNOME Human Interface Guidelines](https://developer.gnome.org/hig/)

## Сборка и проверки

[Установка зависимостей и запуск](docs/install.md)

~~~sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm ci --ignore-scripts
npm run lint
node --experimental-default-type=module --test tests/extension/*.test.js
glib-compile-schemas --strict --dry-run gnome-extension/schemas
gjs -m tests/extension/format.gjs.js
gjs -m tests/extension/downloads.gjs.js
gjs -m tests/extension/bot.gjs.js
~~~

Расширение выполняется в GNOME Shell, а окно настроек — в отдельном процессе GJS и использует GTK 4 и Libadwaita. Общая логика и пользовательские данные хранятся в фоновой службе `isled`, которая предоставляет интерфейсы D-Bus. Воспроизводить изменения интерфейса удобно в отдельном сеансе GNOME. [Поведение интерфейса](docs/product-spec.md)

Описывайте одну задачу на запрос на слияние. Для изменений интерфейса приложите изображение и укажите версии GNOME, которыми пользовались. Проблемы безопасности обсуждайте приватно. [Политика безопасности](SECURITY.md)

## Подготовка выпуска

Версии в `Cargo.toml`, `Cargo.lock` и `gnome-extension/metadata.json` должны совпадать. Добавьте раздел с этой версией в журнал изменений. Для локальной сборки используйте `scripts/package.sh`, для получения DEB и RPM — `scripts/package-system.sh <архив>`. GitHub Actions собирает пакеты из тега формата `v1.2.3`, прикладывает SHA-256 и сведения о происхождении сборки.
