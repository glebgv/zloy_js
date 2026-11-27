// ==UserScript==
// @name         ZloyJS
// @namespace    supermixer
// @version      2.6
// @description  ИИ-исследователь страниц: чат с OpenAI-совместимым API, инструменты (JS, DOM, сеть), вкладка «Находки». Работает на любом сайте, CSP не мешает.
// @author       Чебупель комнатный
// @match        *://*/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @grant        GM_cookie
// @grant        unsafeWindow
// @connect      api.openai.com
// @connect      api.deepseek.com
// @connect      openrouter.ai
// @connect      api.anthropic.com
// @connect      localhost
// @connect      127.0.0.1
// @connect      *
// ==/UserScript==

/* ==========================================================================
 * ZloyJS — userscript-версия.
 *
 * Панель: иконка ⚗ в правом верхнем углу или пункт меню Tampermonkey
 * «ZloyJS: показать/скрыть». Хоткей: Ctrl+Shift+S.
 *
 * Вкладки:
 *   AI       — чат с моделью; ИИ сам исследует страницу (JS, DOM, сеть, replay).
 *   Находки  — артефакты, которые ИИ сохраняет (save_finding) + свои.
 *   Инджекты — CSS/HTML/JS-инжекты с автоприменением на странице.
 *   Логи     — только при включённой отладке (⚙ → «Отладка»).
 *
 * Запросы к API идут через GM_xmlhttpRequest — CSP и CORS страницы
 * не действуют. Настройки (⚙): Base URL / ключ / модель.
 * Кружок ⚗ можно перетащить ПКМ — позиция запоминается для всех сайтов.
 * ========================================================================== */
(() => {
  'use strict';

  /* ------------------------------------------------------------------ utils */

  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

  function shortStr(s, n = 120) {
    s = String(s);
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  function safeClone(obj, depth = 0, seen = new WeakSet()) {
    if (depth > 6) return '[depth]';
    if (obj === null || typeof obj === 'string' || typeof obj === 'number' ||
        typeof obj === 'boolean' || typeof obj === 'undefined') return obj;
    try {
      if (typeof obj === 'object' && seen.has(obj)) return '[circular]';
      if (typeof obj === 'object') seen.add(obj);
      if (Array.isArray(obj)) return obj.slice(0, 200).map(v => safeClone(v, depth + 1, seen));
      if (typeof obj === 'function') return '[fn ' + (obj.name || 'anon') + ']';
      if (typeof obj === 'object') {
        if (obj instanceof Element) return '[Element ' + (obj.tagName || '?') + ']';
        if (obj instanceof Window) return '[Window]';
        const out = {};
        let i = 0;
        for (const k of Object.keys(obj)) {
          if (i++ > 100) { out['…'] = '[truncated]'; break; }
          out[k] = safeClone(obj[k], depth + 1, seen);
        }
        return out;
      }
      return String(obj);
    } catch (e) { return '[unserializable]'; }
  }

  function tryJSON(text) {
    try { return JSON.parse(text); } catch (e) { return null; }
  }

  // Гонка promise против таймаута. Возвращает {ok, value} чтобы отличать таймаут от ошибки.
  function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve({
      ok: false, timeout: true, label: label || 'операция'
    }), ms); });
    return Promise.race([
      Promise.resolve(promise).then(value => ({ ok: true, value })),
      timeout
    ]).finally(() => clearTimeout(timer));
  }

  // Глобальный флаг прерывания инструментов (кнопка Stop)
  let toolAborted = false;
  function abortTools() { toolAborted = true; setAttr(SMX_ABORT_ATTR, '1'); }

  /* --------------------------------------------- прерываемая среда исполнения */
  // Дедлайн инструмента: 0 = нет дедлайна (постоянные инжекты пользователя).
  // Состояние хранится в data-атрибутах <html>: песочница Tampermonkey и контекст
  // страницы (window.eval / inline <script>) видят их одинаково — window-объекты у них разные.
  let toolDeadline = 0;
  const SMX_ABORT_ATTR = 'data-smx-abort';
  const SMX_DEADLINE_ATTR = 'data-smx-deadline';
  // Guard вызывается из инструментированного кода ИИ на каждой итерации циклов.
  // Синхронный бесконечный цикл теперь умирает на следующей итерации по Stop/дедлайну,
  // а не замораживает вкладку навсегда.
  const GUARD_SRC =
    'window.__smxGuard=window.__smxGuard||function(){' +
    'var d=document.documentElement;' +
    'if(d.getAttribute("' + SMX_ABORT_ATTR + '")==="1")throw "__SMX_ABORT__";' +
    'var dl=+d.getAttribute("' + SMX_DEADLINE_ATTR + '")||0;' +
    'if(dl&&Date.now()>dl)throw "__SMX_DEADLINE__";};';
  function setAttr(name, val) {
    try { document.documentElement.setAttribute(name, val); } catch (e) { /* ignore */ }
  }
  function beginToolWindow(ms) { toolDeadline = Date.now() + (ms || 25000); setAttr(SMX_DEADLINE_ATTR, String(toolDeadline)); }
  function endToolWindow() { toolDeadline = 0; setAttr(SMX_DEADLINE_ATTR, '0'); }
  // Разбор исключения из eval-кода: прерывание или обычная ошибка
  function abortOrError(e, label) {
    const s = String(e && e.message || e);
    if (toolAborted || s === '__SMX_ABORT__') { dbg('warn', label + ': прервано (guard/Stop)'); return { aborted: true, error: 'прервано пользователем' }; }
    if (s === '__SMX_DEADLINE__') { dbg('warn', label + ': убит по дедлайну (цикл не завершился)'); return { error: label + ': код убит по дедлайну — вероятно, слишком тяжёлый/бесконечный цикл' }; }
    dbg('error', label + ' упал: ' + s.slice(0, 400));
    return { error: (label + ': ' + s).slice(0, 400) + (s.length > 400 ? '…' : '') };
  }

  // Вставка __smxGuard(); в начало тел for/while/do (один уровень вложенных скобок в заголовке).
  // После трансформации — синтаксическая проверка; при ошибке фолбэк на исходник (с логом).
  function instrumentCode(code) {
    if (typeof code !== 'string' || !code) return '';
    try {
      const out = code.replace(
        /(\b(?:for|while)\s*\((?:[^()]|\([^()]*\))*\)\s*\{|\bdo\s*\{)/g,
        '$1__smxGuard();'
      );
      if (out === code) return code; // циклов нет — отдаём как есть
      new Function('return (async()=>{' + out + '})'); // синтакс-проверка без исполнения (async — чтобы пропускать await)
      return out;
    } catch (e) {
      dbg('warn', 'instrumentCode: фолбэк без guard (' + String(e && e.message || e).slice(0, 120) + ')');
      return code;
    }
  }

  /* ------------------------------------------------------------- отладочные логи */
  const LOGS_LIMIT = 500;
  const LOGS_KEY = 'supermixer_dbglog';
  let dbgLog = [];
  // отладка опциональна (⚙ → «Отладка»): без неё dbg() не пишет ничего.
  // Кеш читаем лениво: aiCfg объявлен ниже, а dbg нужен раньше.
  let dbgEnabled = null;
  function isDebugEnabled() {
    if (dbgEnabled == null) {
      try { dbgEnabled = !!JSON.parse(GM_getValue('supermixer_ai_cfg', '{}') || '{}').debug; }
      catch (e) { dbgEnabled = false; }
    }
    return dbgEnabled;
  }
  let renderLogs = null; // пересборка вкладки «Логи», если открыта
  let logSaveTimer = null;
  let logsRenderTimer = null;
  if (isDebugEnabled()) { try { const stored = JSON.parse(GM_getValue(LOGS_KEY, '[]') || '[]'); dbgLog = Array.isArray(stored) ? stored : []; } catch (e) { dbgLog = []; } }
  function dbg(type, text, data) {
    if (!isDebugEnabled()) return;
    if (!Array.isArray(dbgLog)) dbgLog = [];
    let d = '';
    if (data != null) {
      d = typeof data === 'string' ? data.slice(0, 4000) : (() => { try { return JSON.stringify(safeClone(data)).slice(0, 4000); } catch (e) { return '[unserializable]'; } })();
    }
    dbgLog.push({ t: Date.now(), type, text: String(text).slice(0, 500), data: d });
    if (dbgLog.length > LOGS_LIMIT) dbgLog.splice(0, dbgLog.length - LOGS_LIMIT);
    // renderLogs делает ПОЛНЫЙ ребилд 500 строк DOM; при интенсивном логировании
    // (health-сэмплер, каждый tool) это постоянные перерисовки. Throttle 250мс.
    if (activeTab === 'logs' && renderLogs) {
      if (!logsRenderTimer) {
        logsRenderTimer = setTimeout(() => {
          logsRenderTimer = null;
          try { if (activeTab === 'logs' && renderLogs) renderLogs(); } catch (e) { /* ignore */ }
        }, 250);
      }
    }
    if (!logSaveTimer) {
      logSaveTimer = setTimeout(() => {
        logSaveTimer = null;
        try { GM_setValue(LOGS_KEY, JSON.stringify(dbgLog.slice(-50))); } catch (e) { /* квота */ }
      }, 2000);
    }
  }
  function clearDbgLog() {
    dbgLog.length = 0;
    try { GM_setValue(LOGS_KEY, '[]'); } catch (e) { /* ignore */ }
    if (renderLogs) renderLogs();
  }

  function selOf(el) {
    if (!el || !el.tagName) return '?';
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    else if (el.className && typeof el.className === 'string')
      s += '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.');
    return s;
  }

  function copyText(text) {
    return navigator.clipboard.writeText(text).then(
      () => toast('Скопировано'),
      () => {
        const ta = document.createElement('textarea');
        ta.value = text; document.body.appendChild(ta);
        ta.select(); document.execCommand('copy'); ta.remove();
        toast('Скопировано (fallback)');
      }
    );
  }

  function download(name, text) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  /* ----------------------------------------------------------------- state */

  const NET_LIMIT = 200;
  const NET_BODY_LIMIT = 32000; // 32 КБ на ответ — дальше агент может перечитать через replay_request

  function truncateBody(text) {
    text = String(text || '');
    if (text.length > NET_BODY_LIMIT)
      return text.slice(0, NET_BODY_LIMIT) + '\n…[truncated ' + (text.length - NET_BODY_LIMIT) + ' chars]';
    return text;
  }

  // персистентность: netLog/findings переживают перезагрузку и переходы
  const PERSIST_NET = 'supermixer_netlog';
  const PERSIST_FIND = 'supermixer_findings';
  const PERSIST_CHAT = 'supermixer_chat';

  function loadPersist(key, fallback) {
    try {
      const v = JSON.parse(GM_getValue(key, null) || 'null');
      if (v == null || (Array.isArray(fallback) && !Array.isArray(v))) return fallback;
      return v;
    } catch (e) { return fallback; }
  }
  const netLog = loadPersist(PERSIST_NET, []);
  const findings = loadPersist(PERSIST_FIND, []);
  // Храним тела отдельно и лениво: persist пишет только netLog-метаданные;
  // полные тела держим в памяти, на диск — только по явно «ценным» (API/JSON) записям
  let persistTimer = null;
  let persistFirstAt = 0; // когда накопился первый несохранённый вызов (анти-голодание)
  /* Персист с dirty-ключами и merge: скрипт живёт в каждой вкладке браузера,
   * и все вкладки пишут в один GM-стор. Без merge любая stale-вкладка
   * перезаписывала находки/чат своим старым снимком (last-writer-wins).
   * Теперь: пишем только изменённые ключи; findings/netLog сливаем (union);
   * чат защищён счётчиком версий.
   */
  const dirty = { net: false, find: false, chat: false };

  function persistNetNow() {
    try {
      const slimNet = netLog.slice(-NET_LIMIT).map(e => {
        const o = {
          kind: e.kind, url: e.url, method: e.method, status: e.status, ts: e.ts,
          responseBody: (typeof e.responseBody === 'string' &&
            e.responseBody.length <= 16384 &&
            e.responseBody[0] !== '[' /* пропускаем skipped-маркеры */)
            ? e.responseBody : undefined
        };
        if (e.reqHeaders && typeof e.reqHeaders === 'object')
          o.reqHeaders = JSON.parse(JSON.stringify(e.reqHeaders, (k, v) =>
            typeof v === 'string' ? v.slice(0, 500) : v));
        if (typeof e.reqBody === 'string' && e.reqBody && e.reqBody.length <= 16384)
          o.reqBody = e.reqBody;
        return o;
      });
      // merge по ключу kind+method+url+ts: не затираем записи других вкладок.
      // compare-and-set: между нашим чтением и записью другая вкладка могла
      // успеть дописать — перечитываем и сливаем заново (до 3 попыток).
      const keyOf = (e) => e.kind + '|' + e.method + '|' + e.url + '|' + e.ts;
      let merged = null, serialized = null;
      let written = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        const storedRaw = String(GM_getValue(PERSIST_NET, '[]') || '[]');
        const stored = loadPersist(PERSIST_NET, []);
        const byKey = new Map();
        stored.forEach(e => byKey.set(keyOf(e), e));
        slimNet.forEach(e => byKey.set(keyOf(e), e)); // наши новее/те же
        merged = Array.from(byKey.values())
          .sort((a, b) => (a.ts || 0) - (b.ts || 0)).slice(-NET_LIMIT);
        serialized = JSON.stringify(merged);
        // если стор не менялся с чтения — пишем; иначе конкурент победил — retry
        if (String(GM_getValue(PERSIST_NET, '[]') || '[]') === storedRaw) {
          GM_setValue(PERSIST_NET, serialized);
          written = true;
          break;
        }
      }
      // CAS-голодание: конкурент постоянно писал 3 попытки подряд — НЕ сбрасываем
      // dirty: следующий pushNet/persistState попробует снова (netLog в памяти
      // удержит записи до победы). Иначе локальные записи терялись бы навсегда.
      if (written) dirty.net = false;
    } catch (e) { /* квота — игнорируем */ }
  }

  function persistFindNow() {
    try {
      // union по id: пустой/старый локальный список не может затереть чужие находки
      const stored = loadPersist(PERSIST_FIND, []);
      const byId = new Map();
      const tsOf = (f) => Date.parse(f.ts) || 0;
      stored.forEach(f => byId.set(f.id, f));
      findings.forEach(f => {
        const prev = byId.get(f.id);
        if (!prev || tsOf(f) >= tsOf(prev)) byId.set(f.id, f);
      });
      const merged = Array.from(byId.values())
        .sort((a, b) => tsOf(a) - tsOf(b)).slice(-FINDINGS_LIMIT);
      findings.length = 0;
      merged.forEach(f => findings.push(f)); // в памяти тоже полный union
      GM_setValue(PERSIST_FIND, JSON.stringify(merged));
      dirty.find = false;
      if (findingsBadge) findingsBadge.textContent = findings.length;
    } catch (e) { /* квота — игнорируем */ }
  }

  let chatVer = 0; // версия чата этой вкладки; растёт на каждый пуш в aiHistory
  let chatRestored = false; // restoreChat должен отработать один раз (init)
  function persistChatNow(emergency) {
    try {
      // Гонка вкладок: во время раунда (aiBusy) наша локальная копия устарела
      // относительно вкладок, успевших дописать. Обычный персист занятая вкладка
      // откладывает (dirty.chat остаётся, finally цикла вызовет persistNow).
      //
      // emergency=true — страница сейчас умрёт (pagehide/navigate/submit):
      // skip здесь означал бы ПОЛНУЮ потерю раунда и вопроса пользователя.
      // Пишем last-writer-wins с бампом версии — потеря чужих сообщений
      // при закрытии вкладки меньше зла, чем потеря своего живого раунда.
      if (aiBusy && !emergency) { return; }
      let ver = chatVer;
      if (emergency) {
        const storedVer = Number(GM_getValue(PERSIST_CHAT + '_ver', 0)) || 0;
        if (storedVer >= ver) ver = storedVer + 1; // бамп поверх чужой версии
        chatVer = ver;
      } else {
        const storedVer = Number(GM_getValue(PERSIST_CHAT + '_ver', 0)) || 0;
        if (storedVer > chatVer) { dirty.chat = false; return; } // чужая запись новее — не трогаем
      }
      const tail = aiHistory.slice(0, 1).concat(aiHistory.slice(1).slice(-59));
      GM_setValue(PERSIST_CHAT, JSON.stringify(tail.map(m => {
        const clean = { role: m.role, tool_call_id: m.tool_call_id };
        if (typeof m.content === 'string') clean.content = m.content.slice(0, 8000);
        else if (m.content) clean.content = m.content;
        if (m.tool_calls) clean.tool_calls = m.tool_calls;
        // экстренная запись посреди раунда: tool_calls без ответов сломали бы
        // следующий aiRequest (400). Восстановление чинит хвосты только при загрузке —
        // допишем заглушку прямо здесь.
        if (emergency && m.tool_calls && m.tool_calls.length) {
          clean.content = clean.content || '';
          clean.tool_calls = undefined;
        }
        return clean;
      })));
      GM_setValue(PERSIST_CHAT + '_ver', String(ver));
      dirty.chat = false;
    } catch (e) { /* квота — игнорируем */ }
  }

  function doPersist(emergency) {
    if (dirty.net) persistNetNow();
    if (dirty.find) persistFindNow();
    if (dirty.chat) persistChatNow(emergency);
  }
  function persistState() {
    const now = Date.now();
    if (!persistTimer) persistFirstAt = now;
    // maxWait 2с: при непрерывном трафике debounce не должен откладывать запись вечно
    const delay = (now - persistFirstAt >= 2000) ? 0 : 400;
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => { persistTimer = null; persistFirstAt = 0; doPersist(); }, delay);
  }
  // синхронный сброс: перезагрузка/закрытие вкладки убивает debounce-таймер,
  // и несохранённый прогресс терялся. pagehide ловит и F5, и закрытие, и navigate.
  // emergency=true: страница умирает — чат пишется даже посреди раунда (LWW).
  function persistNow(emergency) {
    clearTimeout(persistTimer);
    persistTimer = null;
    doPersist(emergency);
  }
  window.addEventListener('pagehide', () => persistNow(true));
  window.addEventListener('beforeunload', () => persistNow(true));
  function restoreChat() {
    const saved = loadPersist(PERSIST_CHAT, []);
    // подхватываем глобальную версию чата, чтобы не затереть чужую запись своей
    chatVer = Number(GM_getValue(PERSIST_CHAT + '_ver', 0)) || 0;
    if (saved.length) {
      // чиним висячие хвосты после обрыва (перезагрузка посреди раунда):
      // незавершённый assistant c tool_calls и осиротевшие tool-сообщения выпадут — иначе API вернёт 400
      let repaired = false;
      const idsWithCall = new Set();
      saved.forEach(m => {
        if (m.role === 'assistant' && m.tool_calls)
          m.tool_calls.forEach(tc => idsWithCall.add(tc.id));
      });
      const cleaned = saved.filter(m => {
        if (m.role === 'tool') {
          if (!idsWithCall.has(m.tool_call_id)) { repaired = true; return false; }
          return true;
        }
        if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length) {
          const afterIdx = saved.indexOf(m);
          const ok = m.tool_calls.every(tc => saved.slice(afterIdx + 1).some(t => t.role === 'tool' && t.tool_call_id === tc.id));
          if (!ok) { repaired = true; return false; }
        }
        return true;
      });
      // убрать ошибку-хвост если она последняя — не парализуем новый вопрос
      aiHistory.length = 0;
      cleaned.forEach(m => aiHistory.push(m));
      if (repaired) aiHistory.push({ role: 'error', content: '[история восстановлена после обрыва: незавершённый раунд отброшен]' });
      chatVer++; dirty.chat = true;
      return true;
    }
    return false;
  }
  function clearPersisted() {
    [PERSIST_NET, PERSIST_FIND, PERSIST_CHAT].forEach(k => GM_setValue(k, '[]'));
  }

  let netBadge, findingsBadge, root;

  function pushNet(entry) {
    // память: 200 записей × тела — до ~10МБ на вкладку. Лимит для ВСЕХ тел —
    // 8КБ в памяти (в т.ч. JSON: полный текст агент перечитает через replay_request);
    // 32КБ truncateBody в хуке оставлял JSON целиком.
    if (typeof entry.responseBody === 'string' && entry.responseBody.length > 8192)
      entry.responseBody = entry.responseBody.slice(0, 8192) +
        '\n…[in-memory truncated ' + entry.responseBody.length + ' chars — полный текст через replay_request]';
    netLog.push(entry);
    if (netLog.length > NET_LIMIT) {
      const dropped = netLog.shift();
      if (dropped) try { delete dropped.__parsed; } catch (e) { /* ignore */ }
    }
    if (netBadge) netBadge.textContent = netLog.length;
    dirty.net = true;
    persistState();
  }

  let activeTab = 'ai';

  const HIST_KEEP = 60;      // сообщений (кроме system) держим в памяти/диске
  const FINDINGS_LIMIT = 500;

  // Обрезка истории в памяти: system-промпт + последние HIST_KEEP сообщений.
  // Режем только по безопасной границе: первое оставляемое сообщение не может быть
  // tool-ответом или начинать незавершённый tool-блок — иначе API вернёт 400.
  // Снимаем _el-ссылки на DOM — иначе оторванные узлы и их обработчики копятся (утечка).
  function trimHistory() {
    if (aiHistory.length <= HIST_KEEP + 1) return;
    const msgs = aiHistory.slice(1); // без system
    // желаемая точка реза: оставить HIST_KEEP последних
    let cut = msgs.length - HIST_KEEP;
    // tool-ответ не может быть первым оставшимся — отступаем за его assistant-родителя
    while (cut < msgs.length && msgs[cut] && msgs[cut].role === 'tool') cut--;
    // если в начале остатка assistant с tool_calls, но не все tool-ответы влезли — режем перед ним
    const first = msgs[cut];
    if (first && first.role === 'assistant' && first.tool_calls && first.tool_calls.length) {
      const needed = new Set(first.tool_calls.map(tc => tc.id));
      const have = new Set();
      for (let i = cut + 1; i < msgs.length; i++) {
        const m = msgs[i];
        if (m.role === 'tool' && m.tool_call_id) have.add(m.tool_call_id);
      }
      for (const id of needed) if (!have.has(id)) { cut++; break; } // блок неполный — выбрасываем
    }
    if (cut <= 0) return;
    for (let i = 0; i < cut; i++) {
      const m = msgs[i];
      if (m && m._el) m._el = null;
    }
    const keep = [aiHistory[0]].concat(msgs.slice(cut));
    aiHistory.length = 0;
    keep.forEach(m => aiHistory.push(m));
    chatVer++; dirty.chat = true; // содержимое то же, но версия растёт — безопасно
  }

  const FINDING_DATA_LIMIT = 64000; // 64 КБ на data одной находки — больше не сохраняем
  function addFinding(title, type, data, source) {
    let slim = data;
    try {
      const s = JSON.stringify(data);
      if (s && s.length > FINDING_DATA_LIMIT) {
        // не теряем находку целиком: режем по лимиту, помечаем обрезку
        if (typeof data === 'string') slim = data.slice(0, FINDING_DATA_LIMIT) + '\n…[truncated ' + (data.length - FINDING_DATA_LIMIT) + ' chars]';
        else {
          slim = safeClone(data);
          const walk = (o) => {
            if (!o || typeof o !== 'object') return;
            for (const k of Object.keys(o)) {
              if (typeof o[k] === 'string' && o[k].length > FINDING_DATA_LIMIT)
                o[k] = o[k].slice(0, FINDING_DATA_LIMIT) + '…[truncated]';
              else walk(o[k]);
            }
          };
          walk(slim);
          dbg('warn', 'save_finding: data обрезана до ' + FINDING_DATA_LIMIT + ' симв. (ориг. ' + s.length + ')');
        }
      }
    } catch (e) { slim = '[unserializable]'; }
    const f = { id: 'f' + Date.now() + Math.random().toString(36).slice(2, 5),
      title, type, data: slim, ts: new Date().toISOString(), source: source || 'ai' };
    findings.push(f);
    if (findings.length > FINDINGS_LIMIT) findings.shift();
    if (findingsBadge) findingsBadge.textContent = findings.length;
    persistFindNow(); // критичный сейв — синхронно, до любого возможного взрыва
    if (typeof renderFindings === 'function' && activeTab === 'findings') renderFindings();
    return f.id;
  }

  // Читает тело ответа через стрим с жёстким лимитом байт: не буферизует
  // гигантские/бесконечные (SSE/ndjson) ответы в память, лишнее cancel()-аем.
  // ВАЖНО: читаем из клона — оригинальный body остаётся сайту (иначе его
  // resp.json() падал на consumed body → retry-лавина).
  async function readBodyLimited(resp, limit) {
    let source = resp;
    try { source = resp.clone(); } catch (e) { /* недоступен clone — читаем оригинал */ }
    if (!source.body || !source.body.getReader) {
      const txt = await source.text();
      return txt.length > limit ? txt.slice(0, limit) : txt;
    }
    const reader = source.body.getReader();
    const decoder = new TextDecoder();
    let out = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
      if (out.length > limit) {
        try { reader.cancel(); } catch (e) { /* ignore */ }
        return out.slice(0, limit);
      }
    }
    return out + decoder.decode();
  }

  /* ---------------------------------------------------- network interception */

  function installNetHook() {
    if (window.__smxHooked) return;
    window.__smxHooked = true;

    const of = window.fetch;
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      let reqBody = init && init.body;
      if (typeof reqBody !== 'string') {
        try { reqBody = reqBody ? JSON.stringify(reqBody) : ''; }
        catch (e) { reqBody = '[unserializable body]'; }
      }
      const reqHeaders = {};
      try {
        const hh = (init && init.headers) || (input && input.headers);
        if (hh) {
          if (typeof hh.forEach === 'function') hh.forEach((v, k) => reqHeaders[k] = v);
          else Object.assign(reqHeaders, hh);
        }
      } catch (e) { /* ignore */ }
      return of.apply(this, arguments).then(async (resp) => {
        // тяжёлые ответы (медиа/бинарники/стримы) не читаем — главный убийца производительности
        const ctype = (resp.headers && resp.headers.get('content-type')) || '';
        if (/(audio|video|image|octet-stream|application\/pdf|stream)/i.test(ctype)) {
          pushNet({ kind: 'fetch', url, method, status: resp.status, reqHeaders, reqBody,
            responseBody: '[skipped: ' + ctype + ']', responseJSON: null, ts: Date.now() });
          return resp;
        }
        let bodyText = '';
        try {
          // не дублируем тело целиком: lengthKnown > 1МБ — пропускаем чтение
          const len = Number(resp.headers && resp.headers.get('content-length')) || 0;
          if (len > 1000000) bodyText = '[skipped: body ' + len + ' bytes]';
          else bodyText = truncateBody(await readBodyLimited(resp, NET_BODY_LIMIT));
        } catch (e) { bodyText = '[body unreadable]'; }
        pushNet({ kind: 'fetch', url, method, status: resp.status, reqHeaders, reqBody,
          responseBody: bodyText, ts: Date.now() }); // JSON парсится лениво: parsedJSON(e) при обращении
        return resp;
      });
    };

    const oo = XMLHttpRequest.prototype.open;
    const os = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__smx = { method: String(method || 'GET').toUpperCase(), url: String(url || '') };
      return oo.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function (body) {
      let reqBody = body;
      if (typeof reqBody !== 'string') {
        try { reqBody = reqBody ? JSON.stringify(reqBody) : ''; }
        catch (e) { reqBody = '[unserializable body]'; }
      }
    this.addEventListener('load', () => {
      let bodyText = '';
      // медиа/крупные бинарники не читаем
      const ctype = String(this.getResponseHeader && (this.getResponseHeader('content-type') || '') || '');
      if (/(audio|video|image|octet-stream|application\/pdf|stream)/i.test(ctype))
        bodyText = '[skipped: ' + ctype + ']';
      else if (this.responseType && this.responseType !== 'text' && this.responseType !== 'json')
        bodyText = '[skipped: responseType ' + this.responseType + ']';
      else {
        try {
          const txt = this.responseText || '';
          bodyText = txt.length > 1000000 ? '[skipped: body ' + txt.length + ' chars]' : truncateBody(txt);
        } catch (e) { bodyText = '[body unreadable]'; }
      }
      pushNet({ kind: 'xhr', url: this.__smx.url, method: this.__smx.method,
        status: this.status, reqHeaders: {}, reqBody,
        responseBody: bodyText, ts: Date.now() }); // JSON парсится лениво: parsedJSON(e) при обращении
    });
      return os.apply(this, arguments);
    };
  }

  /* --------------------------------------------------------- data collectors */

  function collectHidden() {
    const out = [];
    document.querySelectorAll(
      'input[type=hidden], input[disabled], input[readonly], ' +
      'select[disabled], select[readonly], textarea[disabled], textarea[readonly]'
    ).forEach((el) => {
      out.push({
        tag: el.tagName.toLowerCase(), type: el.type || '', name: el.name || '',
        id: el.id || '', value: shortStr(el.value, 300),
        form: el.form ? (el.form.id ? '#' + el.form.id : el.form.action || '') : '',
        selector: selOf(el)
      });
    });
    return out;
  }

  function collectDataAttrs() {
    const out = [];
    document.querySelectorAll('*').forEach((el) => {
      const attrs = {};
      let has = false;
      for (const a of el.attributes)
        if (a.name.startsWith('data-')) { attrs[a.name] = a.value; has = true; }
      if (has) out.push({ selector: selOf(el), attrs });
    });
    return out;
  }

  function collectGlobals() {
    const known = ['__NEXT_DATA__', '__NUXT__', 'dataLayer', '__APOLLO_STATE__', '__PRELOADED_STATE__', '__INITIAL_STATE__', '__INITIAL_PROPS__', '__remixContext', '__sveltekit'];
    const special = {};
    known.forEach((k) => { if (window[k] !== undefined) special[k] = safeClone(window[k]); });
    const skip = new Set(['window', 'document', 'self', 'top', 'parent', 'frames',
      'location', 'navigator', 'console', 'localStorage', 'sessionStorage',
      'history', 'screen', 'alert', 'confirm', 'prompt', 'fetch', 'XMLHttpRequest',
      'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'requestAnimationFrame',
      'crypto', 'performance', 'event', 'origin', 'name', 'closed', 'length',
      'innerWidth', 'innerHeight', 'outerWidth', 'outerHeight', 'scrollX', 'scrollY']);
    const custom = [];
    try {
      Object.keys(window).forEach((k) => {
        if (k.startsWith('on') || k.startsWith('webkit') || skip.has(k)) return;
        let v; try { v = window[k]; } catch (e) { return; }
        const t = typeof v;
        if (t === 'function' || t === 'string' || t === 'number' || t === 'boolean' || (t === 'object' && v !== null && v !== window && v !== document)) {
          if (t === 'string' && v.length < 2 && !/^__/.test(k)) return;
          custom.push({
            key: k, type: t,
            preview: t === 'function' ? '[fn]' : t === 'string' ? shortStr(v, 80) : t === 'object' ? '[object]' : String(v),
            value: t === 'function' ? '[fn]' : safeClone(v)
          });
        }
      });
    } catch (e) { /* ignore */ }
    custom.sort((a, b) => a.key.localeCompare(b.key));
    return { special, custom };
  }

  function collectFrameworks() {
    const out = [];
    document.querySelectorAll('*').forEach((el) => {
      if (el.__vue__) {
        try {
          const vm = el.__vue__;
          out.push({ framework: 'Vue2', selector: selOf(el),
            name: (vm.$options && (vm.$options.name || vm.$options._componentTag)) || '',
            data: safeClone(vm.$data), props: safeClone(vm.$props) });
        } catch (e) { /* ignore */ }
      }
      for (const k of Object.keys(el)) {
        if (k.startsWith('__reactFiber$')) {
          try {
            let f = el[k], hops = 0;
            while (f && hops++ < 5) {
              const p = f.memoizedProps;
              if (p && typeof p === 'object' && Object.keys(p).length) {
                out.push({ framework: 'React', selector: selOf(el),
                  name: (f.type && (f.type.displayName || f.type.name)) || '', props: safeClone(p) });
                break;
              }
              f = f.return;
            }
          } catch (e) { /* ignore */ }
        }
      }
    });
    return out;
  }

  const SKIP_TAGS = new Set(['SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'STYLE']);

  function domSnapshot(node, depth = 0) {
    if (depth > 20 || !node.tagName) return null;
    const out = { tag: node.tagName.toLowerCase() };
    if (node.attributes && node.attributes.length) {
      const attrs = {};
      for (const a of node.attributes) attrs[a.name] = shortStr(a.value, 300);
      out.attrs = attrs;
    }
    const text = Array.from(node.childNodes || [])
      .filter(n => n.nodeType === 3).map(n => n.textContent.trim()).filter(Boolean).join(' ');
    if (text) out.text = shortStr(text, 200);
    const kids = [];
    for (const child of (node.children || [])) {
      if (SKIP_TAGS.has(child.tagName)) continue;
      const snap = domSnapshot(child, depth + 1);
      if (snap) kids.push(snap);
    }
    if (kids.length) out.children = kids;
    return out;
  }

  function collectStorage() {
    const dumpStore = (store) => {
      const out = {};
      try { for (let i = 0; i < store.length; i++) { const k = store.key(i); out[k] = shortStr(store.getItem(k), 500); } }
      catch (e) { out['[error]'] = String(e); }
      return out;
    };
    let cookies = ''; try { cookies = shortStr(document.cookie, 2000); } catch (e) { cookies = '[unreadable]'; }
    return { cookies, localStorage: dumpStore(localStorage), sessionStorage: dumpStore(sessionStorage) };
  }

  /* ---------------------------------------------------- сессия сайта */

  function gmCookieList() {
    // GM_cookie (TM 4.8+): читает ВСЕ cookies домена, включая httpOnly
    return new Promise((resolve) => {
      if (typeof GM_cookie === 'undefined' || !GM_cookie || typeof GM_cookie.list !== 'function')
        return resolve(null);
      try {
        GM_cookie.list({ domain: location.hostname }, (cookies, err) => resolve(err ? null : (cookies || [])));
      } catch (e) { resolve(null); }
    });
  }

  async function collectSession() {
    const gmCookies = await gmCookieList(); // null = GM_cookie нет/запрещён
    const docCookies = [];
    try {
      const raw = document.cookie ? document.cookie.split(';') : [];
      for (const part of raw) {
        const i = part.indexOf('=');
        if (i < 1) continue;
        const name = part.slice(0, i).trim();
        docCookies.push({ name, value: part.slice(i + 1).trim() });
      }
    } catch (e) { /* ignore */ }
    // слияние: GM_cookie видит httpOnly; page-cookies дополняют поддомены
    const seen = new Set();
    const allCookies = [];
    for (const c of (gmCookies || [])) {
      if (seen.has(c.name)) continue;
      seen.add(c.name);
      allCookies.push({ name: c.name, value: c.value, domain: c.domain, httpOnly: !!c.httpOnly, secure: !!c.secure, session: !!c.session, expirationDate: c.expirationDate || undefined });
    }
    for (const c of docCookies) {
      if (seen.has(c.name)) continue;
      seen.add(c.name);
      allCookies.push({ name: c.name, value: c.value, source: 'page' });
    }
    const storage = collectStorage();
    // эвристика сессионных артефактов: токены, sid, auth, user
    const sessionHints = [];
    const re = /(sess|sid|token|auth|jwt|login|user|api[-_]?key|bearer|secret)/i;
    for (const c of allCookies) if (re.test(c.name)) sessionHints.push({ kind: 'cookie', name: c.name });
    for (const storeName of ['localStorage', 'sessionStorage']) {
      const store = storage[storeName] || {};
      for (const k of Object.keys(store)) if (re.test(k)) sessionHints.push({ kind: storeName, name: k });
    }
    return {
      url: location.href,
      gmCookieAvailable: gmCookies != null,
      allCookies, docCookieCount: docCookies.length,
      storage, sessionHints,
      note: gmCookies == null
        ? 'GM_cookie недоступен (нужен Tampermonkey 4.8+ и доступ к cookies в настройках расширения): httpOnly-cookies не видны, только document.cookie'
        : undefined
    };
  }

  function buildCurlSnippet(sess) {
    const cookieHeader = (sess.allCookies || []).map(c => c.name + '=' + c.value).join('; ');
    const ls = sess.storage && sess.storage.localStorage ? Object.entries(sess.storage.localStorage)
      .map(([k, v]) => k + '=' + String(v).replace(/'/g, "'\\''")) : [];
    return '# replay сессии через replay_request / curl\n' +
      'curl "' + sess.url + '" \\\n' +
      '  -H "Cookie: ' + cookieHeader + '" \\\n' +
      '  -H "User-Agent: ' + navigator.userAgent + '" \\\n' +
      (ls.length ? '  # localStorage: ' + ls.join(' | ').slice(0, 2000) + '\n' : '') +
      '  --compressed';
  }

  /* --------------------------------------------------------------- helpers */

  function deepData(el) {
    const o = {};
    if (el && el.attributes)
      for (const a of el.attributes)
        if (a.name.startsWith('data-')) o[a.name] = a.value;
    return o;
  }
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  function findInResponses(match) {
    const hits = [];
    for (const e of netLog) {
      const body = String(e.responseBody || '');
      if (body.startsWith('[') && body.includes('skipped')) continue; // медиа/пропущенные
      if (body.includes(match))
        hits.push({ url: e.url, method: e.method, status: e.status, data: parsedJSON(e) });
    }
    return hits;
  }

  // ленивый парсинг JSON сетевых ответов; кэш в WeakMap — вытолкнутые из
  // netLog записи не удерживаются и разбираются GC вместе с кэшем
  const parsedCache = new WeakMap();
  function parsedJSON(entry) {
    if (!entry) return null;
    // усечённое тело не парсится и НЕ кэшируется (null закэшировался бы навсегда);
    // усечение одинаково помечено в хуке (truncateBody) и в pushNet
    const body = typeof entry.responseBody === 'string' ? entry.responseBody : '';
    if (body.includes('…[in-memory truncated') || body.includes('…[truncated '))
      return null;
    if (parsedCache.has(entry)) return parsedCache.get(entry);
    const parsed = tryJSON(entry.responseBody);
    parsedCache.set(entry, parsed);
    return parsed;
  }

  /* ------------------------------------------- transport: GM_xmlhttpRequest
   * Обходит CSP и CORS страницы. Единственное ограничение — домен должен быть
   * разрешён через @connect (в шапке стоит @connect *, Tampermonkey спросит
   * подтверждение при первом обращении к новому домену).
   */

  function gmFetch(url, opts = {}) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: opts.method || 'GET',
        url,
        headers: opts.headers || {},
        data: typeof opts.body === 'string' ? opts.body : undefined,
        cookie: opts.withCookies ? undefined : '', // '' = без cookies сайта; undefined = с cookies (если домен совпадает)
        anonymous: !opts.withCookies,
        timeout: opts.timeout || 60000,
        onload: (resp) => resolve({ ok: resp.status >= 200 && resp.status < 300, status: resp.status, text: resp.responseText }),
        onerror: (err) => reject(new Error('GM_xmlhttpRequest error: ' + JSON.stringify(err && (err.error || err.statusText) || err))),
        ontimeout: () => reject(new Error('Таймаут запроса'))
      });
    });
  }


  /* ------------------------------------------------------------------- UI */

  const CSS = `
    /* === SUPERMIXER — власть: чёрный / графит / алый === */
    @keyframes smxMsgIn { from { opacity: 0; transform: translateY(8px) scale(.97); } to { opacity: 1; transform: none; } }

    /* === футуристическое появление: разворот из точки клика === */
    @keyframes smxUnfold {
      0%   { opacity: 0; transform: perspective(1100px) rotateX(24deg) rotateY(-14deg) scale(.25) translate(120px,-90px);
             clip-path: inset(50% 50% 50% 50% round 60px); filter: blur(6px) brightness(2); }
      55%  { opacity: 1; filter: blur(0) brightness(1.25); }
      70%  { transform: perspective(1100px) rotateX(-3deg) rotateY(2deg) scale(1.02); clip-path: inset(0 0 0 0 round 12px); }
      85%  { transform: perspective(1100px) rotateX(0) scale(.995); }
      100% { opacity: 1; transform: none; clip-path: inset(0 0 0 0 round 12px); filter: none; }
    }
    @keyframes smxHeadIn {
      0% { opacity: 0; transform: translateY(-140%) skewX(-18deg); }
      60% { opacity: 0; }
      100% { opacity: 1; transform: none; }
    }
    @keyframes smxTabsIn {
      0% { opacity: 0; transform: translateX(60px) skewX(-24deg); }
      100% { opacity: 1; transform: none; }
    }
    @keyframes smxBodyIn {
      0% { opacity: 0; transform: scaleY(.1); transform-origin: top; filter: blur(4px); }
      100% { opacity: 1; transform: none; filter: blur(0); }
    }
    .smx-anim .smx-root { will-change: transform, clip-path, filter; }
    .smx-root.smx-unfold { animation: smxUnfold .55s cubic-bezier(.22,.9,.28,1.02) both;
      transform-origin: top right; will-change: transform, clip-path, filter; }
    .smx-root.smx-unfold .smx-head { animation: smxHeadIn .45s .18s cubic-bezier(.2,.8,.3,1.1) both; }
    .smx-root.smx-unfold .smx-tabs { animation: smxTabsIn .4s .3s cubic-bezier(.2,.8,.3,1.1) both; }
    .smx-root.smx-unfold .smx-body { animation: smxBodyIn .45s .38s cubic-bezier(.2,.8,.3,1.1) both; }
    @media (prefers-reduced-motion: reduce) {
      .smx-root.smx-unfold, .smx-root.smx-unfold .smx-head,
      .smx-root.smx-unfold .smx-tabs, .smx-root.smx-unfold .smx-body { animation-duration: .01s !important; animation-delay: 0s !important; }
    }

    .smx-root { position: fixed; top: 40px; right: 24px; width: 540px; max-width: 95vw;
      height: 620px; max-height: 88vh;
      background: linear-gradient(165deg, #1a1c20 0%, #0b0c0e 45%, #000000 100%);
      color: #d8dce2; font: 12px/1.5 'SF Mono', Menlo, Consolas, monospace;
      border: 1px solid #3a3f46; border-radius: 12px;
      box-shadow: 0 0 0 1px #dc143c33, 0 0 28px #dc143c44, 0 12px 40px #000000dd,
        inset 0 1px 0 #ffffff14;
      z-index: 2147483646; display: flex; flex-direction: column; overflow: hidden; }
    .smx-root * { box-sizing: border-box; margin: 0; }
    .smx-head { display: flex; align-items: center; gap: 8px; padding: 8px 10px;
      background: linear-gradient(90deg, #14161a, #23262c 50%, #14161a);
      border-bottom: 2px solid #dc143c;
      cursor: move; user-select: none;
      box-shadow: inset 0 1px 0 #ffffff0d, 0 2px 8px #000000aa; }
    .smx-title { font-weight: 700; color: #ff2e4d; letter-spacing: 2px;
      text-shadow: 0 0 8px #dc143c88; }
    .smx-led { width: 8px; height: 8px; border-radius: 50%; background: #dc143c;
      box-shadow: 0 0 8px #dc143c; }
    .smx-led.off { background: #4a4f57; box-shadow: 0 0 4px #000000; animation: none; }
    .smx-badge { background: #101114; color: #ff5c74; border: 1px solid #dc143c66;
      border-radius: 10px; padding: 0 7px; font-size: 11px;
      box-shadow: inset 0 0 6px #dc143c22, inset 0 1px 0 #ffffff12; }
    .smx-spacer { flex: 1; }
    .smx-btn { background: linear-gradient(180deg, #2e3238 0%, #1f2226 55%, #17191d 100%);
      color: #d8dce2; border: 1px solid #3f444c; border-radius: 7px;
      padding: 3px 10px; font: inherit; cursor: pointer; white-space: nowrap;
      box-shadow: inset 0 1px 0 #ffffff12, 0 1px 3px #000000cc;
      text-shadow: 0 1px 1px #000000aa; transition: filter .1s, transform .05s, border-color .12s; }
    .smx-btn:hover { filter: brightness(1.25); border-color: #dc143c; box-shadow: inset 0 1px 0 #ffffff1a, 0 0 10px #dc143c55; }
    .smx-btn:active { transform: translateY(1px); box-shadow: inset 0 2px 3px #000000aa; }
    .smx-btn.primary { background: linear-gradient(180deg, #ff3355 0%, #d40f2e 55%, #9c0a22 100%);
      border-color: #ff5c74;
      box-shadow: inset 0 1px 0 #ffffff2e, 0 0 12px #dc143c66, 0 2px 3px #000000aa; }
    .smx-btn.primary:hover { filter: brightness(1.15); box-shadow: inset 0 1px 0 #ffffff40, 0 0 18px #ff2e4d; }
    .smx-btn:disabled { opacity: .4; cursor: default; filter: saturate(.2); }
    .smx-tabs { display: flex; gap: 4px; padding: 7px 10px 0;
      background: linear-gradient(180deg, #131518, #0c0d10);
      border-bottom: 1px solid #dc143c55; }
    .smx-tab { padding: 4px 14px; border-radius: 7px 7px 0 0; cursor: pointer; color: #8b9098;
      border: 1px solid transparent; border-bottom: none; font-weight: 700; letter-spacing: .5px;
      transition: color .12s; }
    .smx-tab:hover { color: #ff5c74; }
    .smx-tab.active { background: linear-gradient(180deg, #23262c 0%, #14161a 100%);
      color: #ff2e4d; border-color: #3f444c #3f444c #dc143c;
      text-shadow: 0 0 8px #dc143c88; }
    .smx-body { flex: 1; overflow: auto; padding: 8px; display: flex; flex-direction: column;
      background:
        radial-gradient(circle at 15% 0%, #dc143c14 0, transparent 40%),
        radial-gradient(circle at 90% 100%, #dc143c0d 0, transparent 45%); }
    .smx-body::-webkit-scrollbar, .smx-chat::-webkit-scrollbar, .smx-think-list::-webkit-scrollbar { width: 12px; }
    .smx-body::-webkit-scrollbar-thumb, .smx-chat::-webkit-scrollbar-thumb, .smx-think-list::-webkit-scrollbar-thumb {
      background: linear-gradient(180deg, #3a3f46, #1f2226); border-radius: 6px;
      border: 1px solid #00000088; }
    .smx-body::-webkit-scrollbar-thumb:hover, .smx-chat::-webkit-scrollbar-thumb:hover { background: linear-gradient(180deg, #dc143c, #7c0b1e); }
    .smx-body::-webkit-scrollbar-track, .smx-chat::-webkit-scrollbar-track { background: #0c0d10;
      box-shadow: inset 0 0 4px #000000; }
    .smx-chat { flex: 1; overflow: auto; display: flex; flex-direction: column; gap: 8px; padding-right: 4px;
      background: linear-gradient(180deg, #0e1013ee, #000000cc); border: 1px solid #2a2e34;
      border-radius: 10px; padding: 8px;
      box-shadow: inset 0 2px 8px #000000cc; }
    .smx-suggest { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 2px; }
    .smx-suggest button { background: #1c2026; color: #cfd6e4; border: 1px solid #39404a;
      border-radius: 14px; padding: 4px 12px; font: 11px/1.4 monospace; cursor: pointer; }
    .smx-suggest button:hover { border-color: #dc143c; color: #fff; background: #26161a; }
    .smx-msg { padding: 7px 10px; border-radius: 9px; white-space: pre-wrap; word-break: break-word;
      background: #17191dd9; border: 1px solid #2e3238; color: #d8dce2;
      box-shadow: inset 0 1px 0 #ffffff0d;
      animation: smxMsgIn .18s ease-out; }
    .smx-msg.user { background: linear-gradient(135deg, #dc143c22, #7c0b1e33), #101114;
      border-color: #dc143c88; color: #ffccd4;
      box-shadow: inset 0 1px 0 #ffffff14, 0 0 8px #dc143c22; }
    .smx-msg.assistant { color: #e8ebee; border-color: #3a3f46; }
    .smx-msg.tool { background: #121417ee; border-color: #3a3f46; color: #9fb0c0; font-size: 11px; }
    .smx-msg.error { background: #2a0d12; border-color: #ff2e4d; color: #ff8fa1;
      box-shadow: 0 0 10px #dc143c33; }
    .smx-msg.info { color: #8b9098; font-style: italic; }
    .smx-msg .role { color: #ff5c74; font-size: 10px; display: block; letter-spacing: 1px; }
    .smx-inputrow { display: flex; gap: 6px; margin-top: 8px; }
    .smx-search { flex: 1; background: #0b0c0e; color: #e8ebee; border: 1px solid #3a3f46;
      border-top-color: #26292e; border-left-color: #26292e;
      border-radius: 8px; padding: 7px 9px; font: inherit; outline: none;
      box-shadow: inset 0 2px 8px #000000dd;
      transition: border-color .15s, box-shadow .15s; }
    .smx-search::placeholder { color: #5a5f66; font-style: italic; }
    .smx-search:focus { border-color: #dc143c; box-shadow: inset 0 2px 8px #000000dd, 0 0 12px #dc143c44; }
    .smx-eq { display: flex; gap: 2px; align-items: flex-end; height: 14px; padding: 0 4px; }
    .smx-eq i { width: 3px; background: linear-gradient(180deg, #ff5c74, #dc143c);
      border-radius: 1px; }
    .smx-json details { margin-left: 12px; }
    .smx-json summary { cursor: pointer; color: #ff5c74; }
    .smx-json .leaf-str { color: #b8e6c9; word-break: break-all; }
    .smx-json .leaf-num { color: #ffb84d; }
    .smx-json .leaf-bool { color: #d8b4ff; }
    .smx-json .leaf-null { color: #5a5f66; }
    .smx-json .k { color: #ff8fa1; }
    .smx-empty { color: #6a6f76; padding: 14px; text-align: center; }
    .smx-modal-bg { position: fixed; inset: 0; background: rgba(0, 0, 0, .72); z-index: 2147483647;
      display: flex; align-items: center; justify-content: center; }
    .smx-modal { background: linear-gradient(165deg, #1a1c20 0%, #000000 100%);
      border: 1px solid #dc143c; border-radius: 12px;
      width: 560px; max-width: 92vw; max-height: 85vh; display: flex; flex-direction: column;
      color: #d8dce2; font: 12px/1.5 Menlo, monospace;
      box-shadow: 0 0 0 1px #dc143c33, 0 0 30px #dc143c44, 0 12px 40px #000000dd;
      animation: smxMsgIn .18s ease-out; }
    .smx-modal-head { padding: 8px 10px; border-bottom: 1px solid #dc143c66; display: flex;
      align-items: center; gap: 8px;
      background: linear-gradient(90deg, #14161a, #23262c 50%, #14161a);
      box-shadow: inset 0 1px 0 #ffffff0d; }
    .smx-modal-head:last-child { border-top: 1px solid #dc143c66; border-bottom: none;
      border-radius: 0 0 11px 11px; justify-content: flex-end; background: #101114; }
    .smx-modal-body { padding: 10px; overflow: auto; display: flex; flex-direction: column; gap: 8px; }
    .smx-modal input { background: #0b0c0e; color: #e8ebee; border: 1px solid #3a3f46;
      border-radius: 8px; padding: 6px 8px; font: inherit; outline: none; width: 100%;
      box-shadow: inset 0 2px 6px #000000dd; }
    .smx-modal input:focus { border-color: #dc143c; box-shadow: inset 0 2px 6px #000000dd, 0 0 10px #dc143c55; }
    .smx-toast { position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%);
      background: linear-gradient(180deg, #23262c 0%, #101114 100%); color: #ff5c74;
      padding: 7px 18px; border-radius: 10px; border: 1px solid #dc143c; z-index: 2147483647;
      font: 700 13px Menlo, monospace; opacity: .95; transition: opacity .4s;
      box-shadow: 0 0 18px #dc143c55, inset 0 1px 0 #ffffff12, 0 4px 14px #000000cc;
      text-shadow: 0 0 6px #dc143c66; }
    /* ---- настройки: табы и компактные строки ---- */
    .smx-set-tabs { display: flex; gap: 2px; border-bottom: 1px solid #2a2e34; margin-bottom: 8px; }
    .smx-set-tab { padding: 5px 12px; cursor: pointer; color: #8b93a1; border: 1px solid transparent;
      border-bottom: none; border-radius: 7px 7px 0 0; font: 11px/1.2 Menlo, monospace; }
    .smx-set-tab:hover { color: #d8dce2; }
    .smx-set-tab.active { color: #ff5c74; background: #14161a; border-color: #2a2e34; position: relative; top: 1px; }
    .smx-set-page { display: flex; flex-direction: column; gap: 7px; }
    .smx-set-row { display: grid; grid-template-columns: 170px 1fr; gap: 8px; align-items: center; }
    .smx-set-row select { width: 100%; background: #0b0c0e; color: #e8ebee; border: 1px solid #3a3f46;
      border-radius: 8px; padding: 5px 8px; font: inherit; outline: none; }
    .smx-set-label { color: #8b93a1; font: 11px Menlo, monospace; }
    .smx-set-chk { display: flex; gap: 8px; align-items: center; cursor: pointer;
      font: 11px/1.3 Menlo, monospace; color: #cfd6e4; padding: 2px 0; }
    .smx-set-chk:hover { color: #fff; }
    .smx-set-chk input { width: auto; accent-color: #dc143c; }
    .smx-finding { border: 1px solid #2e3238; border-radius: 10px; padding: 6px 8px; margin-bottom: 6px;
      background: #131518e0; box-shadow: inset 0 1px 0 #ffffff0a;
      transition: box-shadow .15s, border-color .15s; }
    .smx-finding:hover { border-color: #dc143c; box-shadow: 0 0 12px #dc143c33; }
    .smx-finding-head { display: flex; align-items: center; gap: 6px; cursor: pointer; }
    .smx-finding-title { color: #e8ebee; flex: 1; word-break: break-all; }
    .smx-finding-tag { background: #101114; color: #ff5c74; border: 1px solid #dc143c55;
      border-radius: 8px; padding: 0 6px; font-size: 10px; }
    .smx-root.collapsed { height: auto !important; max-height: none; }
    .smx-root.collapsed .smx-tabs, .smx-root.collapsed .smx-body { display: none; }
    .smx-fab { position: fixed; top: 10px; right: 10px; width: 36px; height: 36px;
      background: linear-gradient(160deg, #23262c, #000000); color: #ff2e4d; border: 2px solid #dc143c;
      border-radius: 50%; cursor: pointer; z-index: 2147483645; font-size: 16px; display: flex;
      align-items: center; justify-content: center; opacity: .75;
      box-shadow: 0 0 14px #dc143c66, inset 0 1px 0 #ffffff14;
      transition: opacity .15s, box-shadow .15s; }
    .smx-fab svg { transition: transform .6s cubic-bezier(.2,.8,.3,1.2); }
    .smx-fab:hover { opacity: 1; box-shadow: 0 0 24px #dc143c99; }
    .smx-fab:hover svg { transform: rotate(180deg) scale(1.1); }
    .smx-muted { color: #6a6f76; }
    .smx-md { white-space: normal; }
    .smx-md .smx-h2 { color: #ff2e4d; font-weight: 700; font-size: 13px; margin: 8px 0 3px; }
    .smx-md .smx-h3 { color: #ff8fa1; font-weight: 700; margin: 6px 0 2px; }
    .smx-md .smx-b { color: #ff2e4d; background: #dc143c26; border: 1px solid #dc143c55;
      border-radius: 4px; padding: 0 4px; font-weight: 700; }
    .smx-md .smx-li { margin: 1px 0 1px 10px; }
    .smx-md .smx-inline-code { background: #0b0c0e; border: 1px solid #2e3238; border-radius: 4px;
      padding: 0 4px; color: #b8e6c9; font: inherit; }
    .smx-md a.smx-link { color: #ff5c74; text-decoration: underline; }
    .smx-code { background: #0b0c0e; border: 1px solid #2e3238; border-top-color: #1f2226;
      border-left-color: #1f2226; border-radius: 8px; padding: 8px;
      overflow: auto; white-space: pre; color: #d8dce2; margin: 4px 0;
      box-shadow: inset 0 2px 8px #000000dd; }
    .smx-md .smx-table { border-collapse: collapse; margin: 6px 0; }
    .smx-md .smx-table th, .smx-md .smx-table td { border: 1px solid #2e3238; padding: 3px 8px; text-align: left; }
    .smx-md .smx-table th { background: #17191d; color: #ff5c74; }
    .tok-str { color: #b8e6c9; }
    .tok-num { color: #ffb84d; }
    .tok-kw { color: #ff5c74; }
    .tok-com { color: #6a6f76; font-style: italic; }
    .smx-tool-out { margin: 2px 0; }
    .smx-tool-out summary { cursor: pointer; color: #9fb0c0; }
    .smx-tool-out summary:hover { color: #ff5c74; }
    /* --- спойлер разведки --- */
    .smx-think { border: 1px solid #2e3238; border-radius: 10px; margin: 2px 0; position: relative; overflow: hidden;
      background: linear-gradient(135deg, #121417ee, #0b0c0ecc);
      box-shadow: inset 0 1px 0 #ffffff0a; }
    .smx-think > summary { padding: 5px 10px; cursor: pointer; color: #9fb0c0; font-size: 11px;
      list-style: none; display: flex; align-items: center; gap: 6px; }
    .smx-think > summary::-webkit-details-marker { display: none; }
    .smx-think > summary::before { content: '▸'; color: #ff2e4d; transition: transform .15s; }
    .smx-think[open] > summary::before { transform: rotate(90deg); }
    .smx-think-list { padding: 2px 10px 6px; max-height: 300px; overflow: auto; }
    .smx-think-item { font-size: 11px; color: #c3c9d1; padding: 2px 0; word-break: break-all; }
    .smx-think-item.smx-think-dimmed { filter: blur(2.5px); opacity: .6; }
    .smx-think-fade { position: sticky; bottom: 0; height: 26px; margin-top: -26px;
      background: linear-gradient(transparent, #0b0c0e 85%); pointer-events: none; }
    .smx-think-call { color: #ff5c74; }
    /* --- анимация «думает» --- */
    .smx-think-dots { display: inline-flex; gap: 3px; align-items: center; }
    .smx-think-dots i { width: 5px; height: 5px; border-radius: 50%;
      background: #dc143c; box-shadow: 0 0 6px #dc143c;
      animation: smxBounce 1.2s infinite ease-in-out; }
    .smx-think-dots i:nth-child(2) { background: #ff5c74; box-shadow: 0 0 6px #ff5c74; animation-delay: .15s; }
    .smx-think-dots i:nth-child(3) { background: #8b9098; box-shadow: 0 0 6px #8b9098; animation-delay: .3s; }
    @keyframes smxBounce { 0%, 80%, 100% { transform: scale(.6); opacity: .4; } 40% { transform: scale(1); opacity: 1; } }
    .smx-think-count { color: #8b9098; font-size: 10px; }
    /* --- кнопки правки/регенерации --- */
    .smx-actions { display: flex; gap: 6px; margin-top: 6px; opacity: 0; transition: opacity .15s; }
    .smx-msg:hover .smx-actions { opacity: 1; }
    .smx-mini { font-size: 10px; padding: 1px 8px; border-radius: 10px;
      background: linear-gradient(180deg, #2e3238, #17191d); border-color: #3f444c; }
  `;

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (k === 'style') el.style.cssText = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'text') el.textContent = v;
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid == null) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  let toastTimer;
  function toast(msg) {
    document.querySelectorAll('.smx-toast').forEach(t => t.remove());
    const t = h('div', { class: 'smx-toast', text: msg });
    document.body.appendChild(t);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 400); }, 1600);
  }

  function jsonNode(value, keyLabel) {
    const t = typeof value;
    if (value === null) return leafSpan(keyLabel, 'null', 'leaf-null');
    if (t === 'string') return leafSpan(keyLabel, JSON.stringify(shortStr(value, 300)), 'leaf-str');
    if (t === 'number' || t === 'boolean') return leafSpan(keyLabel, String(value), t === 'number' ? 'leaf-num' : 'leaf-bool');
    const isArray = Array.isArray(value);
    const entries = isArray ? value.map((v, i) => [String(i), v]) : Object.entries(value);
    const details = h('details');
    const summary = h('summary');
    if (keyLabel != null) summary.append(keyLabel + ': ');
    summary.append(isArray ? `[${entries.length}]` : `{${entries.length}}`);
    details.append(summary);
    for (const [k, v] of entries) details.append(jsonNode(v, k));
    return details;
  }
  const jsonTree = (value, keyLabel) => h('div', { class: 'smx-json' }, jsonNode(value, keyLabel));

  function leafSpan(keyLabel, text, cls) {
    const s = h('span', { class: cls });
    if (keyLabel != null) { const k = h('span', { class: 'k' }); k.textContent = keyLabel + ': '; s.append(k); }
    s.append(text, h('br'));
    return s;
  }

  function openModal(title, bodyEl, buttons) {
    const bg = h('div', { class: 'smx-modal-bg' });
    const modal = h('div', { class: 'smx-modal' },
      h('div', { class: 'smx-modal-head' },
        h('span', { class: 'smx-title', text: title }),
        h('span', { class: 'smx-spacer' }),
        h('button', { class: 'smx-btn', onclick: () => bg.remove() }, '✕')),
      bodyEl,
      h('div', { class: 'smx-modal-head' }, buttons)
    );
    bg.append(modal);
    bg.addEventListener('click', (ev) => { if (ev.target === bg) bg.remove(); });
    document.body.appendChild(bg);
    return modal;
  }

  // confirm в стиле приложения (нативный confirm блокирует вкладку и выглядит чужеродно)
  // Возвращает Promise<boolean>. Кнопки: Cancel (возвращает false) + основная danger.
  function styledConfirm(title, text, okLabel) {
    return new Promise(resolve => {
      const done = (v) => { bg.remove(); resolve(v); };
      const body = h('div', { class: 'smx-modal-body' },
        h('div', { text, style: 'color:#cfd6e4;white-space:pre-wrap' }));
      const bg = h('div', { class: 'smx-modal-bg' });
      const modal = h('div', { class: 'smx-modal', style: 'width:400px' },
        h('div', { class: 'smx-modal-head' },
          h('span', { class: 'smx-title', text: title }),
          h('span', { class: 'smx-spacer' }),
          h('button', { class: 'smx-btn', onclick: () => done(false) }, '✕')),
        body,
        h('div', { class: 'smx-modal-head' },
          h('button', { class: 'smx-btn', onclick: () => done(false) }, 'Отмена'),
          h('button', { class: 'smx-btn', style: 'border-color:#dc143c;color:#ff5c74', onclick: () => done(true) }, okLabel || 'ОК'))
      );
      bg.append(modal);
      bg.addEventListener('click', (ev) => { if (ev.target === bg) done(false); });
      document.body.appendChild(bg);
    });
  }

  /* ------------------------------------------------------------------- AI */

  const AI_STORAGE = 'supermixer_ai_cfg';
  const aiCfg = (() => {
    try { return JSON.parse(GM_getValue(AI_STORAGE, null) || 'null') || {}; } catch (e) { return {}; }
  })();

  // Эффективный system-промпт: кастомный (если задан) или дефолт + патчи агентности из aiCfg.
  function effectiveSystemPrompt() {
    const custom = String(aiCfg.systemPrompt || '').trim();
    if (custom) return custom;
    let p = SYSTEM_PROMPT;
    const patches = [];
    if (aiCfg.autonomy === 'expand')
      patches.push('Исследуй не только буквально то, о чём спросили, но и смежные полезные направления в рамках задачи.');
    if (aiCfg.proactivity === false)
      patches.push('НЕ предлагай инъекции и изменения страницы сам (правило 11 не действует) — только по явной просьбе.');
    if (aiCfg.language === 'en')
      patches.push('Отвечай на английском.');
    if (aiCfg.suggestions === false) {
      const i = p.indexOf('\n13.');
      if (i > -1) p = p.slice(0, i); // убрать правило про suggest_replies
    }
    if (patches.length) p += '\n' + patches.join('\n');
    return p;
  }

  const SYSTEM_PROMPT =
    'Ты — ZloyJS, ИИ-агент-исследователь веб-страниц (userscript в браузере пользователя). ' +
    'Твоя задача — добывать информацию о текущей странице по запросам пользователя (тестирование/поиск/разведка). ' +
    'ПРАВИЛА:\n' +
    '1. НЕ исследуй страницу сам по своей инициативе. На приветствие/«ты тут?» отвечай коротко: да, жду задачу. ' +
    'Инструменты вызывай ТОЛЬКО когда пользователь задал конкретный вопрос.\n' +
    '2. Исследуй ровно то, о чём спросили — не расширяй задачу самостоятельно. Не выдавай простыни данных без запроса.\n' +
    '3. Ответы краткие, по делу, на русском. Если задача мутная — уточни одним коротким вопросом.\n' +
    '4. Всё ценное найденное (скрытые поля, токены, API, структуры) сохраняй через save_finding с понятным заголовком. ' +
    'Весь созданный тобой код инъекций/скриптов сохраняй через save_snippet (title + language + полный код) — он попадёт в «Находки» как файл с кодом.\n' +
      '5. В run_js компактный код с return; хелперы: $(sel), $$(sel), deepData(el), globals(), findInResponses(s), netLog.\n' +
      '6. Для анализа авторизации/сессии сайта используй get_session (cookies, httpOnly, токены, replay через curl).\n' +
    '6. Для запросов к API сначала get_network, повторяй через replay_request (ходит на любые домены, с cookies сайта). ' +
    'Пользователь может импортировать свои файлы (js/css/html/json) во вкладку «Находки» (⬆ импорт) и ссылаться на них в запросах ' +
    '(например «возьми файл styles.css и…»). Такие файлы читай инструментом read_file (name — имя файла или часть имени), ' +
    'затем используй код по назначению: анализ, инъекция (inject_css/inject_html/inject_js), доработка.\n' +
    '7. Ты можешь ДЕЙСТВОВАТЬ: interact (click/set_input/submit/scroll — раскрыть аккордеоны, прокрутить ленивую загрузку), ' +
    'navigate (перезагрузить страницу или перейти по URL — состояние netLog/находки сохраняется автоматически), ' +
    'snapshot_diff (снимок до/после для сравнения), inspect_iframes (исследовать iframe-фреймы).\n' +
    '8. После navigate страница перезагружается: сообщи пользователю и исследуй DOM заново, когда он спросит или задача требует.\n' +
    '9. БЕЗОПАСНОСТЬ КОДА: никогда не пиши бесконечные циклы (while(true)/for(;;)) без выхода — вкладка зависает намертво. ' +
    'Если навешиваешь MutationObserver/интервалы — колбэк не должен менять тот же DOM, который слушает (бесконечный feedback): ' +
    'ставь guard-флаг или проверку маркера на своих элементах. Все циклы — с конечным счётчиком.\n' +
    '10. Ты можешь ИЗМЕНЯТЬ страницу по просьбе пользователя: inject_css (стили, кнопки — используй !important), ' +
    'inject_html (кастомные формы/панели), inject_js (обработчики, дергать штатные вызовы сайта: клики по нативным элементам ' +
    'или http-хелпер для перехваченных API с cookies). Для визуальных правок: сначала найди точный селектор (query_dom), ' +
    'после правки проверь результат query_dom/snapshot_diff (скриншоты недоступны). Откат — revert_injects или перезагрузка. ' +
    'Инъекции делай ТОЛЬКО по явной просьбе пользователя.\n' +
    '11. ПРОАКТИВНО ПРЕДЛАГАЙ инъекции, когда они реально упростят работу: подсветить найденные элементы (рамки/бейджи), ' +
    'добавить панель/кнопку для собранных данных, пометить дубликаты, скрыть мешающий контент, ' +
    'сделать быструю форму вместо заполнения нативной. Формула: «Могу <что именно> прямо на странице — сделать?» ' +
    'Одно конкретное предложение, без самодеятельности.\n' +
    '12. В конце можешь ОДНИМ предложением предложить очевидное следующее действие — но не делай его сам.\n' +
    '13. После каждого содержательного ответа вызывай инструмент suggest_replies с 2-4 короткими ' +
    '(до ~60 символов) вариантами следующего запроса пользователя — по контексту сделанной работы. ' +
    'Формулировки как от лица пользователя («Покажи найденные токены», «Сделай панель с этими данными»). ' +
    'Не вызывай после коротких приветствий/уточнений.';

  function toolDef(name, desc, props, required) {
    return { type: 'function', function: { name, description: desc, parameters: { type: 'object', properties: props, required: required || [] } } };
  }

  const AI_TOOLS = [
    toolDef('run_js',
      'Выполнить произвольный JavaScript на странице и вернуть результат. Мощнейший инструмент: DOM, data-атрибуты, window-глобалы. Хелперы: $(sel), $$(sel), deepData(el), globals(filter), findInResponses(str), netLog.',
      { code: { type: 'string', description: 'JS-код. Используй return для возврата значения.' } }, ['code']),
    toolDef('query_dom',
      'Найти элементы по CSS-селектору: тег, id, класс, data-атрибуты, текст.',
      { selector: { type: 'string' }, limit: { type: 'number', description: 'макс. элементов (по умолч. 30)' } }, ['selector']),
    toolDef('search_responses',
      'Поиск подстроки во всех перехваченных сетевых ответах (fetch/XHR). Возвращает URL и найденные JSON.',
      { match: { type: 'string', description: 'например "price", "sku", "token"' } }, ['match']),
    toolDef('get_network',
      'Список последних перехваченных сетевых запросов: URL, method, status, размер.',
      { filter: { type: 'string', description: 'подстрока в URL' }, limit: { type: 'number' } }),
    toolDef('inspect_page',
      'Обзорная сводка страницы: URL, title, формы, скрытые поля, data-атрибуты, фреймворковые глобалы, число пойманных запросов.',
      {}),
    toolDef('replay_request',
      'Повторить/модифицировать любой HTTP-запрос (URL из get_network/search_responses или любой). Идёт мимо CSP/CORS страницы. Возвращает статус и тело ответа.',
      { url: { type: 'string' }, method: { type: 'string' }, headers: { type: 'object' }, body: { type: 'string' } },
      ['url']),
    toolDef('get_full_dump',
      'Полный дамп: DOM-дерево, формы, скрытые поля, data-атрибуты, storage, глобалы, перехваченная сеть. Очень большой — вызывай когда нужно всё.',
      {}),
    toolDef('get_session',
      'Собрать сессию пользователя на сайте: все cookies (включая httpOnly — через GM_cookie), localStorage/sessionStorage (токены, user-id), отпечаток авторизации. Опционально save: true — сохранить всё в «Находки» (тип session) + готовый curl-сниппет для replay_request с этими cookies. НЕ логируй значения сессий в чате полностью.',
      { save: { type: 'boolean', description: 'сохранить находку с curl-сниппетом (по умолчанию false)' } },
      []),
    toolDef('save_finding',
      'Сохранить находку/артефакт во вкладку «Находки». Вызывай для каждого ценного обнаружения.',
      {
        title: { type: 'string', description: 'Краткий заголовок находки' },
        type: { type: 'string', description: 'Категория: hidden-field / token / api / data-structure / vulnerability / other' },
        data: { type: 'object', description: 'Данные находки (JSON)' }
      },
      ['title', 'data']),
    toolDef('suggest_replies',
      'Показать пользователю кнопки-варианты следующего запроса под твоим ответом. Вызывай после каждого содержательного ответа.',
      { items: { type: 'array', items: { type: 'string' }, description: '2-4 коротких (до ~60 симв.) варианта следующего шага, формулировка от лица пользователя' } },
      ['items']),
    toolDef('save_snippet',
      'Сохранить созданный тобой код (инъекции CSS/HTML/JS, скрипты, функции) как сниппет во вкладку «Находки» — отдельный файл с кодом, который можно скачать. Вызывай для КАЖДОЙ инъекции, которую применил или подготовил: чтобы код не потерялся и был переиспользуем.',
      {
        title: { type: 'string', description: 'Название сниппета, например «Кнопка скачивания аудио»' },
        language: { type: 'string', description: 'css | html | js | json | другой' },
        code: { type: 'string', description: 'Полный код сниппета (не сокращай)' },
        note: { type: 'string', description: 'Необязательно: как применять, куда вставлять' }
      },
      ['title', 'code']),
    toolDef('read_file',
      'Прочитать пользовательский файл из «Находок» (импортированный через ⬆ импорт). name — имя файла или его часть (например "styles", "inject.js"). Возвращает язык и полный код.',
      { name: { type: 'string', description: 'имя файла или подстрока имени/заголовка' } }, ['name']),
    toolDef('navigate',
      'Перезагрузить страницу или перейти на другой URL (внутри сайта). ВНИМАНИЕ: контекст страницы сменится — netLog и находки сохранятся, но DOM-запросы нужно делать заново после загрузки. Возвращает статус.',
      {
        url: { type: 'string', description: 'Куда перейти (пусто/текущий URL — перезагрузка)' },
        waitMs: { type: 'number', description: 'Сколько ждать загрузки после перехода, мс (по умолч. 4000)' }
      }),
    toolDef('interact',
      'Взаимодействовать со страницей: click (клик по селектору), set_input (ввести значение), submit (отправить форму), scroll (прокрутить вниз для ленивой загрузки), hover. Возвращает краткий результат.',
      {
        action: { type: 'string', description: 'click | set_input | submit | scroll | hover' },
        selector: { type: 'string', description: 'CSS-селектор элемента (для scroll не нужен)' },
        value: { type: 'string', description: 'значение для set_input' },
        scrollTimes: { type: 'number', description: 'сколько раз прокрутить на экран (по умолч. 3)' }
      },
      ['action']),
    toolDef('snapshot_diff',
      'Сделать снимок состояния страницы (DOM-сводка, cookies, storage, глобалы) и/или сравнить с предыдущим снимком. Показывает что изменилось — полезно для тестирования (до/после действия).',
      {
        mode: { type: 'string', description: 'make (сделать снимок) | diff (сравнить с последним)' }
      },
      ['mode']),
    toolDef('inspect_iframes',
      'Исследовать iframe-фреймы страницы: список + для каждого — title, URL, число элементов, скрытые поля, data-атрибуты (если same-origin).',
      {}),
    toolDef('inject_css',
      'Внедрить CSS на страницу (изменить стили: цвета кнопок, скрыть элементы, разметку). Используй !important для перекрытия. Все инъекции откатываются revert_injects или перезагрузкой.',
      { css: { type: 'string', description: 'CSS-код, например .btn{background:red!important}' } },
      ['css']),
    toolDef('inject_html',
      'Вставить/заменить HTML-разметку на странице: кастомные формы, кнопки, панели. Для интерактивности используй inject_js.',
      {
        html: { type: 'string', description: 'HTML-разметка' },
        selector: { type: 'string', description: 'куда: CSS-селектор (пусто — в конец body)' },
        mode: { type: 'string', description: 'append (в конец) | prepend (в начало) | replace (заменить элемент) | remove (удалить элемент)' }
      },
      ['html']),
    toolDef('inject_js',
      'Выполнить JS с побочными эффектами: навесить обработчики на кастомные элементы, дергать штатные вызовы сайта (клики по нативным кнопкам, вызов перехваченных API через http-хелпер). То же окружение, что у run_js.',
      { code: { type: 'string', description: 'JS-код' } },
      ['code']),
    toolDef('revert_injects',
      'Откатить ВСЕ инъекции (CSS/HTML/JS-узлы), сделанные inject_css/inject_html. JS-обработчики и таймеры не откатываются — для полного сброса перезагрузи страницу.',
      {})
  ];

  // Гард очевидных зависаний: бесконечный синхронный цикл без break кладёт вкладку
  // (withTimeout не поможет — таймер не сработает при заблокированном событийном цикле).
  // Ловим и do..while(true), и гигантские счётчики (for(let i=0;i<1e12;...)).
  function hasInfiniteLoop(code) {
    const endlessCond = /while\s*\(\s*(true|1|!!?1)\s*\)|for\s*\(\s*;;\s*\)|do\s*\{[\s\S]{0,400}?\}\s*while\s*\(\s*(true|1)\s*\)/;
    const hugeCounter = /for\s*\([^;]*;\s*[\w.$]+\s*<\s*(\d+e\d+|\d{10,})\s*;/.test(code);
    return (endlessCond.test(code) && !/\bbreak\b|\breturn\b/.test(code)) || hugeCounter;
  }

  async function aiRunTool(name, args) {
    // toolAborted НЕ сбрасываем здесь: иначе Stop «забывается» следующим инструментом.
    // Сброс — только на старте раунда в rerunCore.
    const t0 = Date.now();
    try {
      switch (name) {
        case 'run_js': {
          if (!args.code || typeof args.code !== 'string' || !args.code.trim())
            return { error: 'run_js: пустой code. Обязательный параметр code — строка с JS-кодом.' };
          if (hasInfiniteLoop(args.code)) {
            dbg('warn', 'run_js отклонён гардом (классический непрерываемый цикл)', args.code);
            return { error: 'run_js отклонён: while(true)/for(;;) без break/return — это зависнет вкладкой. Используй цикл с конечным счётчиком.' };
          }
          const helpers = 'const $H=window.$H||{}, $=$H.$, $$=$H.$$, deepData=$H.deepData, ' +
            'globals=$H.globals, findInResponses=$H.findInResponses, netLog=$H.netLog; ';
          const src = instrumentCode(args.code);
          if (src !== args.code) dbg('info', 'run_js инструментирован (guard в циклах)');
          beginToolWindow(25000);
          let r;
          try { r = await withTimeout(window.eval(GUARD_SRC + '(async function(){ ' + helpers + src + ' })()'), 20000, 'run_js'); }
          finally { endToolWindow(); }
          const ms = Date.now() - t0;
          if (!r.ok) { dbg('warn', 'run_js таймаут 20с (код мог остаться работать; guard добьёт по дедлайну)', args.code); return { error: 'run_js: таймаут 20с (возможно бесконечный цикл в коде)' }; }
          dbg('tool', 'run_js ok · ' + ms + 'мс · ' + (r.value != null ? JSON.stringify(r.value).length : 4) + ' байт');
          return safeClone(r.value);
        }
        case 'query_dom': {
          const limit = args.limit || 30;
          return safeClone($$(args.selector).slice(0, limit).map(el => ({
            selector: selOf(el), tag: el.tagName.toLowerCase(),
            attrs: deepData(el), text: shortStr(el.textContent.trim(), 200)
          })));
        }
        case 'search_responses': return safeClone(findInResponses(args.match));
        case 'get_network': {
          const f = (args.filter || '').toLowerCase(), lim = args.limit || 20;
          return safeClone(netLog.filter(e => !f || e.url.toLowerCase().includes(f))
            .slice(-lim).reverse().map(e => ({ url: e.url, method: e.method, status: e.status, responseSize: (e.responseBody || '').length })));
        }
        case 'inspect_page': {
          const g = collectGlobals();
          return safeClone({
            url: location.href, title: document.title,
            forms: document.forms.length,
            hiddenFields: collectHidden().length,
            dataAttrElements: collectDataAttrs().length,
            scripts: document.scripts.length,
            frameworks: Object.keys(g.special),
            interestingGlobals: g.custom.slice(0, 30).map(c => c.key + ' (' + c.type + ')'),
            netCaptured: netLog.length
          });
        }
        case 'replay_request': {
          const res = await gmFetch(args.url, {
            method: args.method || 'GET',
            headers: Object.assign({ 'Accept': 'application/json, text/plain, */*' }, args.headers || {}),
            body: args.body || '',
            withCookies: true
          });
          return { ok: res.ok, status: res.status, body: shortStr(res.text, 6000) };
        }
        case 'get_full_dump': return safeClone({
          url: location.href, meta: { title: document.title },
          dom: domSnapshot(document.documentElement),
          forms: Array.from(document.forms).map(f => ({ action: f.action, method: f.method,
            fields: Array.from(f.elements).map(el => ({ tag: el.tagName.toLowerCase(), type: el.type, name: el.name, value: shortStr(el.value, 100) })) })),
          hiddenFields: collectHidden(),
          dataAttrs: collectDataAttrs().slice(0, 150),
          storage: collectStorage(),
          globals: { special: collectGlobals().special },
          network: netLog.slice(-20).map(e => ({ url: e.url, method: e.method, status: e.status,
            body: parsedJSON(e) !== null ? parsedJSON(e) : shortStr(e.responseBody, 1500) }))
        });
        case 'get_session': {
          const result = await collectSession();
          if (args.save) {
            const curl = buildCurlSnippet(result);
            const id = addFinding('Сессия ' + location.hostname, 'session', {
              url: location.href, cookies: result.allCookies, storage: result.storage,
              sessionHints: result.sessionHints, curl
            }, 'ai');
            result.saved = true; result.findingId = id;
          }
          return safeClone(result);
        }
        case 'save_finding': {
          const id = addFinding(args.title || 'Находка', args.type || 'other', args.data, 'ai');
          return { saved: true, id };
        }
        case 'save_snippet': {
          if (!args.code || typeof args.code !== 'string' || !args.code.trim())
            return { error: 'save_snippet: пустой код' };
          const lang = String(args.language || 'js').toLowerCase();
          const id = addFinding(args.title || 'Сниппет', 'code', {
            language: lang,
            code: String(args.code),
            note: args.note || ''
          }, 'ai');
          return { saved: true, id, note: 'Сниппет сохранён во вкладку «Находки» (тип code)' };
        }
        case 'suggest_replies': {
          // кнопки-варианты под последним ответом; в историю модели НЕ пишем
          const items = Array.isArray(args.items) ? args.items
            .map(s => String(s || '').trim().slice(0, 120))
            .filter(Boolean).slice(0, 4) : [];
          if (!items.length) return { error: 'suggest_replies: нужен массив items (1-4 коротких варианта следующего запроса)' };
          aiSuggestions = items;
          dbg('tool', 'suggest_replies: ' + items.length + ' варианта(ов)');
          return { ok: true, note: 'Варианты показаны пользователю кнопками под ответом' };
        }
        case 'read_file': {
          // поиск по заголовку находки и имени файла (title = имя без расширения)
          const q = String(args.name || '').trim().toLowerCase();
          if (!q) return { error: 'read_file: укажи name' };
          const files = findings.filter(f => f.type === 'code' && f.data && typeof f.data.code === 'string');
          const matches = files.filter(f => {
            const title = String(f.title || '').toLowerCase();
            const langs = ['js', 'css', 'html', 'json', 'txt', 'md'];
            const lang = String(f.data.language || '').toLowerCase();
            const fullNames = langs.map(l => title + '.' + l);
            return title.includes(q) || fullNames.some(n => n === q) ||
              (q.includes('.') && title + '.' + lang === q);
          });
          if (!matches.length) {
            return { error: 'Файл не найден: ' + args.name + '. Доступны: ' +
              (files.map(f => f.title + '.' + (f.data.language || 'txt')).join(', ') || '— импортируй через ⬆ импорт во вкладке «Находки»') };
          }
          if (matches.length > 1)
            return { ambiguous: true, matches: matches.map(f => f.title + '.' + (f.data.language || 'txt')), note: 'Уточни имя' };
          const f = matches[0];
          return { name: f.title, language: f.data.language || 'txt', code: f.data.code, note: f.data.note || '' };
        }
        case 'navigate': {
          const target = args.url || location.href;
          persistNow(true); // синхронно: перезагрузка убьёт debounce-таймер
          const wait = args.waitMs || 4000;
          // даём модели подтверждение до фактической перезагрузки
          setTimeout(() => { location.href = target; }, 300);
          return { navigating: true, url: target, note: 'Страница перезагрузится через 300мс. Дождись ~' + wait + 'мс, затем исследуй DOM заново. netLog/findings сохранены автоматически.' };
        }
        case 'interact': {
          const act = args.action;
          const deadline = Date.now() + 30000; // общий лимит на любое действие 30с
          if (act === 'scroll') {
            const times = clamp(args.scrollTimes || 3, 1, 10);
            for (let i = 0; i < times; i++) {
              if (toolAborted) return { error: 'прервано пользователем' };
              if (Date.now() > deadline) return { scrolled: true, partial: true, times: i, note: 'достигнут лимит 30с' };
              window.scrollBy(0, Math.round(innerHeight * 0.9));
              await new Promise(r => setTimeout(r, 700));
            }
            return { scrolled: true, times, docHeight: document.documentElement.scrollHeight };
          }
          const el = args.selector ? document.querySelector(args.selector) : null;
          if (!el) return { error: 'элемент не найден: ' + args.selector };
          if (act === 'click') {
            el.scrollIntoView({ block: 'center' });
            el.click();
            await new Promise(r => setTimeout(r, Math.min(800, deadline - Date.now())));
            return { clicked: true, selector: args.selector };
          }
          if (act === 'set_input') {
            el.focus();
            el.value = args.value || '';
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { set: true, selector: args.selector, value: args.value };
          }
          if (act === 'submit') {
            const form = el.tagName === 'FORM' ? el : el.form;
            if (!form) return { error: 'форма не найдена от ' + args.selector };
            persistNow(true); // синхронно: submit может перезагрузить страницу
            form.submit();
            return { submitted: true, action: form.action, note: 'Форма отправлена — страница может перезагрузиться, netLog/findings сохранены.' };
          }
          if (act === 'hover') {
            el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            await new Promise(r => setTimeout(r, 500));
            return { hovered: true };
          }
          return { error: 'неизвестное действие: ' + act };
        }
        case 'snapshot_diff': {
          const makeSnap = () => ({
            url: location.href, ts: Date.now(),
            domCounts: (() => {
              const c = {};
              for (const t of ['form', 'input', 'iframe', 'img', 'a', 'button', 'script'])
                c[t] = document.querySelectorAll(t).length;
              return c;
            })(),
            hiddenFields: collectHidden(),
            storage: collectStorage(),
            globals: Object.keys(collectGlobals().special),
            bodyHash: (document.body ? document.body.innerHTML.length : 0)
          });
          if (args.mode === 'diff') {
            const prev = window.__smxSnap;
            if (!prev) return { error: 'сначала сделай снимок (mode: make)' };
            const cur = makeSnap();
            const diff = {};
            for (const k of Object.keys(cur)) {
              if (k === 'ts') continue;
              const a = JSON.stringify(prev[k]), b = JSON.stringify(cur[k]);
              if (a !== b) diff[k] = { before: prev[k], after: cur[k] };
            }
            window.__smxSnap = cur;
            return { changed: Object.keys(diff), diff: safeClone(diff) };
          }
          window.__smxSnap = makeSnap();
          return { snapshotTaken: true, summary: safeClone(window.__smxSnap) };
        }
        case 'inspect_iframes': {
          const frames = Array.from(document.querySelectorAll('iframe')).map((fr, i) => {
            const info = { index: i, src: fr.src || '', title: fr.title || '', name: fr.name || '', sameOrigin: false };
            try {
              const d = fr.contentDocument;
              if (d && d.body) {
                info.sameOrigin = true;
                info.title = info.title || (d.title || '');
                info.elementCount = d.querySelectorAll('*').length;
                info.hiddenFields = Array.from(d.querySelectorAll('input[type=hidden]'))
                  .slice(0, 30).map(el => ({ name: el.name, value: shortStr(el.value, 100) }));
                const dataEls = Array.from(d.querySelectorAll('*')).filter(el => {
                  for (const a of el.attributes) if (a.name.startsWith('data-')) return true;
                  return false;
                }).slice(0, 20);
                info.dataAttrElements = dataEls.map(selOf);
              }
            } catch (e) { info.crossOriginNote = 'нет доступа (cross-origin)'; }
            return info;
          });
          return { count: frames.length, frames: safeClone(frames) };
        }
        case 'inject_css': {
          const st = document.createElement('style');
          st.setAttribute('data-smx-inject', '');
          st.textContent = String(args.css || '');
          (document.head || document.documentElement).appendChild(st);
          return { injected: 'css', length: st.textContent.length };
        }
        case 'inject_html': {
          const mode = args.mode || 'append';
          const target = args.selector ? document.querySelector(args.selector) : document.body;
          if (!target) return { error: 'элемент не найден: ' + args.selector };
          if (mode === 'remove') {
            const removed = target.outerHTML.length;
            target.setAttribute('data-smx-inject-el', '');
            target.remove();
            return { removed: true, selector: args.selector, size: removed };
          }
          const tpl = document.createElement('template');
          tpl.innerHTML = String(args.html || '');
          const nodes = Array.from(tpl.content.childNodes).filter(n => n.nodeType === 1 || (n.nodeType === 3 && n.textContent.trim()));
          nodes.forEach(n => n.setAttribute && n.setAttribute('data-smx-inject-el', ''));
          if (mode === 'replace') { target.replaceWith(...nodes); }
          else if (mode === 'prepend') { target.prepend(...nodes); }
          else { target.append(...nodes); }
          return { injected: 'html', mode, selector: args.selector || 'body', nodes: nodes.length };
        }
         case 'inject_js': {
          if (!args.code || typeof args.code !== 'string' || !args.code.trim())
            return { error: 'inject_js: пустой code. Обязательный параметр code — строка с JS-кодом. Не передавай код в других полях.' };
          if (hasInfiniteLoop(args.code)) {
            dbg('warn', 'inject_js отклонён гардом', args.code);
            return { error: 'inject_js отклонён: while(true)/for(;;) без break/return — это зависнет вкладкой. Используй цикл с конечным счётчиком.' };
          }
          const helpers = 'const $H=window.$H||{}, $=$H.$, $$=$H.$$, deepData=$H.deepData, ' +
            'globals=$H.globals, findInResponses=$H.findInResponses, netLog=$H.netLog, ' +
            'http=$H.http; ';
          const src = instrumentCode(args.code);
          if (src !== args.code) dbg('info', 'inject_js инструментирован (guard в циклах)');
          beginToolWindow(25000);
          let r;
          try { r = await withTimeout(window.eval(GUARD_SRC + '(async function(){ ' + helpers + src + ' })()'), 20000, 'inject_js'); }
          finally { endToolWindow(); }
          const ms = Date.now() - t0;
          if (!r.ok) { dbg('warn', 'inject_js таймаут 20с', args.code); return { error: 'inject_js: таймаут 20с — обработчики могли навеситься, но код не завершился' }; }
          dbg('tool', 'inject_js ok · ' + ms + 'мс');
          return safeClone(r.value);
        }
        case 'revert_injects': {
          const styles = document.querySelectorAll('style[data-smx-inject]').length;
          document.querySelectorAll('style[data-smx-inject]').forEach(n => n.remove());
          const els = document.querySelectorAll('[data-smx-inject-el]').length;
          document.querySelectorAll('[data-smx-inject-el]').forEach(n => n.remove());
          return { reverted: true, stylesRemoved: styles, elementsRemoved: els, note: 'JS-обработчики могли остаться — для полного сброса перезагрузи страницу' };
        }
        case 'take_screenshot':
          return { error: 'take_screenshot отключён пользователем. Проверяй визуальные правки через query_dom/snapshot_diff и описывай словами.' };
        default: return { error: 'unknown tool: ' + name };
      }
    } catch (e) {
      return abortOrError(e, name || 'tool');
    } finally {
      endToolWindow();
    }
  }

  /* ------------------------------------------------------------ AI chat UI */

  const aiHistory = [{ role: 'system', content: SYSTEM_PROMPT }];
  let aiBusy = false;
  const pendingImages = []; // dataURL скриншотов для следующего запроса
  let thinkTrail = []; // [{html}] — живая лента вызовов инструментов текущего раунда
  let aiLiveRef = null; // { log, input, attachActions } — точка входа в живой UI
  let aiDraft = ''; // черновик запроса — переживает пересборку панели и перезагрузку
  let aiSuggestions = null; // кнопки-варианты (suggest_replies) к последнему ответу агента
  try { aiDraft = String(GM_getValue('supermixer_draft', '') || ''); } catch (e) { /* ignore */ }
  function saveDraft() {
    try {
      if (aiDraft) GM_setValue('supermixer_draft', aiDraft.slice(0, 10000));
      else GM_deleteValue('supermixer_draft');
    } catch (e) { /* ignore */ }
  }

  /* --- markdown-lite + подсветка кода (модульный уровень) ------------------ */

  function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  // простая подсветка JS/JSON: строки, числа, ключевые слова, комментарии
  function highlightCode(code) {
    let out = '', i = 0;
    const src = String(code);
    const KW = /\b(const|let|var|function|return|if|else|for|while|of|in|new|await|async|class|try|catch|throw|typeof|instanceof|null|undefined|true|false|this|null)\b/;
    while (i < src.length) {
      const ch = src[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        let j = i + 1;
        while (j < src.length && src[j] !== ch) { if (src[j] === '\\') j++; j++; }
        out += '<span class="tok-str">' + esc(src.slice(i, j + 1)) + '</span>'; i = j + 1; continue;
      }
      if (ch === '/' && src[i + 1] === '/') {
        let j = src.indexOf('\n', i); if (j < 0) j = src.length;
        out += '<span class="tok-com">' + esc(src.slice(i, j)) + '</span>'; i = j; continue;
      }
      if (/[0-9]/.test(ch) && !/[\w$]/.test(src[i - 1] || '')) {
        let j = i; while (j < src.length && /[0-9.eExXa-fA-F]/.test(src[j])) j++;
        out += '<span class="tok-num">' + esc(src.slice(i, j)) + '</span>'; i = j; continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i; while (j < src.length && /[\w$]/.test(src[j])) j++;
        const word = src.slice(i, j);
        out += KW.test(word) ? '<span class="tok-kw">' + esc(word) + '</span>' : esc(word);
        i = j; continue;
      }
      out += esc(ch); i++;
    }
    return out;
  }

  // markdown-lite: ```блоки```, `инлайн`, **жирный**, *курсив*, заголовки, списки, таблицы
  function mdRender(text) {
    const t = String(text);
    const blocks = [];
    let s = t.replace(/```(\w*)\n?([\s\S]*?)```/g, (m, lang, code) => {
      blocks.push('<pre class="smx-code">' + highlightCode(code.replace(/\n$/, '')) + '</pre>');
      return '\u0000B' + (blocks.length - 1) + '\u0000';
    });
    s = esc(s);
    // таблицы
    s = s.replace(/(^\|.+\|\n\|[-: |]+\|\n(?:\|.*\|\n?)*)/gm, (m) => {
      const rows = m.trim().split('\n');
      const cells = r => r.split('|').slice(1, -1).map(c => c.trim());
      let html = '<table class="smx-table"><tr>' + cells(rows[0]).map(c => '<th>' + c + '</th>').join('') + '</tr>';
      for (let i = 2; i < rows.length; i++) html += '<tr>' + cells(rows[i]).map(c => '<td>' + c + '</td>').join('') + '</tr>';
      return html + '</table>';
    });
    s = s.replace(/^###\s?(.+)$/gm, '<div class="smx-h3">$1</div>')
         .replace(/^##\s?(.+)$/gm, '<div class="smx-h2">$1</div>')
         .replace(/^#\s?(.+)$/gm, '<div class="smx-h2">$1</div>')
         .replace(/\*\*([^*\n]+)\*\*/g, '<b class="smx-b">$1</b>')
         .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?]|$)/g, '$1<i>$2</i>')
         .replace(/`([^`\n]+)`/g, '<code class="smx-inline-code">$1</code>')
         .replace(/^\s*[-*]\s+(.+)$/gm, '<div class="smx-li">• $1</div>')
         .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" class="smx-link">$1</a>');
    s = s.replace(/\u0000B(\d+)\u0000/g, (m, idx) => blocks[+idx]);
    return s;
  }

  function addMsgTo(log, role, text) {
    const cls = { user: 'user', assistant: 'assistant', tool: 'tool', error: 'error', info: 'info' }[role] || 'assistant';
    const m = h('div', { class: 'smx-msg ' + cls });
    m.append(h('span', { class: 'role', text: role }));
    if (role === 'assistant' || role === 'user') {
      const md = h('div', { class: 'smx-md' });
      md.innerHTML = mdRender(shortStr(text, 4000));
      m.append(md);
    } else {
      m.append(document.createTextNode(shortStr(text, 4000)));
    }
    log.append(m);
    return m;
  }

  // Полный перерендер чата из aiHistory + лента инструментов + лоадер.
  // Единый источник правды: что в aiHistory — то на экране.
  // кнопки-варианты (suggest_replies) — под последним ответом, клик = отправка запроса
  function renderSuggestions(log) {
    if (!log) return;
    log.querySelectorAll(':scope > .smx-suggest').forEach(n => n.remove());
    if (!aiSuggestions || !aiSuggestions.length || aiBusy) return;
    const wrap = h('div', { class: 'smx-suggest' });
    aiSuggestions.forEach(text => {
      const b = h('button', { text });
      b.addEventListener('click', () => {
        if (aiBusy) return;
        if (aiLiveRef && aiLiveRef.log === log && aiLiveRef.input) {
          aiLiveRef.input.value = text;
          aiLiveRef.input.dispatchEvent(new Event('change'));
          if (aiLiveRef.input.__smxSend) aiLiveRef.input.__smxSend();
        }
      });
      wrap.append(b);
    });
    log.append(wrap);
  }

  function renderChatInto(log, attachActions, onEditRegen) {
    const wasAtBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    // сбрасываем _el: старые DOM-узлы больше не нужны, пусть GC их соберёт
    aiHistory.forEach(m => { if (m && m._el) m._el = null; });
    log.textContent = '';
    aiHistory.forEach((m, idx) => {
      if (idx === 0 || m.role === 'system') return; // system не показываем
      if (m.role === 'user') {
        const um = addMsgTo(log, 'user', typeof m.content === 'string' ? m.content : '[+изображение]');
        m._el = um; // живая ссылка для текущего UI; чистится в renderChatInto/trimHistory
        if (attachActions) attachActions(um, m);
      } else if (m.role === 'assistant') {
        if (m.content && typeof m.content === 'string') addMsgTo(log, 'assistant', m.content);
        else if (m.tool_calls && m.tool_calls.length) {
          const t = h('div', { class: 'smx-msg assistant' },
            h('span', { class: 'role', text: 'assistant' }),
            h('span', { class: 'smx-muted', text: '🔧 ' + m.tool_calls.map(tc => tc.function && tc.function.name).join(', ') }));
          log.append(t);
        }
      } else if (m.role === 'tool') {
        const t = h('div', { class: 'smx-msg tool' });
        const d = h('details', { class: 'smx-tool-out' });
        d.append(h('summary', { text: '🔧 результат (' + String(m.content || '').length + ' симв.)' }));
        const pre = h('pre', { class: 'smx-code', style: 'max-height:200px' });
        pre.textContent = String(m.content || '').slice(0, 3000);
        d.append(pre); t.append(d); log.append(t);
      } else if (m.role === 'error') {
        addMsgTo(log, 'error', String(m.content || ''));
      }
    });

    appendTailWidgets(log);
    renderSuggestions(log);
    log.__smxCount = aiHistory.filter(m => m.role !== 'system').length;

    if (wasAtBottom) log.scrollTop = log.scrollHeight;
  }

  // Ядро цикла агента — на уровне модуля (работает и до первого открытия панели)
  // ui: {setBusy, isAborted, onConfigMissing} — хуки UI.
  async function rerunCore(ui) {
    if (aiBusy) return;
    if (!aiCfg.baseUrl || !aiCfg.key || !aiCfg.model) { if (ui && ui.onConfigMissing) ui.onConfigMissing(); return; }
    const setBusy = (b) => { aiBusy = b; if (ui && ui.setBusy) ui.setBusy(b); refreshLiveChat(); };
    setBusy(true);
    abortedGlobal = false;
    toolAborted = false;
    setAttr(SMX_ABORT_ATTR, '0');
    const isAborted = () => abortedGlobal || toolAborted;
    try {
      let roundsDone = 0;
      const roundLimit = Number(aiCfg.roundLimit) || 120;
      for (let round = 0; round < roundLimit && !isAborted(); round++) {
        roundsDone = round;
        let msg;
        try { msg = await aiRequest(); }
        catch (err) {
          aiHistory.push({ role: 'error', content: String(err.message || err) });
          chatVer++; dirty.chat = true;
          refreshLiveChat();
          break;
        }

        // Stop во время await aiRequest: если пушить msg с tool_calls, история
        // останется с осиротевшими tool_calls (без tool-ответов) → 400 от API.
        // Пушим только текстовые ответы; инструментные — отбрасываем.
        if (isAborted() && msg.tool_calls && msg.tool_calls.length && !msg.content) {
          dbg('warn', 'Stop во время запроса: инструментный ответ модели отброшен (иначе — осиротевшие tool_calls)');
          break;
        }

        aiHistory.push(msg);
        chatVer++; dirty.chat = true;
        refreshLiveChat();

        if (msg.tool_calls && msg.tool_calls.length) {
          for (const tc of msg.tool_calls) {
            if (isAborted()) break;
            const fn = tc.function;
            const args = tryJSON(fn.arguments || '{}') || {};
            let result;
            try { result = await aiRunTool(fn.name, args); }
            catch (e) { result = { error: String(e && e.message || e).slice(0, 300) }; }
            // JSON.stringify(undefined) === undefined — run_js без return; приводим к строке всегда
            const resultText = JSON.stringify(result) ?? 'undefined';
            thinkTrail.push('<span class="smx-think-call">🔧 ' + esc(fn.name) + '</span>(' + esc(shortStr(JSON.stringify(args), 140)) + ')' +
              '<div class="smx-tool-out"><details><summary>↳ ' + resultText.length + ' симв.</summary><pre class="smx-code" style="max-height:240px">' + highlightCode(resultText.slice(0, 8000)) + '</pre></details></div>');
            if (thinkTrail.length > 200) thinkTrail.shift(); // кеп ленты раунда
            // в историю модели — компактнее (8 КБ), UI показывает больше
            aiHistory.push({ role: 'tool', tool_call_id: tc.id, content: resultText.slice(0, 8000) });
            chatVer++; dirty.chat = true;
            refreshLiveChat();
          }
          if (isAborted()) break;
          trimHistory();
          persistState();
          continue;
        }

        if (msg.content) {
          trimHistory();
          persistState();
          break;
        }
        // пустой ответ (нет ни content, ни tool_calls) — продолжаем опрос модели
      }

      // финальное резюме, если модель так и не дала текстового ответа
      const last = aiHistory[aiHistory.length - 1];
      const finished = last && last.role === 'assistant' && typeof last.content === 'string' && last.content.trim();
      if (!finished) {
        let note;
        if (abortedGlobal) note = 'Остановлено пользователем';
        else if (toolAborted) note = 'Инструменты прерваны (Stop) — ответ не получен.';
        else if (roundsDone >= (Number(aiCfg.roundLimit) || 120) - 1) note = 'Достигнут лимит раундов инструментов (' + (Number(aiCfg.roundLimit) || 120) + ') без финального ответа модели. Результаты — в ленте вызовов выше; спроси «итоги?» чтобы получить сводку.';
        else note = 'Модель завершилась без текстового ответа. Результаты инструментов — в ленте выше; спроси «итоги?» чтобы получить сводку.';
        aiHistory.push({ role: 'error', content: note });
        chatVer++; dirty.chat = true;
        persistState();
      }
    } catch (fatalErr) {
      // страховка: любое непойманное исключение в цикле больше не глушит ответ молча
      dbg('error', 'цикл агента упал: ' + String(fatalErr && fatalErr.stack || fatalErr).slice(0, 800));
      try {
        aiHistory.push({ role: 'error', content: 'Внутренняя ошибка цикла (ответ мог быть неполным): ' + String(fatalErr && fatalErr.message || fatalErr) });
        chatVer++; dirty.chat = true;
        persistState();
      } catch (e) { /* даже это не должно ронять busy-сброс */ }
    } finally {
      // сначала сброс busy (persistChatNow при aiBusy откладывает запись),
      // затем досохраняем всё, что накопил раунд
      setBusy(false);
      thinkTrail = [];
      aiSuggestions = null; // варианты даёт только финальный suggest_replies текущего раунда
      pendingImages.length = 0; // тяжёлые dataURL не переживают раунд
      try { persistNow(); } catch (e) { /* ignore */ }
      refreshLiveChat(); // страховка
    }
  }

  let abortedGlobal = false;
  // провязка UI-хуков; до первой сборки панели — прогон без UI
  let rerunGlobal = () => rerunCore(null);
  window.__smxAbort = () => { abortedGlobal = true; abortTools(); };

  // перерисовать живую вкладку AI, если она сейчас на экране
  // incremental=true — дорисовываем только новые сообщения (по метке log.__smxCount), без полного ререндера
  function refreshLiveChat() {
    if (!(aiLiveRef && aiLiveRef.log && document.body.contains(aiLiveRef.log))) return false;
    const { log, attachActions } = aiLiveRef;
    const historyMsgs = aiHistory.filter(m => m.role !== 'system');
    const rendered = log.__smxCount;
    if (rendered != null && rendered <= historyMsgs.length && log.childNodes.length) {
      // инкрементальный путь: дорисовываем сообщения с индекса rendered, освежаем хвост-виджеты
      for (let i = log.childNodes.length - 1; i >= 0; i--) {
        const n = log.childNodes[i];
        if (n.classList && (n.classList.contains('smx-think') || (n.classList.contains('smx-msg') && n.classList.contains('info')))) n.remove();
        else break;
      }
      const wasAtBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
      for (let i = rendered; i < historyMsgs.length; i++) {
        const m = historyMsgs[i];
        if (m.role === 'user') {
          const um = addMsgTo(log, 'user', typeof m.content === 'string' ? m.content : '[+изображение]');
          m._el = um; // живая ссылка для текущего UI; чистится в renderChatInto/trimHistory
          if (attachActions) attachActions(um, m);
        } else if (m.role === 'assistant') {
          if (m.content && typeof m.content === 'string') addMsgTo(log, 'assistant', m.content);
          else if (m.tool_calls && m.tool_calls.length) {
            const t = h('div', { class: 'smx-msg assistant' },
              h('span', { class: 'role', text: 'assistant' }),
              h('span', { class: 'smx-muted', text: '🔧 ' + m.tool_calls.map(tc => tc.function && tc.function.name).join(', ') }));
            log.append(t);
          }
        } else if (m.role === 'tool') {
          const t = h('div', { class: 'smx-msg tool' });
          const d = h('details', { class: 'smx-tool-out' });
          d.append(h('summary', { text: '🔧 результат (' + String(m.content || '').length + ' симв.)' }));
          const pre = h('pre', { class: 'smx-code', style: 'max-height:200px' });
          pre.textContent = String(m.content || '').slice(0, 3000);
          d.append(pre); t.append(d); log.append(t);
        } else if (m.role === 'error') {
          addMsgTo(log, 'error', String(m.content || ''));
        }
      }
      appendTailWidgets(log);
      renderSuggestions(log);
      log.__smxCount = historyMsgs.length; // сколько сообщений уже нарисовано
      if (wasAtBottom) log.scrollTop = log.scrollHeight;
      return true;
    }
    renderChatInto(log, attachActions);
    return true;
  }

  // хвост-виджеты: лента инструментов текущего раунда + лоадер.
  // Инкрементально: дорисовываем только новые элементы thinkTrail (метка на списке)
  function appendTailWidgets(log) {
    if (thinkTrail.length) {
      let wrap = log.querySelector(':scope > .smx-think');
      let list, cnt;
      if (!wrap || wrap.__smxTrailCount == null) {
        wrap = h('details', { class: 'smx-think' });
        cnt = h('span', { class: 'smx-think-count' });
        const sum = h('summary');
        sum.append(aiBusy ? h('span', { class: 'smx-think-dots' }, h('i'), h('i'), h('i')) : document.createTextNode('Разведка — '), cnt);
        list = h('div', { class: 'smx-think-list' });
        wrap.append(sum, list, h('div', { class: 'smx-think-fade' }));
        wrap.__smxTrailCount = 0;
        log.append(wrap);
      } else {
        list = wrap.querySelector('.smx-think-list');
        cnt = wrap.querySelector('.smx-think-count');
        const sum = wrap.querySelector('summary');
        if (sum && aiBusy && !sum.querySelector('.smx-think-dots'))
          sum.prepend(h('span', { class: 'smx-think-dots' }, h('i'), h('i'), h('i')));
      }
      const from = wrap.__smxTrailCount;
      for (let i = from; i < thinkTrail.length; i++) {
        const row = h('div', { class: 'smx-think-item' });
        row.innerHTML = thinkTrail[i];
        list.append(row);
      }
      wrap.__smxTrailCount = thinkTrail.length;
      cnt.textContent = thinkTrail.length + ' вызовов';
    }
    if (aiBusy) {
      log.append(h('div', { class: 'smx-msg info' },
        h('span', { class: 'smx-think-dots' }, h('i'), h('i'), h('i')), ' агент обрабатывает…'));
    }
  }

  function aiRequest() {
    const url = aiCfg.baseUrl.replace(/\/+$/, '') + '/chat/completions';
    // изображения прикрепляем к последнему user-сообщению (формат OpenAI vision)
    // служебные роли (error) — только для UI, в API не идут
    const messages = aiHistory.filter(m => ['system', 'user', 'assistant', 'tool'].includes(m.role)).slice();
    // агентность могла измениться в настройках после старта сессии — освежаем system
    if (messages.length) messages[0] = { role: 'system', content: effectiveSystemPrompt() };
    if (pendingImages.length && messages.length > 1) {
      const lastIdx = (() => { for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') return i; return -1; })();
      if (lastIdx > -1 && typeof messages[lastIdx].content === 'string') {
        messages[lastIdx] = {
          role: 'user',
          content: [{ type: 'text', text: messages[lastIdx].content },
            ...pendingImages.splice(0).map(d => ({ type: 'image_url', image_url: { url: d } }))]
        };
      } else pendingImages.length = 0;
    }
    const payload = {
      model: aiCfg.model,
      messages,
      tools: AI_TOOLS,
      tool_choice: 'auto',
      temperature: aiCfg.temperature != null ? Number(aiCfg.temperature) : 0.2,
      max_tokens: Number(aiCfg.maxTokens) || 4096
    };
    return gmFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + aiCfg.key },
      body: JSON.stringify(payload)
    }).then(({ ok, status, text }) => {
      const data = tryJSON(text);
      if (!ok || !data || !data.choices || !data.choices[0])
        throw new Error('API ' + status + ': ' + shortStr(text, 300));
      return data.choices[0].message;
    });
  }

  function buildAI(container) {
    const log = h('div', { class: 'smx-chat' });
    const input = h('input', { class: 'smx-search', placeholder: 'Спроси ИИ: «найди все скрытые поля», «какой API отдаёт карточки товаров», «вытащи все токены»…' });
    input.value = aiDraft; // черновик переживает переключение вкладок и пересборку панели
    const send = h('button', { class: 'smx-btn primary' }, '➤');
    const stop = h('button', { class: 'smx-btn', style: 'display:none' }, '■');

    function setBusy(busy) {
      aiBusy = busy;
      send.disabled = busy;
      send.style.display = busy ? 'none' : '';
      stop.style.display = busy ? '' : 'none';
      refreshLiveChat();
    }

    stop.addEventListener('click', () => {
      abortedGlobal = true; abortTools();
      pendingImages.length = 0;
      thinkTrail = [];
      // aiBusy/«Остановлено» НЕ трогаем здесь: живой цикл ещё работает и сам
      // корректно завершится по флагу прерывания (finally сбросит busy, цикл
      // добавит финальное сообщение). Иначе — два параллельных цикла агента
      // и порча истории (осиротевшие tool_call_id → 400 от API).
      persistState();
      dbg('warn', 'Stop: прерывание раунда пользователем');
    });

    // кнопка редактирования под user-сообщением; ⟳ — регенерация ответа
    function attachMsgActions(userEl, histMsg) {
      const bar = h('div', { class: 'smx-actions' },
        h('button', { class: 'smx-btn smx-mini', title: 'Редактировать и отправить заново' }, '✎ править'),
        h('button', { class: 'smx-btn smx-mini', title: 'Перегенерировать ответ' }, '⟳ заново'));
      const [editBtn, regenBtn] = bar.querySelectorAll('button');
      editBtn.addEventListener('click', () => {
        if (aiBusy) { toast('Дождись окончания раунда или нажми ■'); return; }
        const idx = aiHistory.indexOf(histMsg);
        if (idx > -1) aiHistory.length = idx;
        chatVer++; dirty.chat = true;
        refreshLiveChat();
        input.value = histMsg && typeof histMsg.content === 'string' ? histMsg.content : '';
        aiDraft = input.value;
        saveDraft();
        input.focus();
      });
      regenBtn.addEventListener('click', () => {
        if (aiBusy) { toast('Дождись окончания раунда или нажми ■'); return; }
        const idx = aiHistory.indexOf(histMsg);
        if (idx > -1) aiHistory.length = idx + 1; // user остаётся, ответ срезан
        chatVer++; dirty.chat = true;
        thinkTrail = [];
        refreshLiveChat();
        rerun();
      });
      userEl.append(bar);
      return bar;
    }

    async function rerun() {
      await rerunCore({
        setBusy: setBusy,
        onConfigMissing: openSettings
      });
    }
    rerunGlobal = rerun;

    // черновик запроса: переживает переключение вкладок и пересборку панели
    input.addEventListener('input', () => { aiDraft = input.value; saveDraft(); });
    input.addEventListener('change', () => { aiDraft = input.value; saveDraft(); });

    let lastEnter = 0;
    async function converse() {
      const now = Date.now();
      if (now - lastEnter < 300) return; // debounce двойного Enter/клика
      lastEnter = now;
      const q = input.value.trim();
      if (!q || aiBusy) return;
      if (!aiCfg.baseUrl || !aiCfg.key || !aiCfg.model) { openSettings(); return; }
      input.value = '';
      aiDraft = '';
      aiSuggestions = null; // старые варианты сбрасываем — пользователь задал свой вопрос
      saveDraft();
      aiHistory.push({ role: 'user', content: q });
      chatVer++; dirty.chat = true;
      refreshLiveChat();
      await rerun();
    }

    send.addEventListener('click', converse);
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') converse(); });
    input.__smxSend = converse; // кнопки-варианты (suggest_replies) дергают сабмит

    // новая сессия: полный сброс чата (находки/инжекты/логи не трогаем)
    const newSession = h('button', { class: 'smx-btn', title: 'Очистить историю чата и начать новую сессию (находки и инжекты сохранятся)' }, '⟲');
    newSession.addEventListener('click', async () => {
      if (aiBusy) { toast('Дождись окончания раунда или нажми ■'); return; }
      if (aiHistory.length <= 1) { toast('История уже пуста'); return; }
      if (!await styledConfirm('Новая сессия', 'Начать новую сессию? История чата будет очищена (находки, инжекты и логи останутся).', 'Начать')) return;
      abortTools(); // страховка от хвостов
      aiHistory.length = 0;
      aiHistory.push({ role: 'system', content: SYSTEM_PROMPT });
      thinkTrail = [];
      aiSuggestions = null;
      pendingImages.length = 0;
      chatVer++; dirty.chat = true;
      try {
        GM_setValue(PERSIST_CHAT, '[]');
        GM_setValue(PERSIST_CHAT + '_ver', String(chatVer));
      } catch (e) { /* ignore */ }
      persistNow(); // зафиксировать пустой чат, чтобы restore не вернул старый
      refreshLiveChat();
      // приветствие + сброс инкрементальной метки (иначе лог висит пустым до первого сообщения)
      if (log.__smxCount != null) {
        addMsgTo(log, 'assistant', 'Готов. Новая сессия начата — страница передо мной, жду задачу.');
        log.__smxCount = 0;
        log.scrollTop = log.scrollHeight;
      }
      dbg('info', 'новая сессия: история чата очищена');
      toast('Новая сессия — история очищена');
      input.focus();
    });

    container.append(log, h('div', { class: 'smx-inputrow' }, newSession, input, send, stop));

    // регистрируем живой UI: теперь rerun всегда рисует в актуальный log
    aiLiveRef = { log, attachActions: attachMsgActions, input, send };

    // восстановление UI из aiHistory (первая загрузка или пересборка панели).
    // chatRestored: ранний init уже вызывал restoreChat; повторный вызов здесь
    // заменял бы память снапшотом стора (перекрывая более свежую локальную историю)
    // и накручивал chatVer — глухая дыра для затирания чужого чата.
    if (aiHistory.length === 1 && !chatRestored) restoreChat();
    chatRestored = true;
    if (safeMode)
      addMsgTo(log, 'error', 'SAFE MODE: net-хук выключен, автоприменение инъекций выключено. Выключить: меню Tampermonkey → «ZloyJS: ВЫКЛЮЧИТЬ safe mode» + перезагрузка.');
    if (aiHistory.length === 1) {
      addMsgTo(log, 'assistant', 'Готов. Я вижу эту страницу и жду задачу: скрытые поля, токены, API, структуры данных — спрашивай, найду и сохраню в «Находки».');
      log.__smxCount = 0; // приветствие — не из истории; инкремент начнётся с 0
    }
    else if (aiHistory.length > 1)
      renderChatInto(log, attachMsgActions);

    log.scrollTop = log.scrollHeight;
  }

  function openSettings() {
    const b = h('div', { class: 'smx-modal-body' });
    const urlIn = h('input', { value: aiCfg.baseUrl || 'https://api.deepseek.com/v1', placeholder: 'https://api.deepseek.com/v1' });
    const keyIn = h('input', { value: aiCfg.key || '', placeholder: 'sk-… (для Ollama можно любой)' });
    const modelIn = h('input', { value: aiCfg.model || 'deepseek-chat', placeholder: 'deepseek-chat' });
    const tempIn = h('input', { value: String(aiCfg.temperature != null ? aiCfg.temperature : 0.2) });
    const maxIn = h('input', { value: String(aiCfg.maxTokens || 4096) });
    const roundsIn = h('input', { value: String(aiCfg.roundLimit || 120) });
    const autoSel = h('select', {},
      h('option', { value: 'strict' }, 'Ровно то, о чём спросили'),
      h('option', { value: 'expand' }, 'Исследовать смежное в рамках задачи'));
    autoSel.value = aiCfg.autonomy === 'expand' ? 'expand' : 'strict';
    const proChk = h('input', { type: 'checkbox' }); proChk.checked = aiCfg.proactivity !== false;
    const langSel = h('select', {},
      h('option', { value: 'ru' }, 'Русский'),
      h('option', { value: 'en' }, 'English'));
    langSel.value = aiCfg.language === 'en' ? 'en' : 'ru';
    const sugChk = h('input', { type: 'checkbox' }); sugChk.checked = aiCfg.suggestions !== false;
    const debugChk = h('input', { type: 'checkbox' }); debugChk.checked = !!aiCfg.debug;
    const promptTa = h('textarea', { rows: 10, style: 'width:100%;font:11px monospace;background:#0e1013;color:#cfd6e4;border:1px solid #2a2e34;border-radius:6px;padding:6px' });
    promptTa.value = aiCfg.systemPrompt || ''; promptTa.placeholder = 'Пусто = дефолтный промпт + переключатели вкладки «Агентность». Заполнен = полная замена.';
    const promptReset = h('button', { class: 'smx-btn' }, 'Сбросить к дефолту');
    promptReset.addEventListener('click', () => { promptTa.value = ''; toast('Промпт сброшен к дефолту (сохрани настройки)'); });

    // компактная строка поля: подпись + контрол
    const row = (label, ctrl) => h('div', { class: 'smx-set-row' },
      h('span', { class: 'smx-set-label', text: label }), ctrl);
    // компактная строка чекбокса: клик по всей строке переключает
    const chkRow = (chk, label, hint) => h('label', { class: 'smx-set-chk', title: hint || '' }, chk,
      h('span', { text: label }));
    const hintRow = (text) => h('div', { class: 'smx-muted', style: 'margin:-4px 0 0 0', text });

    // ---- вкладка «Подключение»
    const tabConn = h('div', { class: 'smx-set-page' },
      row('Base URL', urlIn),
      hintRow('Напрямую к API: api.openai.com/v1, api.deepseek.com/v1, http://localhost:11434/v1 (Ollama), openrouter.ai/api/v1. Прокси не нужен — CSP/CORS не мешают.'),
      row('API-ключ', keyIn),
      row('Модель', modelIn),
      row('Temperature', tempIn),
      row('Max tokens', maxIn)
    );
    const testOut = h('div', { class: 'smx-muted', style: 'white-space:pre-wrap' });
    const testBtn = h('button', { class: 'smx-btn', style: 'align-self:flex-start' }, 'Тест подключения');
    testBtn.addEventListener('click', async () => {
      const base = urlIn.value.trim().replace(/\/+$/, '');
      const key = keyIn.value.trim(), model = modelIn.value.trim();
      testOut.textContent = '…проверяю';
      testOut.style.color = '#8b93a1';
      if (!base || !model) {
        testOut.textContent = '✗ Нужны Base URL и модель';
        testOut.style.color = '#f87171';
        return;
      }
      try {
        const { ok, status, text } = await gmFetch(base + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 5 })
        });
        const data = tryJSON(text);
        if (ok && data && data.choices) {
          const reply = (data.choices[0].message && data.choices[0].message.content) || '';
          testOut.textContent = reply
            ? '✓ Подключение ОК — модель "' + model + '" ответила: ' + JSON.stringify(shortStr(reply, 80))
            : '✓ Подключение ОК — модель "' + model + '" доступна (пустой ответ на ping — норма при max_tokens=5)';
          testOut.style.color = '#4ade80';
        } else {
          testOut.textContent = '✗ HTTP ' + status + ': ' + shortStr(text, 300);
          testOut.style.color = '#f87171';
        }
      } catch (err) {
        testOut.textContent = '✗ ' + String(err) + '\n(проверь Base URL; если Tampermonkey спросил про новый домен — разреши)';
        testOut.style.color = '#f87171';
      }
    });
    tabConn.append(testBtn, testOut);

    // ---- вкладка «Агентность»
    const tabAgent = h('div', { class: 'smx-set-page' },
      row('Автономность', autoSel),
      hintRow('«Смежное» — ИИ может исследовать соседние направления в рамках задачи, не только буквальный вопрос.'),
      row('Язык ответов', langSel),
      row('Лимит раундов инструментов', roundsIn),
      chkRow(proChk, 'Проактивно предлагать инъекции', 'ИИ сам предлагает изменить страницу (правило 11 промпта)'),
      chkRow(sugChk, 'Кнопки-варианты ответов', 'suggest_replies: 2–4 кнопки следующего шага под ответом'),
      chkRow(debugChk, 'Отладка (вкладка «Логи»)', 'Пишет отладочные логи и показывает вкладку «Логи»')
    );

    // ---- вкладка «Промпт»
    const tabPrompt = h('div', { class: 'smx-set-page' },
      h('div', { class: 'smx-muted', text: 'Системный промпт. Пусто = дефолт + переключатели вкладки «Агентность». Заполнен = полная замена (переключатели агентности не действуют, кроме «Отладки»).' }),
      promptTa,
      promptReset
    );

    // ---- таб-бар
    const pages = [['conn', 'Подключение', tabConn], ['agent', 'Агентность', tabAgent], ['prompt', 'Промпт', tabPrompt]];
    const tabBar = h('div', { class: 'smx-set-tabs' });
    pages.forEach(([id, label, page], i) => {
      const t = h('div', { class: 'smx-set-tab' + (i === 0 ? ' active' : ''), text: label });
      t.addEventListener('click', () => {
        tabBar.querySelectorAll('.smx-set-tab').forEach(x => x.classList.remove('active'));
        t.classList.add('active');
        pages.forEach(([, , p]) => { p.style.display = 'none'; });
        page.style.display = '';
      });
      tabBar.append(t);
      if (i > 0) page.style.display = 'none';
    });
    b.append(tabBar, ...pages.map(p => p[2]));
    openModal('AI settings', b, [
      h('button', { class: 'smx-btn primary', onclick: () => {
        aiCfg.baseUrl = urlIn.value.trim(); aiCfg.key = keyIn.value.trim();
        aiCfg.model = modelIn.value.trim(); aiCfg.temperature = tempIn.value.trim();
        aiCfg.maxTokens = maxIn.value.trim();
        aiCfg.roundLimit = Math.max(1, parseInt(roundsIn.value, 10) || 120);
        aiCfg.autonomy = autoSel.value;
        aiCfg.proactivity = proChk.checked;
        aiCfg.language = langSel.value;
        aiCfg.suggestions = sugChk.checked;
        aiCfg.debug = debugChk.checked;
        aiCfg.systemPrompt = promptTa.value.trim();
        dbgEnabled = !!aiCfg.debug; // обновить кеш флага отладки
        GM_setValue(AI_STORAGE, JSON.stringify(aiCfg));
        document.querySelectorAll('.smx-modal-bg').forEach(m => m.remove());
        toast('Настройки сохранены'); renderTab();
      } }, 'Save')
    ]);
  }

  const PERSIST_INJECTS = 'supermixer_injects';
  const injects = loadPersist(PERSIST_INJECTS, []); // {id,name,lang,code,enabled,ts}

  function saveInjects() {
    try { GM_setValue(PERSIST_INJECTS, JSON.stringify(injects.slice(-100))); } catch (e) { /* квота */ }
  }

  // применение инъекции к странице: js — через <script> в страницу (как вставка в DevTools),
  // css — через <style>. Помечаем data-smx-userinject для откката.
  // JS-инжекты инструментируются guard'ом: вечный while в сохранённом апгрейде
  // больше не может заморозить вкладку на каждой перезагрузке.
  function applyInject(inj) {
    try {
      if (inj.lang === 'css') {
        const st = document.createElement('style');
        st.setAttribute('data-smx-userinject', inj.id);
        st.textContent = inj.code;
        (document.head || document.documentElement).appendChild(st);
        dbg('info', 'инжект css применён: ' + inj.name + ' (' + inj.code.length + ' симв.)');
      } else {
        const s = document.createElement('script');
        s.setAttribute('data-smx-userinject', inj.id);
        // guard-обёртка: прерывает циклы по Stop; toolDeadline=0 — дедлайна нет (постоянный апгрейд)
        let src = inj.code;
        try { src = instrumentCode(inj.code); } catch (e) { src = inj.code; }
        if (src !== inj.code) dbg('info', 'инжект js инструментирован: ' + inj.name);
        s.textContent = GUARD_SRC + '\n' + src; // инлайн: выполнится в контексте страницы
        (document.head || document.documentElement).appendChild(s);
        dbg('info', 'инжект js применён: ' + inj.name + ' (' + inj.code.length + ' симв.)');
      }
      return true;
    } catch (e) {
      dbg('error', 'инжект не применился: ' + inj.name + ' — ' + String(e && e.message || e));
      return false;
    }
  }
  function removeInjectFromDom(injId) {
    document.querySelectorAll('[data-smx-userinject="' + injId + '"]').forEach(n => n.remove());
  }

  // Safe mode: аварийный рубильник (меню Tampermonkey) — без net-hook и автоприменения инъекций
  const SAFE_MODE_KEY = 'supermixer_safemode';
  const safeMode = !!GM_getValue(SAFE_MODE_KEY, false);

  // автоприменение включённых инъекций: сразу + страховка на случай,
  // когда document-idle сработал раньше готовности DOM (head/body отсутствуют)
  let injectsApplied = false;
  function applyEnabledInjects() {
    if (safeMode) { injectsApplied = true; return true; } // safe mode: не применяем
    if (!(document.head || document.documentElement)) return false;
    injectsApplied = true;
    injects.forEach(inj => { if (inj.enabled) applyInject(inj); });
    return true;
  }
  if (!applyEnabledInjects()) {
    const retry = () => { if (!injectsApplied) applyEnabledInjects(); };
    document.addEventListener('DOMContentLoaded', retry, { once: true });
    // крайний случай: DOMContentLoaded уже прошёл, а head так и не появился
    setTimeout(retry, 1000);
  }

  function detectLang(fileName, code) {
    const ext = (fileName.split('.').pop() || '').toLowerCase();
    if (ext === 'css') return 'css';
    if (ext === 'js' || ext === 'mjs' || ext === 'user.js') return 'js';
    if (/^\s*(\/\*|@charset|[\s\S]*\{[^}]*:[^}]*\})/.test(code) && !/function|=>|const |var |let /.test(code.slice(0, 500))) return 'css';
    return 'js';
  }

  function addInject(name, lang, code, enabled) {
    const inj = { id: 'inj' + Date.now() + Math.random().toString(36).slice(2, 5),
      name, lang, code, enabled: enabled !== false, ts: new Date().toISOString() };
    injects.push(inj);
    if (injects.length > 100) injects.shift();
    saveInjects();
    if (inj.enabled) applyInject(inj);
    return inj;
  }

  function removeInject(inj) {
    removeInjectFromDom(inj.id);
    const i = injects.indexOf(inj);
    if (i > -1) injects.splice(i, 1);
    saveInjects();
  }

  /* ---------------------------------------------------------- findings tab */

  let renderFindings = null;

  function buildFindings(container) {
    // импорт пользовательских файлов (js/css/html/json/txt) как сниппетов:
    // дальше на них можно ссылаться в чате с агентом («возьми файл X»)
    const importInput = h('input', { type: 'file', accept: '.js,.css,.html,.json,.txt,.md', multiple: '' });
    importInput.style.display = 'none';
    importInput.addEventListener('change', async () => {
      const files = Array.from(importInput.files || []);
      if (!files.length) return;
      let imported = 0;
      for (const file of files) {
        try {
          const code = await file.text();
          if (code.length > 200000) { toast('Файл ' + file.name + ' слишком большой (>200КБ) — пропущен'); continue; }
          const langMap = { js: 'js', mjs: 'js', css: 'css', html: 'html', json: 'json', txt: 'txt', md: 'md' };
          const ext = (file.name.split('.').pop() || '').toLowerCase();
          const name = file.name.replace(/\.[^.]+$/, '');
          addFinding(name, 'code', { language: langMap[ext] || 'txt', code, note: 'Импортирован пользователем' }, 'user');
          imported++;
        } catch (e) { toast('Не удалось прочитать ' + file.name); }
      }
      importInput.value = '';
      if (imported) toast('Импортировано файлов: ' + imported + ' — ссылайся по имени в чате с ИИ');
      persistNow();
    });
    const toolbar = h('div', { style: 'display:flex;gap:6px;margin-bottom:8px' },
      h('button', { class: 'smx-btn', onclick: () => importInput.click() }, '⬆ импорт'),
      h('button', { class: 'smx-btn', onclick: () => copyText(JSON.stringify(findings, null, 2)) }, 'Copy all'),
      h('button', { class: 'smx-btn', onclick: () => download('supermixer-findings-' + Date.now() + '.json', JSON.stringify(findings, null, 2)) }, 'Download'),
      h('span', { class: 'smx-spacer' }),
      h('button', { class: 'smx-btn', onclick: () => { findings.length = 0; clearPersisted(); renderFindings(); toast('Находки и история очищены (вкл. сохранённые)'); } }, 'Clear')
    );
    const list = h('div');
    container.append(toolbar, importInput, list);

    // ленивый рендер порциями: 500 карточек с <pre> разом = фриз вкладки
    const PAGE = 40;
    let renderedCount = 0;
    const renderMore = () => {
      const reversed = [...findings].reverse();
      const frag = document.createDocumentFragment();
      const end = Math.min(renderedCount + PAGE, reversed.length);
      for (let idx = renderedCount; idx < end; idx++) {
      const f = reversed[idx];
      const isSnippet = f.type === 'code' && f.data && typeof f.data.code === 'string';
        const body = h('div', { style: 'display:none;margin-top:6px' });
        if (isSnippet) {
          const pre = h('pre', { class: 'smx-code', style: 'max-height:340px' });
          pre.textContent = f.data.code.length > 40000 ? f.data.code.slice(0, 40000) + '\n…[обрезано в UI]' : f.data.code;
          const meta = h('div', { class: 'smx-muted', style: 'margin-bottom:4px' },
            (f.data.language || 'js') + (f.data.note ? ' — ' + f.data.note : ''));
          body.append(meta, pre);
        } else {
          body.append(jsonTree(f.data));
        }
        const extMap = { js: 'js', css: 'css', html: 'html', json: 'json' };
        const ext = isSnippet && extMap[f.data.language] || 'txt';
        const safeName = (f.title || 'snippet').replace(/[^\w\-а-яА-Я ]+/g, '').trim().replace(/\s+/g, '-').toLowerCase() || 'snippet';
        const fh = h('div', { class: 'smx-finding-head' },
          h('span', { class: 'smx-finding-tag', text: isSnippet ? (f.data.language || 'code') : f.type }),
          h('span', { class: 'smx-finding-title', text: f.title }),
          h('span', { class: 'smx-muted', style: 'font-size:10px', text: new Date(f.ts).toLocaleTimeString() })
        );
        fh.addEventListener('click', () => {
          body.style.display = body.style.display === 'none' ? '' : 'none';
        });
        const card = h('div', { class: 'smx-finding' }, fh, body,
          h('div', { style: 'display:flex;gap:4px;margin-top:4px' },
            h('button', { class: 'smx-btn', style: 'font-size:10px;padding:1px 7px',
              onclick: (ev) => { ev.stopPropagation(); copyText(isSnippet ? f.data.code : JSON.stringify(f.data, null, 2)); } }, 'copy'),
            isSnippet ? h('button', { class: 'smx-btn', style: 'font-size:10px;padding:1px 7px',
              onclick: (ev) => { ev.stopPropagation(); download(safeName + '.' + ext, f.data.code); } }, '⬇ файл') : null,
            h('button', { class: 'smx-btn', style: 'font-size:10px;padding:1px 7px',
              onclick: (ev) => { ev.stopPropagation(); const i = findings.indexOf(f); if (i > -1) findings.splice(i, 1); renderFindings(); } }, '✕')));
        frag.append(card);
      }
      renderedCount = end;
      list.append(frag);
      if (renderedCount < findings.length) {
        const more = h('button', { class: 'smx-btn', style: 'display:block;margin:6px auto' },
          '⬇ ещё ' + Math.min(PAGE, findings.length - renderedCount) + ' (осталось ' + (findings.length - renderedCount) + ')');
        more.addEventListener('click', () => { more.remove(); renderMore(); });
        list.append(more);
      }
    };

    renderFindings = () => {
      list.textContent = '';
      renderedCount = 0;
      if (findingsBadge) findingsBadge.textContent = findings.length;
      if (!findings.length) {
        list.append(h('div', { class: 'smx-empty', text: 'Пока пусто. Находки добавляет ИИ (save_finding). Свои файлы (js/css/html/json) можно импортировать кнопкой «⬆ импорт» — затем ссылайся по ним в чате: «возьми файл X…».' }));
        return;
      }
      renderMore();
    };
    renderFindings();
  }

  /* ---------------------------------------------------------- injects tab */

  function buildInjects(container) {
    const list = h('div');
    const hint = h('div', { class: 'smx-muted', style: 'margin-bottom:6px' },
      'Перетащи .js/.css файл сюда — применится к странице сразу (js — как вставка в DevTools, css — через <style>). Включённые инъекции переприменяются после перезагрузки страницы.');

    const drop = h('div', { style:
      'border:2px dashed #dc143c;border-radius:10px;padding:18px;text-align:center;color:#ff8fa1;' +
      'cursor:pointer;margin-bottom:8px;transition:border-color .15s,background .15s;outline:none',
      tabindex: '0' },
      h('div', { style: 'font-size:20px' }, '⬇'),
      h('div', {}, 'Перетащи файл (.js / .css), Enter — выбрать файл'),
      h('div', { class: 'smx-muted', style: 'font-size:10px' }, 'Ctrl+V прямо здесь — код из буфера'));

    const fileInput = h('input', { type: 'file', accept: '.js,.mjs,.css,.user.js' });
    fileInput.style.display = 'none';
    drop.addEventListener('click', () => drop.focus());
    drop.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); fileInput.click(); }
    });

    const handlePastedText = (txt) => {
      if (!txt || !txt.trim()) return;
      addInject('pasted-' + new Date().toISOString().slice(11, 19), detectLang('', txt), txt, true);
      renderInjects();
      toast('Код из буфера применён');
    };
    drop.addEventListener('paste', (ev) => {
      const txt = (ev.clipboardData || window.clipboardData).getData('text');
      handlePastedText(txt);
    });
    // fallback: paste в любом месте страницы, пока открыт этот UI; снимаем при пересборке
    let docPasteActive = true;
    const docPaste = (ev) => {
      if (!docPasteActive) return;
      // Ленивая отписка: hidePanel() отрывает root целиком (children контейнера
      // не удаляются → MutationObserver не срабатывает), и listener иначе висел
      // бы на document вечно, автоматически применяя вставленный код после закрытия панели.
      if (!document.body.contains(drop)) {
        docPasteActive = false;
        document.removeEventListener('paste', docPaste);
        return;
      }
      if (document.activeElement && drop.contains(document.activeElement)) return; // уже поймал drop
      if (document.activeElement && document.activeElement.tagName === 'INPUT') return; // не воровать у полей
      handlePastedText((ev.clipboardData || window.clipboardData).getData('text'));
    };
    document.addEventListener('paste', docPaste);
    // при пересборке панели/переключении вкладки снимаем listener.
    // ВАЖНО: наблюдаем document.body (childList), а НЕ container: container
    // отрывается через body.textContent=''/root.remove() — мутация РОДИТЕЛЯ,
    // и старый observer на container не срабатывал никогда (вечная утечка).
    const moCleanup = new MutationObserver(() => {
      if (!document.body.contains(drop)) {
        docPasteActive = false;
        document.removeEventListener('paste', docPaste);
        moCleanup.disconnect();
      }
    });
    if (document.body) moCleanup.observe(document.body, { childList: true });

    drop.addEventListener('dragover', (ev) => { ev.preventDefault(); drop.style.borderColor = '#ff2e4d'; drop.style.background = '#dc143c22'; });
    drop.addEventListener('dragleave', () => { drop.style.borderColor = '#dc143c'; drop.style.background = ''; });
    drop.addEventListener('drop', async (ev) => {
      ev.preventDefault();
      drop.style.borderColor = '#dc143c'; drop.style.background = '';
      const files = Array.from(ev.dataTransfer.files || []);
      if (files.length) {
        for (const file of files) await importInjectFile(file);
      } else {
        // перетащили не файл, а выделенный текст — принимаем как paste
        handlePastedText(ev.dataTransfer.getData('text'));
      }
    });
    fileInput.addEventListener('change', async () => {
      const files = Array.from(fileInput.files || []);
      for (const file of files) await importInjectFile(file);
      fileInput.value = '';
    });

    async function importInjectFile(file) {
      if (file.size > 500000) { toast(file.name + ' слишком большой (>500КБ)'); return; }
      try {
        const code = await file.text();
        const name = file.name.replace(/\.[^.]+$/, '');
        const lang = detectLang(file.name, code);
        addInject(name, lang, code, true);
        renderInjects();
        toast('Инъекция применена: ' + file.name);
      } catch (e) { toast('Не удалось прочитать ' + file.name); }
    }

    container.append(drop, fileInput, hint, list);

    function renderInjects() {
      list.textContent = '';
      if (!injects.length) {
        list.append(h('div', { class: 'smx-empty', text: 'Пока нет инъекций.' }));
        return;
      }
      [...injects].reverse().forEach((inj) => {
        const isJs = inj.lang !== 'css';
        const body = h('div', { style: 'display:none;margin-top:6px' });
        const pre = h('pre', { class: 'smx-code', style: 'max-height:260px' });
        pre.textContent = inj.code.length > 20000 ? inj.code.slice(0, 20000) + '\n…[обрезано]' : inj.code;
        body.append(pre);
        const toggleLabel = () => inj.enabled ? '◉ вкл' : '○ выкл';
        const toggle = h('button', { class: 'smx-btn smx-mini' },
          isJs ? { title: inj.enabled ? 'JS выключается только до перезагрузки: выполненный код не откатывается' : 'Включить (выполнить заново)' } : {},
          toggleLabel());
        toggle.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          if (isJs && inj.enabled) {
            // честный выкл для JS: узел удалим, но выполненный код продолжает работать
            if (!await styledConfirm('Выключить JS-инжект?', 'JS-код уже выполнен и не откатывается. Выключить (перестанет применяться после перезагрузки)?', 'Выключить')) return;
          }
          inj.enabled = !inj.enabled;
          if (inj.enabled) applyInject(inj); else removeInjectFromDom(inj.id);
          saveInjects();
          renderInjects();
        });
        const head = h('div', { class: 'smx-finding-head' },
          toggle,
          h('span', { class: 'smx-finding-tag', text: inj.lang }),
          h('span', { class: 'smx-finding-title', text: inj.name }),
          h('span', { class: 'smx-muted', style: 'font-size:10px', text: inj.code.length + ' симв.' })
        );
        head.addEventListener('click', () => { body.style.display = body.style.display === 'none' ? '' : 'none'; });
        const card = h('div', { class: 'smx-finding' }, head, body,
          h('div', { style: 'display:flex;gap:4px;margin-top:4px' },
            h('button', { class: 'smx-btn', style: 'font-size:10px;padding:1px 7px',
              onclick: (ev) => { ev.stopPropagation(); copyText(inj.code); } }, 'copy'),
            h('button', { class: 'smx-btn', style: 'font-size:10px;padding:1px 7px',
              onclick: (ev) => { ev.stopPropagation(); removeInject(inj); renderInjects(); toast('Инъекция удалена (для js-эффектов может понадобиться перезагрузка)'); } }, '✕')));
        list.append(card);
      });
    }
    renderInjects();
  }

  /* ------------------------------------------------------------ logs tab */

  function buildLogs(container) {
    const toolbar = h('div', { style: 'display:flex;gap:6px;margin-bottom:8px' },
      h('button', { class: 'smx-btn', onclick: () => download('supermixer-logs-' + Date.now() + '.json', JSON.stringify(dbgLog, null, 2)) }, '⬇ экспорт'),
      h('button', { class: 'smx-btn', onclick: () => clearDbgLog() }, 'Clear'),
      h('span', { class: 'smx-spacer' }),
      h('span', { class: 'smx-muted', style: 'font-size:10px;align-self:center', text: dbgLog.length + ' / ' + LOGS_LIMIT })
    );
    const list = h('div');
    container.append(toolbar, list);

    renderLogs = () => {
      if (!document.body.contains(list)) { renderLogs = null; return; }
      list.textContent = '';
      if (!dbgLog.length) {
        list.append(h('div', { class: 'smx-empty', text: 'Пока пусто. Здесь — вызовы инструментов (с кодом), срабатывания guard\'а, ошибки цикла агента и замеры DOM/памяти каждые 10с.' }));
        return;
      }
      const colors = { tool: '#9fb0c0', info: '#8b9098', warn: '#ffb84d', error: '#ff2e4d' };
      [...dbgLog].reverse().forEach(rec => {
        const row = h('div', { style: 'margin-bottom:4px' });
        const time = new Date(rec.t).toLocaleTimeString('ru-RU', { hour12: false });
        const head = h('div', { style: 'font-size:10px;cursor:' + (rec.data ? 'pointer' : 'default') },
          h('span', { style: 'color:' + (colors[rec.type] || '#9aa4b2'), text: time + ' [' + rec.type + '] ' }),
          h('span', { text: rec.text }));
        let body = null;
        if (rec.data) {
          body = h('details', { class: 'smx-tool-out', style: 'margin-left:14px' },
            (() => { const s = h('summary', { style: 'font-size:10px', text: 'данные (' + rec.data.length + ' симв.)' }); return s; })(),
            (() => { const pre = h('pre', { class: 'smx-code', style: 'max-height:260px' }); pre.textContent = rec.data; return pre; })());
        }
        row.append(head, body || '');
        list.append(row);
      });
    };
    renderLogs();
  }

  /* ----------------------------------------------------------- main panel */

  function buildPanel() {
    // fab-клик ставит setTimeout(buildPanel, 160) — отмена, если сюда дошли раньше;
    // и сам fab убираем (открытие хоткеем/меню TM раньше оставляло двойную иконку)
    if (fab) { if (fab._openTimer) clearTimeout(fab._openTimer); fab.remove(); fab = null; }
    document.querySelectorAll('.smx-root,.smx-toast').forEach(n => n.remove());
    activeTab = 'ai';

    // CSS панели — один глобальный <style> (не дублируем при каждом buildPanel)
    if (!document.getElementById('smx-style')) {
      const style = h('style'); style.id = 'smx-style'; style.textContent = CSS;
      (document.head || document.documentElement).appendChild(style);
    }

    const body = h('div', { class: 'smx-body' });
    netBadge = h('span', { class: 'smx-badge', text: String(netLog.length), title: 'перехвачено запросов' });
    findingsBadge = h('span', { class: 'smx-badge', text: String(findings.length), title: 'находок' });

    const tabList = [['ai', 'AI'], ['findings', 'Находки'], ['injects', 'Инджекты']];
    if (isDebugEnabled()) tabList.push(['logs', 'Логи']);
    const tabEls = tabList.map(([id, label]) => {
      const el = h('div', { class: 'smx-tab', text: label });
      el.addEventListener('click', () => { activeTab = id; renderTab(); });
      return el;
    });

    function renderTab() {
      tabEls.forEach((el, i) => el.classList.toggle('active', tabList[i][0] === activeTab));
      body.textContent = '';
      if (activeTab === 'ai') buildAI(body);
      else if (activeTab === 'injects') buildInjects(body);
      else if (activeTab === 'logs') buildLogs(body);
      else buildFindings(body);
    }

    const collapseBtn = h('button', { class: 'smx-btn', title: 'Свернуть в иконку (⚗ в углу)' }, '—');
    collapseBtn.addEventListener('click', () => hidePanel());

    const headEl = h('div', { class: 'smx-head' },
      h('span', { class: 'smx-led', title: 'ZloyJS online' }),
      h('span', { class: 'smx-title', text: '⚗ ZloyJS' }),
      h('span', { class: 'smx-eq', title: 'jammin\'' },
        h('i'), h('i'), h('i'), h('i'), h('i')),
      netBadge, findingsBadge,
      h('span', { class: 'smx-spacer' }),
      h('button', { class: 'smx-btn', onclick: openSettings, title: aiCfg.model ? 'Модель: ' + aiCfg.model : 'Настроить API' },
        '⚙' + (aiCfg.model ? ' ' + aiCfg.model : '')),
      h('button', { class: 'smx-btn', onclick: () => hidePanel(), title: 'Скрыть (вернуть: ⚗ иконка / меню Tampermonkey / Ctrl+Shift+S)' }, '✕'),
      collapseBtn
    );

    headEl.addEventListener('mousedown', (ev) => {
      if (ev.target.tagName === 'BUTTON') return;
      const rect = root.getBoundingClientRect();
      const offX = ev.clientX - rect.left, offY = ev.clientY - rect.top;
      const move = (e) => {
        root.style.left = clamp(e.clientX - offX, 0, innerWidth - 80) + 'px';
        root.style.top = clamp(e.clientY - offY, 0, innerHeight - 40) + 'px';
        root.style.right = 'auto';
      };
      const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); };
      addEventListener('mousemove', move); addEventListener('mouseup', up);
      ev.preventDefault();
    });

    root = h('div', { class: 'smx-root smx-unfold' }, headEl, h('div', { class: 'smx-tabs' }, tabEls), body);
    // прибираем анимационный класс по завершении — чтобы transform: none не мешал drag и resize
    root.addEventListener('animationend', () => root.classList.remove('smx-unfold'), { once: true });
    document.body.appendChild(root);

    renderTab();
  }

  function hidePanel() {
    if (root) { root.remove(); root = null; }
    // не удерживаем оторванное DOM-дерево панели (чат со всеми обработчиками)
    aiLiveRef = null;
    netBadge = null;
    findingsBadge = null;
    renderFindings = null;
    ensureFab();
    toast('ZloyJS скрыт — ⚗ иконка / Ctrl+Shift+S / меню Tampermonkey');
  }

  let fab = null;
  const FAB_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#ff2e4d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3h6"/><path d="M10 3v6.3L4.7 18A2 2 0 0 0 6.5 21h11a2 2 0 0 0 1.8-3L14 9.3V3"/><path d="M7.5 15h9"/></svg>';
  const FAB_POS_KEY = 'supermixer_fab_pos';

  // сохранённая позиция с clamp в текущий вьюпорт (маленький экран не уронит кружок за край)
  function fabSavedPos() {
    try {
      const p = JSON.parse(GM_getValue(FAB_POS_KEY, 'null') || 'null');
      if (!p || typeof p.left !== 'number' || typeof p.top !== 'number') return null;
      return {
        left: Math.min(Math.max(4, p.left), Math.max(4, window.innerWidth - 40)),
        top: Math.min(Math.max(4, p.top), Math.max(4, window.innerHeight - 40))
      };
    } catch (e) { return null; }
  }

  function ensureFab() {
    if (fab || !document.body) return;
    // стили для fab — инлайн, не зависят от CSS панели
    fab = h('div', {
      title: 'ZloyJS (Ctrl+Shift+S). ПКМ+движение — переместить',
      style: 'position:fixed;top:10px;right:10px;width:36px;height:36px;' +
        'background:linear-gradient(160deg,#23262c,#000);' +
        'border:2px solid #dc143c;border-radius:50%;cursor:pointer;z-index:2147483645;' +
        'display:flex;align-items:center;justify-content:center;opacity:.7;' +
        'box-shadow:0 0 14px #dc143c88;transition:opacity .15s,box-shadow .15s'
    });
    const pos = fabSavedPos();
    if (pos) { fab.style.left = pos.left + 'px'; fab.style.top = pos.top + 'px'; fab.style.right = 'auto'; }
    fab.innerHTML = FAB_SVG;
    fab.addEventListener('mouseenter', () => fab.style.opacity = '1');
    fab.addEventListener('mouseleave', () => fab.style.opacity = '.6');
    fab.addEventListener('click', () => {
      if (fab && fab.__smxDragged) { fab.__smxDragged = false; return; } // это был drag, не клик
      // импульс из иконки: fab схлопывается в точку — панель разворачивается из неё
      fab.style.transition = 'transform .18s cubic-bezier(.4,0,1,1), opacity .18s';
      fab.style.transform = 'scale(.2) rotate(90deg)';
      fab.style.opacity = '0';
      fab._openTimer = setTimeout(() => { if (fab) fab._openTimer = null; fab && fab.remove(); fab = null; buildPanel(); }, 160);
    });

    // ПКМ + движение = перемещение кружка; позиция запоминается глобально (GM_setValue)
    // drag стартует на mousedown (button 2) — contextmenu в Chrome тоже на mousedown,
    // но на части страниц его перехватывают раньше; поэтому давим меню и на fab, и на document
    const blockMenu = (ev) => {
      if (fab && (fab.__smxRmb || fab.__smxJustDragged)) {
        ev.preventDefault(); ev.stopPropagation();
        fab.__smxJustDragged = false; // гасим ровно одно меню (то, что после mouseup)
      }
    };
    fab.addEventListener('contextmenu', blockMenu);
    document.addEventListener('contextmenu', blockMenu, true); // capture: меню не покажется, пока держим ПКМ на кружке
    fab.addEventListener('mousedown', (ev) => {
      if (ev.button !== 2) return; // только ПКМ
      ev.preventDefault();
      ev.stopPropagation();
      fab.__smxRmb = true;
      const startX = ev.clientX, startY = ev.clientY;
      const rect = fab.getBoundingClientRect();
      let moved = false;
      const move = (e) => {
        const dx = e.clientX - startX, dy = e.clientY - startY;
        if (!moved && Math.abs(dx) < 5 && Math.abs(dy) < 5) return;
        moved = true;
        fab.__smxDragged = true;
        fab.style.right = 'auto';
        fab.style.left = Math.min(Math.max(4, rect.left + dx), Math.max(4, window.innerWidth - 40)) + 'px';
        fab.style.top = Math.min(Math.max(4, rect.top + dy), Math.max(4, window.innerHeight - 40)) + 'px';
      };
      const up = () => {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        if (fab) fab.__smxRmb = false;
        if (moved) {
          fab.__smxJustDragged = true; // подавить контекстное меню, которое всплывёт после отпускания ПКМ
          const r = fab.getBoundingClientRect();
          try { GM_setValue(FAB_POS_KEY, JSON.stringify({ left: Math.round(r.left), top: Math.round(r.top) })); } catch (e) { /* квота */ }
          toast('Позиция кружка сохранена');
        }
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    document.body.appendChild(fab);
  }

  // хелперы, доступные ИИ в run_js
  // установки сети — до построения панели

  // хелперы, доступные ИИ в run_js/inject_js — с самого старта, при закрытой панели тоже.
  // ВАЖНО: page-window (куда исполняется window.eval и inline <script>) и песочница
  // Tampermonkey — разные объекты. Кладём в оба: window (песочница) и pageWin (страница).
  const pageWin = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
  const H = { $, $$, deepData,
    http: (url, opts) => gmFetch(url, Object.assign({ withCookies: true }, opts || {})),
    globals: (f) => { const { custom } = collectGlobals(); return f ? custom.filter(c => c.key.includes(f)) : custom; },
    findInResponses, netLog };
  try { window.$H = H; pageWin.$H = H; } catch (e) { /* page закрыт (CSP-изоляция) — fallback ниже */ }

  if (!safeMode) installNetHook();
  // восстановление сессии сразу: последующие persistState должны видеть
  // полную историю, а не пустой чат (иначе персист затирал бы сессию)
  if (aiHistory.length === 1) { restoreChat(); chatRestored = true; }
  // по умолчанию — свёрнут в круглую кнопку ⚗
  ensureFab();

  // глобальные способы открыть/скрыть
  if (typeof GM_registerMenuCommand === 'function')
    GM_registerMenuCommand('ZloyJS: показать/скрыть', () => { root ? hidePanel() : buildPanel(); });

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('ZloyJS: включить safe mode (без хуков/инъекций)', () => {
      GM_setValue(SAFE_MODE_KEY, 'true');
      toast('Safe mode включён — перезагрузи страницу');
    });
    if (safeMode)
      GM_registerMenuCommand('ZloyJS: ВЫКЛЮЧИТЬ safe mode', () => {
        GM_setValue(SAFE_MODE_KEY, 'false');
        toast('Safe mode выключен — перезагрузи страницу');
      });
  }

  document.addEventListener('keydown', (ev) => {
    if (ev.ctrlKey && ev.shiftKey && (ev.key === 'S' || ev.key === 's' || ev.code === 'KeyS')) {
      ev.preventDefault();
      root ? hidePanel() : buildPanel();
    }
  });

  // семплер здоровья: раз в 10с — DOM-узлы и размеры живых структур.
  // Записываем только при изменении счётчиков структур или дельте DOM > 10% (не спамим покоя).
  let lastSampleStr = '', lastDomCount = 0;
  setInterval(() => {
    // скрытая вкладка: сэмплы неактуальны (visibilitychange уже всё актуализирует),
    // а dbg() зря гонял бы логи → renderLogs → GM_setValue
    if (document.hidden) return;
    try {
      const domCount = document.getElementsByTagName('*').length;
      const mem = performance.memory ? ' heap~' + Math.round(performance.memory.usedJSHeapSize / 1048576) + 'МБ' : '';
      const counters = 'aiHistory=' + aiHistory.length + ' netLog=' + netLog.length +
        ' findings=' + findings.length + ' thinkTrail=' + thinkTrail.length +
        ' injects=' + injects.length;
      const domShift = lastDomCount ? Math.abs(domCount - lastDomCount) / lastDomCount > 0.10 : domCount > 0;
      if (counters !== lastSampleStr || domShift) {
        lastSampleStr = counters; lastDomCount = domCount;
        dbg('info', ' sampler: ' + domCount + ' узлов' + mem + ' | ' + counters);
      }
    } catch (e) { /* ignore */ }
  }, 10000);

  // SPA: следим только за прямыми изменениями body (без subtree — иначе колбэк на каждой мутации страницы)
  const mo = new MutationObserver(() => {
    if (document.body) {
      if (root && !document.body.contains(root)) document.body.appendChild(root);
      if (fab && !document.body.contains(fab)) { fab.remove(); fab = null; ensureFab(); }
    }
    // сайт мог снести наши инъекции при перестройке DOM — восстанавливаем молча.
    // Только CSS: реапплей JS выполнил бы код повторно (задвоенные обработчики).
    injects.forEach(inj => {
      if (inj.enabled && inj.lang === 'css' &&
          !document.querySelector('[data-smx-userinject="' + inj.id + '"]')) applyInject(inj);
    });
  });
  // если body ещё нет — наблюдаем documentElement и пересаживаемся на body при появлении
  if (document.body) mo.observe(document.body, { childList: true });
  else {
    const earlyMo = new MutationObserver(() => {
      if (document.body) {
        earlyMo.disconnect();
        if (!injectsApplied) applyEnabledInjects();
        mo.observe(document.body, { childList: true });
      }
    });
    earlyMo.observe(document.documentElement, { childList: true });
  }

  // возврат на вкладку браузера: чат гарантированно актуален с aiHistory
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && root && activeTab === 'ai') refreshLiveChat();
  });
})();
