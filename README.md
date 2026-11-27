# ZloyJS

ИИ-исследователь страниц — userscript для Tampermonkey/Violentmonkey. Работает на любом сайте: CSP и CORS страницы не мешают (запросы идут через `GM_xmlhttpRequest`).

## Что умеет

- **Чат с AI** — OpenAI-совместимый API (OpenAI, DeepSeek, OpenRouter, Anthropic-совместимые прокси, Ollama на localhost).
- **Инструменты агента** — ИИ сам исследует страницу: выполнение JS (`run_js`), запросы к DOM (`query_dom`), повтор сетевых запросов (`replay_request`) и др.
- **Вкладка «Находки»** — артефакты, которые ИИ сохраняет в ходе исследования (`save_finding`, `save_snippet`): данные, токены, API, уязвимости, готовые сниппеты кода с копированием/скачиванием.
- Работает на SPA-сайтах (панель переживает подмену body), история чата восстанавливается после обрывов.

## Установка

1. Установи [Tampermonkey](https://www.tampermonkey.net/) (или Violentmonkey).
2. Создай новый скрипт и вставь содержимое `zloyjs.user.js` (или установи из raw-ссылки репозитория).
3. Открой любой сайт — в правом верхнем углу появится иконка ⚗ (или пункт меню «ZloyJS: показать/скрыть»). Хоткей: **Ctrl+Shift+S**.

## Настройка

Кнопка ⚗ → ⚙:

- **Base URL** — адрес OpenAI-совместимого API (например `https://api.openai.com/v1`, `https://api.deepseek.com/v1`, `http://localhost:11434/v1` для Ollama).
- **Ключ** — API-ключ (для Ollama можно любой).
- **Модель** — имя модели.

Ключ хранится локально в `GM_setValue`, никуда кроме выбранного API не отправляется.

## Структура

- `zloyjs.user.js` — сам скрипт.
- `CHANGELOG.md` — журнал изменений.
- `legacy/` — старые версии (bookmarklet-версия SuperMixer, Cloudflare Worker с Telegram-интеграцией).

## Лицензия

MIT — см. [LICENSE](LICENSE).
