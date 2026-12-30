# opencode-sloppy

<p align="center">
  <a href="README.md">English</a> |
  <a href="README_RU.md">Русский</a>
</p>

> **Дисклеймер.** Это независимый плагин. Он не связан с проектом OpenCode и компанией Anomaly, не одобрен и не поддерживается ими.

Серверный плагин OpenCode V2. Для существующих файлов предлагает формат правок Sloppy в штатных инструментах `patch` и `edit`. OpenCode выбирает инструмент для модели. В Code Mode передайте текст ниже в `tools.patch(text)` или `tools.edit(text)`. Прямой вызов принимает `{ "input": "..." }` для `edit` и `{ "patchText": "..." }` для `patch`.

```text
@@:open src/config.ts
@@:find
  timeout: 3000,
@@:rep
  timeout: 5000,
```

- `@@:rep` заменяет одно совпадение, `@@:repn` — все совпадения (для идентификаторов учитываются границы слова).
- `@@:before` и `@@:after` вставляют текст около уникального фрагмента.
- Строка `…` в поиске захватывает промежуток и переносит его в замену.
- `@@:find 42` или `@@:find 40-60` выбирает совпадение по номерам строк из `read` в той же сессии. После записи для координат и коротких переименований нужно перечитать файл. В одном пакете используйте один репозиторий. `@@:preview` первой строкой показывает diff без записи.
- `@@:symbol Имя` или `Класс::метод` указывает на объявление; для `@@:rename` подключите `opencode-mason` перед Sloppy (LSP `references`).
- Создание, удаление и перенос файлов — штатным `*** Begin Patch` … `*** End Patch` отдельным вызовом.

Планировщик Sloppy работает в упакованном Rust-sidecar через построчный v1 stdio RPC. TypeScript-адаптер сохраняет хуки OpenCode, permissions, snapshots, запись, сериализацию LSP и регистрацию инструментов; планирование, проверки конфликтов, rebase, синтаксические защиты и structural edits выполняются в Rust. При конфликте пакет целиком отклоняется до записи.

## Архитектура runtime

Пакет содержит платформенный Rust-sidecar в `dist/sidecar/<platform>-<arch>`. `npm run check` собирает его, запускает end-to-end smoke-тест пакета и проверяет состав пакета. UI и регистрация инструментов остаются в host-адаптере.

## Установка

```json
{
  "package": "git+ssh://git@github.com/drode1/opencode-sloppy.git#vX.Y.Z",
  "options": {
    "patch": true,
    "edit": true,
    "preferEditOverWrite": true,
    "legacyCompatibility": true,
    "diagnostics": "compact",
    "profile": "auto",
    "nativeFallback": true,
    "metrics": true
  }
}
```

Установка и обновление загружают плагин по Git SSH; чтобы выбрать выпуск, меняйте только тег `#vX.Y.Z` в той же записи `package`.

## Настройки

- `patch`, `edit` — независимо включают адаптеры.
- `preferEditOverWrite` — меняет подсказку `write` при включённом `edit`.
- `legacyCompatibility` — принимает старые объекты `edit` без превращения точного поиска в нечёткий.
- `diagnostics` — `compact` (900 символов) или `full` (4000).
- `profile` — `auto`, `compact`, `standard`, `guided`, `native` или `legacy` (адаптеры и статистика выключены).
- `nativeFallback` — разрешает `auto` рекомендовать штатный синтаксис, если по реальным вызовам он работает лучше.
- `metrics` — локально хранит выбранный автоматический профиль между перезапусками по хешу сессии, модели и режима, а также числовые агрегаты (задачи, успехи, вызовы, ошибки, байты, токены), без текстов и путей.

Для отката смените тег `#vX.Y.Z` в той же записи `package` на предыдущий выпуск, например `git+ssh://git@github.com/drode1/opencode-sloppy.git#v1.1.8`. OpenCode переустановит эту версию; запись `opencode-sloppy` в `plugins` оставьте.

## Проверки

```sh
npm ci
npm run check
bun scripts/bench.ts
```

## Лицензия

MIT, см. [LICENSE](LICENSE).

## Скриншоты

![OpenCode Desktop с демо-данными: патч Sloppy меняет timeout в demo/config.ts с 3000 на 5000, чтение до и после](docs/screenshots/sloppy-patch.png)
