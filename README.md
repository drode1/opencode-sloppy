# opencode-sloppy

> **Disclaimer.** This is an independent plugin. It is not affiliated with, endorsed by or maintained by the OpenCode project or Anomaly.
>
> **Дисклеймер.** Это независимый плагин. Он не связан с проектом OpenCode и компанией Anomaly, не одобрен и не поддерживается ими.

[English](#english) · [Русский](#русский)

## English

A server plugin for OpenCode V2. For existing files it offers the Sloppy edit format inside the built-in `patch` and `edit` tools. OpenCode picks the tool for the model. In Code Mode pass the text below to `tools.patch(text)` or `tools.edit(text)`. A direct call takes `{ "input": "..." }` for `edit` and `{ "patchText": "..." }` for `patch`.

```text
@@:open src/config.ts
@@:find
  timeout: 3000,
@@:rep
  timeout: 5000,
```

- `@@:rep` replaces one match; `@@:repn` replaces all matches (word boundaries for identifiers).
- `@@:before` and `@@:after` insert text next to a unique fragment.
- A `…` line in the search spans a gap and carries it into the replacement.
- `@@:find 42` or `@@:find 40-60` picks a match by line numbers from a `read` in the same session; `@@:preview` as the first line shows the diff without writing.
- `@@:symbol Name` or `Class::method` targets a declaration; `@@:rename` needs `opencode-mason` loaded before Sloppy (LSP `references`).
- Create, delete and move files with the standard `*** Begin Patch` … `*** End Patch` in a separate call.

The original Rust engine from [OMP](https://github.com/can1357/oh-my-pi/tree/main/crates/edit/src/modes/sloppy) ships through `@oh-my-pi/pi-natives` 19.6.1; no separate OMP process is needed. A batch is checked operation by operation on the source text and is rejected as a whole before writing on any conflict.

### Install

```json
{
  "package": "git+https://github.com/drode1/opencode-sloppy.git#vX.Y.Z",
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

### Options

- `patch`, `edit`: turn each adapter on or off.
- `preferEditOverWrite`: changes the `write` hint while `edit` is on.
- `legacyCompatibility`: accepts old `edit` objects without turning exact search into fuzzy search.
- `diagnostics`: `compact` (900 characters) or `full` (4000).
- `profile`: `auto`, `compact`, `standard`, `guided`, `native` or `legacy` (adapters and stats off).
- `nativeFallback`: lets `auto` recommend the native syntax when real usage shows it works better.
- `metrics`: local numeric aggregates only (tasks, successes, calls, errors, bytes, tokens); no texts or paths.

To roll back, remove the `opencode-sloppy` entry from `plugins`.

### Checks

```sh
npm ci
npm run check
bun scripts/bench.ts
```

### License

MIT, see [LICENSE](LICENSE).

## Русский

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
- `@@:find 42` или `@@:find 40-60` выбирает совпадение по номерам строк из `read` в той же сессии; `@@:preview` первой строкой показывает diff без записи.
- `@@:symbol Имя` или `Класс::метод` указывает на объявление; для `@@:rename` подключите `opencode-mason` перед Sloppy (LSP `references`).
- Создание, удаление и перенос файлов — штатным `*** Begin Patch` … `*** End Patch` отдельным вызовом.

Оригинальный Rust-движок [OMP](https://github.com/can1357/oh-my-pi/tree/main/crates/edit/src/modes/sloppy) поставляется через `@oh-my-pi/pi-natives` 19.6.1, отдельный процесс OMP не нужен. Пакет проверяется по операциям на исходном тексте и при любом конфликте отклоняется целиком до записи.

### Установка

```json
{
  "package": "git+https://github.com/drode1/opencode-sloppy.git#vX.Y.Z",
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

### Настройки

- `patch`, `edit` — независимо включают адаптеры.
- `preferEditOverWrite` — меняет подсказку `write` при включённом `edit`.
- `legacyCompatibility` — принимает старые объекты `edit` без превращения точного поиска в нечёткий.
- `diagnostics` — `compact` (900 символов) или `full` (4000).
- `profile` — `auto`, `compact`, `standard`, `guided`, `native` или `legacy` (адаптеры и статистика выключены).
- `nativeFallback` — разрешает `auto` рекомендовать штатный синтаксис, если по реальным вызовам он работает лучше.
- `metrics` — только локальные числовые агрегаты (задачи, успехи, вызовы, ошибки, байты, токены), без текстов и путей.

Для отката удалите запись `opencode-sloppy` из `plugins`.

### Проверки

```sh
npm ci
npm run check
bun scripts/bench.ts
```

### Лицензия

MIT, см. [LICENSE](LICENSE).

## Screenshots / Скриншоты

![Чтение demo/config.ts, патч Sloppy и повторное чтение с timeout: 5000](docs/screenshots/sloppy-patch.png)
