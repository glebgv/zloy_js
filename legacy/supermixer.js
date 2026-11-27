/* ==========================================================================
 * SuperMixer AI — разведка сайта через ИИ (DevTools Snippet)
 *
 * Использование: DevTools → Sources → Snippets → New → вставить → Run (Ctrl+Enter)
 * Вкладки:
 *   AI       — чат с OpenAI-совместимой моделью; ИИ сам исследует страницу:
 *              выполняет JS, ищет в DOM и сетевых ответах, повторяет запросы.
 *   Находки  — артефакты и данные, которые ИИ собирает по ходу (плюс ручные
 *              находки через песочницу-вкладку нет — всё через ИИ).
 * Настройки (⚙): Base URL / API-ключ / модель — хранятся в localStorage.
 * ========================================================================== */
(() => {
  'use strict';

  /* ------------------------------------------------------------------ utils */

  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

  function shortStr(s, n = 120) {
    s = String(s);
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  function safeClone(obj, depth = 0) {
    if (depth > 6) return '[depth]';
    if (obj === null || typeof obj === 'string' || typeof obj === 'number' ||
        typeof obj === 'boolean' || typeof obj === 'undefined') return obj;
    try {
      if (Array.isArray(obj)) return obj.slice(0, 200).map(v => safeClone(v, depth + 1));
      if (typeof obj === 'function') return '[fn ' + (obj.name || 'anon') + ']';
      if (typeof obj === 'object') {
        if (obj instanceof Element) return '[Element ' + (obj.tagName || '?') + ']';
        if (obj instanceof Window) return '[Window]';
        const out = {};
        let i = 0;
        for (const k of Object.keys(obj)) {
          if (i++ > 100) { out['…'] = '[truncated]'; break; }
          out[k] = safeClone(obj[k], depth + 1);
        }
        return out;
      }
      return String(obj);
    } catch (e) { return '[unserializable]'; }
  }

  function tryJSON(text) {
    try { return JSON.parse(text); } catch (e) { return null; }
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

  // общий нетлог на window: переживает повторный запуск сниппета
  // (patched fetch/XHR принадлежит первому инстансу и пишет в его массив)
  const netLog = window.__smxNetLog || (window.__smxNetLog = []);
  const NET_LIMIT = 200;
  const NET_BODY_LIMIT = 64000; // 64 КБ на ответ

  function truncateBody(text) {
    text = String(text || '');
    if (text.length > NET_BODY_LIMIT)
      return text.slice(0, NET_BODY_LIMIT) + '\n…[truncated ' + (text.length - NET_BODY_LIMIT) + ' chars]';
    return text;
  }
  const findings = []; // {id, title, type, data, ts, source}
  const FINDINGS_LIMIT = 500;
  const HIST_KEEP = 60;
  let netBadge, findingsBadge;

  function pushNet(entry) {
    netLog.push(entry);
    if (netLog.length > NET_LIMIT) netLog.shift();
    if (netBadge) netBadge.textContent = netLog.length;
  }

  // Обрезка истории чата в памяти: system-промпт + последние HIST_KEEP сообщений
  function trimHistory() {
    if (aiHistory.length <= HIST_KEEP + 1) return;
    const keep = [aiHistory[0]].concat(aiHistory.slice(1).slice(-HIST_KEEP));
    aiHistory.length = 0;
    keep.forEach(m => aiHistory.push(m));
  }

  function addFinding(title, type, data, source) {
    const f = { id: 'f' + Date.now() + Math.random().toString(36).slice(2, 5), title, type, data: safeClone(data), ts: new Date().toISOString(), source: source || 'ai' };
    findings.push(f);
    if (findings.length > FINDINGS_LIMIT) findings.shift();
    if (findingsBadge) findingsBadge.textContent = findings.length;
    if (typeof renderFindings === 'function' && activeTab === 'findings') renderFindings();
    return f.id;
  }

  /* ---------------------------------------------------- network interception */

  // Читает тело ответа через стрим с жёстким лимитом: не буферизует
  // гигантские/бесконечные (SSE/ndjson) ответы, лишнее cancel()-аем.
  // Читаем из клона — оригинальный body остаётся сайту.
  async function readBodyLimited(resp, limit) {
    let source = resp;
    try { source = resp.clone(); } catch (e) { /* ignore */ }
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

  function installNetHook() {
    if (window.__smxHooked) return;
    window.__smxHooked = true;

    const of = window.fetch;
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const method = ((init && init.method) ||
        (input && input.method) || 'GET').toUpperCase();
      let reqBody = init && init.body;
      if (typeof reqBody !== 'string') {
        try { reqBody = reqBody ? JSON.stringify(reqBody) : ''; }
        catch (e) { reqBody = '[unserializable body]'; }
      }
      const reqHeaders = {};
      try {
        const h = (init && init.headers) || (input && input.headers);
        if (h) {
          if (typeof h.forEach === 'function') h.forEach((v, k) => reqHeaders[k] = v);
          else Object.assign(reqHeaders, h);
        }
      } catch (e) { /* ignore */ }
      return of.apply(this, arguments).then(async (resp) => {
        let bodyText = '';
        try { bodyText = truncateBody(await readBodyLimited(resp, NET_BODY_LIMIT)); } catch (e) { bodyText = '[body unreadable]'; }
        pushNet({
          kind: 'fetch', url, method, status: resp.status, reqHeaders, reqBody,
          responseBody: bodyText, ts: Date.now() // JSON парсится лениво: parsedJSON(e)
        });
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
        try { bodyText = truncateBody(this.responseText); } catch (e) { bodyText = '[body unreadable]'; }
        pushNet({
          kind: 'xhr', url: this.__smx.url, method: this.__smx.method,
          status: this.status, reqHeaders: {}, reqBody,
          responseBody: bodyText, ts: Date.now() // JSON парсится лениво: parsedJSON(e)
        });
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
  // ленивый парсинг JSON сетевых ответов (кэш в записи, чтобы не парсить повторно)
  function parsedJSON(entry) {
    if (!entry || entry.__parsedApplied) return entry && entry.__parsed;
    entry.__parsedApplied = true;
    entry.__parsed = tryJSON(entry.responseBody);
    return entry.__parsed;
  }

  function findInResponses(match) {
    const hits = [];
    for (const e of netLog) {
      const parsed = parsedJSON(e);
      if (parsed === null) continue;
      if (String(e.responseBody).includes(match))
        hits.push({ url: e.url, method: e.method, status: e.status, data: parsed });
    }
    return hits;
  }
  async function doFetch(url, method, headers, body) {
    try {
      const resp = await fetch(url, {
        method, headers,
        body: ['GET', 'HEAD'].includes(String(method).toUpperCase()) ? undefined : (body || undefined),
        credentials: 'include'
      });
      const text = await resp.text();
      return { ok: resp.ok, status: resp.status, text };
    } catch (err) {
      return { ok: false, status: 0, text: String(err) };
    }
  }

  /* ------------------------------------------------------------------- UI */

  const CSS = `
    .smx-root { position: fixed; top: 40px; right: 24px; width: 540px; max-width: 95vw;
      height: 620px; max-height: 88vh; background: #14161c; color: #d7dce4;
      font: 12px/1.5 'SF Mono', Menlo, Consolas, monospace; border: 1px solid #2c313d;
      border-radius: 10px; box-shadow: 0 12px 40px rgba(0,0,0,.55); z-index: 2147483646;
      display: flex; flex-direction: column; overflow: hidden; }
    .smx-root * { box-sizing: border-box; margin: 0; }
    .smx-head { display: flex; align-items: center; gap: 8px; padding: 8px 10px;
      background: #1b1e26; border-bottom: 1px solid #2c313d; cursor: move; user-select: none; }
    .smx-title { font-weight: 700; color: #7ec8ff; letter-spacing: .5px; }
    .smx-badge { background: #2c313d; color: #9aa4b2; border-radius: 8px; padding: 0 7px; font-size: 11px; }
    .smx-spacer { flex: 1; }
    .smx-btn { background: #2c313d; color: #d7dce4; border: 1px solid #3a4150; border-radius: 6px;
      padding: 3px 9px; font: inherit; cursor: pointer; white-space: nowrap; }
    .smx-btn:hover { background: #3a4150; }
    .smx-btn.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
    .smx-btn.primary:hover { background: #1d4ed8; }
    .smx-btn:disabled { opacity: .5; cursor: default; }
    .smx-tabs { display: flex; gap: 2px; padding: 6px 8px 0; background: #1b1e26; }
    .smx-tab { padding: 4px 12px; border-radius: 6px 6px 0 0; cursor: pointer; color: #8b93a1; }
    .smx-tab.active { background: #14161c; color: #7ec8ff; }
    .smx-body { flex: 1; overflow: auto; padding: 8px; display: flex; flex-direction: column; }
    .smx-body::-webkit-scrollbar { width: 8px; }
    .smx-body::-webkit-scrollbar-thumb { background: #2c313d; border-radius: 4px; }
    .smx-chat { flex: 1; overflow: auto; display: flex; flex-direction: column; gap: 8px; padding-right: 4px; }
    .smx-msg { padding: 7px 10px; border-radius: 8px; white-space: pre-wrap; word-break: break-word; background: #1e222b; }
    .smx-msg.user { background: #1c2a3a; color: #bfe0ff; }
    .smx-msg.assistant { color: #d7dce4; }
    .smx-msg.tool { background: #15201a; color: #86efac; font-size: 11px; }
    .smx-msg.error { background: #2a1a1a; color: #f87171; }
    .smx-msg.info { color: #8b93a1; font-style: italic; }
    .smx-msg .role { color: #5c6472; font-size: 10px; display: block; }
    .smx-inputrow { display: flex; gap: 6px; margin-top: 8px; }
    .smx-search { flex: 1; background: #0e1014; color: #d7dce4; border: 1px solid #2c313d;
      border-radius: 6px; padding: 6px 8px; font: inherit; outline: none; }
    .smx-search:focus { border-color: #2563eb; }
    .smx-json details { margin-left: 12px; }
    .smx-json summary { cursor: pointer; color: #7ec8ff; }
    .smx-json .leaf-str { color: #a5d6a7; word-break: break-all; }
    .smx-json .leaf-num { color: #fbbf24; }
    .smx-json .leaf-bool { color: #c084fc; }
    .smx-json .leaf-null { color: #5c6472; }
    .smx-json .k { color: #7ec8ff; }
    .smx-empty { color: #5c6472; padding: 14px; text-align: center; }
    .smx-modal-bg { position: fixed; inset: 0; background: rgba(0,0,0,.5); z-index: 2147483647;
      display: flex; align-items: center; justify-content: center; }
    .smx-modal { background: #14161c; border: 1px solid #2c313d; border-radius: 10px;
      width: 560px; max-width: 92vw; max-height: 85vh; display: flex; flex-direction: column;
      color: #d7dce4; font: 12px/1.5 Menlo, monospace; }
    .smx-modal-head { padding: 8px 10px; border-bottom: 1px solid #2c313d; display: flex;
      align-items: center; gap: 8px; background: #1b1e26; }
    .smx-modal-head:last-child { border-top: 1px solid #2c313d; border-bottom: none;
      border-radius: 0 0 10px 10px; justify-content: flex-end; }
    .smx-modal-body { padding: 10px; overflow: auto; display: flex; flex-direction: column; gap: 8px; }
    .smx-modal input { background: #0e1014; color: #d7dce4; border: 1px solid #2c313d;
      border-radius: 6px; padding: 6px 8px; font: inherit; outline: none; width: 100%; }
    .smx-modal input:focus { border-color: #2563eb; }
    .smx-toast { position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%);
      background: #1d4ed8; color: #fff; padding: 7px 16px; border-radius: 8px; z-index: 2147483647;
      font: 13px Menlo, monospace; opacity: .95; transition: opacity .4s; }
    .smx-finding { border: 1px solid #2c313d; border-radius: 8px; padding: 6px 8px; margin-bottom: 6px; }
    .smx-finding-head { display: flex; align-items: center; gap: 6px; cursor: pointer; }
    .smx-finding-title { color: #7ec8ff; flex: 1; word-break: break-all; }
    .smx-finding-tag { background: #2c313d; color: #9aa4b2; border-radius: 6px; padding: 0 6px; font-size: 10px; }
    .smx-root.collapsed { height: auto !important; max-height: none; }
    .smx-root.collapsed .smx-tabs, .smx-root.collapsed .smx-body { display: none; }
    .muted { color: #5c6472; }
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

  /* ------------------------------------------------------------------- AI */

  const AI_STORAGE = 'supermixer_ai_cfg';
  const aiCfg = (() => {
    try { return JSON.parse(localStorage.getItem(AI_STORAGE)) || {}; } catch (e) { return {}; }
  })();

  const SYSTEM_PROMPT =
    'Ты — SuperMixer, ИИ-агент-исследователь веб-страниц. Тебя запустили через DevTools-сниппет на странице пользователя. ' +
    'Твоя задача — максимально полно добывать информацию о странице и помогать в тестировании/поиске. ' +
    'ПРАВИЛА:\n' +
    '1. Не отвечай общими словами — всегда сначала вызывай инструменты и проверяй реальные данные страницы.\n' +
    '2. Начинай с inspect_page, дальше уточняй запросами query_dom / search_responses / run_js.\n' +
    '3. Всё ценное, что нашёл (скрытые поля, токены, API-эндпоинты, структуры карточек, данные из ответов, инъекции) — ' +
    'обязательно сохраняй через save_finding с понятным заголовком. Находки — главный результат работы.\n' +
    '4. В run_js пиши компактный код с return; используй хелперы $, $$, deepData(el), globals(), findInResponses(s), netLog.\n' +
    '5. Для запросов к API страницы сначала смотри get_network, повторяй через replay_request.\n' +
    '6. Отвечай пользователю кратко и по делу, на русском. Сложные структуры показывай после вызова save_finding.';

  function toolDef(name, desc, props, required) {
    return { type: 'function', function: { name, description: desc, parameters: { type: 'object', properties: props, required: required || [] } } };
  }

  const AI_TOOLS = [
    toolDef('run_js',
      'Выполнить произвольный JavaScript на странице и вернуть результат. Мощнейший инструмент: DOM, data-атрибуты, window-глобалы, fetch. Хелперы: $(sel), $$(sel), deepData(el), globals(filter), findInResponses(str), netLog.',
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
      'Повторить/модифицировать HTTP-запрос (URL из get_network/search_responses). Возвращает статус и тело ответа.',
      { url: { type: 'string' }, method: { type: 'string' }, headers: { type: 'object' }, body: { type: 'string' } },
      ['url']),
    toolDef('get_full_dump',
      'Полный дамп: DOM-дерево, формы, скрытые поля, data-атрибуты, storage, скрипты, глобалы. Очень большой — вызывай когда нужно всё.',
      {}),
    toolDef('save_finding',
      'Сохранить находку/артефакт во вкладку «Находки». Вызывай для каждого ценного обнаружения: скрытые поля, токены, API-эндпоинты, структуры данных, уязвимости.',
      {
        title: { type: 'string', description: 'Краткий заголовок находки' },
        type: { type: 'string', description: 'Категория: hidden-field / token / api / data-structure / vulnerability / other' },
        data: { type: 'object', description: 'Данные находки (JSON)' }
      },
      ['title', 'data'])
  ];

  async function aiRunTool(name, args) {
    try {
      switch (name) {
        case 'run_js': {
          const fn = window.eval(
            '(async function(){ const [$,$$]=$H.$,$H.$$; const deepData=$H.deepData,' +
            'globals=$H.globals,findInResponses=$H.findInResponses,netLog=$H.netLog; ' + args.code + ' })()'
          );
          return safeClone(await fn);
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
          const res = await doFetch(args.url, args.method || 'GET', args.headers || {}, args.body || '');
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
        case 'save_finding': {
          const id = addFinding(args.title || 'Находка', args.type || 'other', args.data, 'ai');
          return { saved: true, id };
        }
        default: return { error: 'unknown tool: ' + name };
      }
    } catch (e) {
      return { error: String(e && e.stack || e).slice(0, 500) };
    }
  }

  /* ------------------------------------------------------------ AI chat UI */

  const aiHistory = [{ role: 'system', content: SYSTEM_PROMPT }];
  let aiBusy = false;

  /* -------------------------------------------------- AI transport (CSP-proof)
   * На страницах с жёстким CSP прямой fetch к API блокируется.
   * Фолбэк: открываем relay-вкладку на домене Worker'а (там нет CSP)
   * и гоняем запросы через postMessage. postMessage не входит в connect-src.
   */

  // relay-вкладка — общая: повторный запуск сниппета не должен терять/дублировать её
  if (!window.__smxRelay) window.__smxRelay = { win: null };
  const relay = window.__smxRelay;
  // relay-очередь и listener — общие на страницу: повторный запуск сниппета
  // не плодит listener'ы со ссылками на мёртвые замыкания прошлого инстанса
  const relayPending = window.__smxRelayPending || (window.__smxRelayPending = new Map());
  let relayMsgId = 0;

  if (!window.__smxMsgHooked) {
    window.__smxMsgHooked = true;
    window.addEventListener('message', (ev) => {
      const msg = ev.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'relay-ready') {
        return; // relay-вкладка готова; сам факт открытия проверяем через relay.win
      }
      if (msg.type !== 'ai-response' || !relayPending.has(msg.id)) return;
      const { resolve } = relayPending.get(msg.id);
      relayPending.delete(msg.id);
      resolve(msg);
    });
  }

  // вызывать ТОЛЬКО из обработчика клика (user gesture), иначе popup-блокировщик
  function openRelay() {
    if (relay.win && !relay.win.closed) { relay.win.focus(); return true; }
    relay.ready = false;
    const base = (aiCfg.baseUrl || '').split('/proxy')[0];
    if (!base) { toast('Сначала настрой Base URL (⚙)'); return false; }
    relay.win = window.open(base + '/relay', 'smx_relay', 'width=320,height=160');
    if (!relay.win) { toast('Popup заблокирован — разреши всплывающие окна для этого сайта'); return false; }
    // страховка: если ready не пришёл (страница могла загрузиться до listener'а)
    setTimeout(() => { relay.ready = true; }, 4000);
    return true;
  }

  function relayRequest(url, opts) {
    return new Promise((resolve, reject) => {
      if (!relay.win || relay.win.closed) {
        reject(new Error('Relay-вкладка закрыта — нажми кнопку "Relay" на панели и повтори'));
        return;
      }
      const id = 'r' + (++relayMsgId);
      relayPending.set(id, { resolve });
      let tries = 0;
      const t = setInterval(() => {
        if (!relayPending.has(id)) { clearInterval(t); return; }
        if (++tries > 40) { clearInterval(t); relayPending.delete(id); reject(new Error('relay-вкладка не ответила')); return; }
        try {
          relay.win.postMessage({
            type: 'ai-request', id, url,
            method: opts.method, headers: opts.headers,
            body: typeof opts.body === 'string' ? opts.body : undefined
          }, '*');
        } catch (e) { /* окно закрылось */ }
      }, 500);
    });
  }

  async function aiTransport(url, opts) {
    // 1) прямой запрос
    try {
      const resp = await fetch(url, opts);
      return { ok: resp.ok, status: resp.status, text: await resp.text() };
    } catch (e) { /* CSP / сеть — идём через relay */ }
    // 2) через relay-вкладку
    if (!relayWin || relayWin.closed)
      throw new Error('Сайт блокирует прямые запросы (CSP). Нажми кнопку "⚡Relay" на панели SuperMixer (откроется служебная вкладка — не закрывай её) и повтори вопрос.');
    const r = await relayRequest(url, opts);
    return { ok: r.ok, status: r.status, text: r.text };
  }

  function aiRequest() {
    const url = aiCfg.baseUrl.replace(/\/+$/, '') + '/chat/completions';
    const payload = {
      model: aiCfg.model,
      messages: aiHistory,
      tools: AI_TOOLS,
      tool_choice: 'auto',
      temperature: aiCfg.temperature != null ? Number(aiCfg.temperature) : 0.2,
      max_tokens: Number(aiCfg.maxTokens) || 4096
    };
    return aiTransport(url, {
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
    const send = h('button', { class: 'smx-btn primary' }, '➤');
    const stop = h('button', { class: 'smx-btn', style: 'display:none' }, '■');

    function addMsg(role, text) {
      const cls = { user: 'user', assistant: 'assistant', tool: 'tool', error: 'error', info: 'info' }[role] || 'assistant';
      const m = h('div', { class: 'smx-msg ' + cls });
      const r = h('span', { class: 'role', text: role });
      m.append(r, document.createTextNode(shortStr(text, 4000)));
      log.append(m);
      log.scrollTop = log.scrollHeight;
      return m;
    }

    function setBusy(busy) {
      aiBusy = busy;
      send.disabled = busy;
      send.style.display = busy ? 'none' : '';
      stop.style.display = busy ? '' : 'none';
    }

    let aborted = false;
    stop.addEventListener('click', () => { aborted = true; setBusy(false); addMsg('info', 'Остановлено пользователем'); });

    async function converse() {
      const q = input.value.trim();
      if (!q || aiBusy) return;
      if (!aiCfg.baseUrl || !aiCfg.key || !aiCfg.model) { openSettings(); return; }
      input.value = '';
      addMsg('user', q);
      aiHistory.push({ role: 'user', content: q });
      setBusy(true);
      aborted = false;

      try {
        for (let round = 0; round < 12 && !aborted; round++) {
          const think = addMsg('info', '…думает');
          let msg;
          try { msg = await aiRequest(); }
          catch (err) { think.remove(); addMsg('error', String(err.message || err)); break; }
          think.remove();

          aiHistory.push(msg);

          if (msg.tool_calls && msg.tool_calls.length) {
            if (msg.content) addMsg('assistant', msg.content);
            for (const tc of msg.tool_calls) {
              if (aborted) break;
              const fn = tc.function;
              const args = tryJSON(fn.arguments || '{}') || {};
              addMsg('tool', '🔧 ' + fn.name + '(' + shortStr(JSON.stringify(args), 200) + ')');
              const result = await aiRunTool(fn.name, args);
              addMsg('tool', shortStr(JSON.stringify(result), 300));
              aiHistory.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 60000) });
            }
            trimHistory();
            continue; // новый цикл — модель осмысляет результаты
          }

          if (msg.content) { addMsg('assistant', msg.content); trimHistory(); break; }
        }
      } finally {
        trimHistory();
        setBusy(false);
      }
    }

    send.addEventListener('click', converse);
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') converse(); });

    container.append(log, h('div', { class: 'smx-inputrow' }, input, send, stop));
    if (aiHistory.length === 1)
      addMsg('assistant', 'Привет! Я — ИИ-исследователь этой страницы. Спрашивай: найду скрытые поля, токены, API и структуры данных. Всё ценное сложу во вкладку «Находки».');
  }

  function openSettings() {
    const b = h('div', { class: 'smx-modal-body' });
    const urlIn = h('input', { value: aiCfg.baseUrl || 'https://api.openai.com/v1', placeholder: 'https://api.openai.com/v1' });
    const keyIn = h('input', { value: aiCfg.key || '', placeholder: 'sk-… (для Ollama можно любой)' });
    const modelIn = h('input', { value: aiCfg.model || 'gpt-4o-mini', placeholder: 'gpt-4o-mini' });
    const tempIn = h('input', { value: String(aiCfg.temperature != null ? aiCfg.temperature : 0.2) });
    const maxIn = h('input', { value: String(aiCfg.maxTokens || 4096) });
    b.append(
      h('div', { class: 'muted', text: 'Base URL — любой OpenAI-совместимый: api.openai.com/v1, api.deepseek.com/v1, localhost:11434/v1 (Ollama), openrouter.ai/api/v1' }), urlIn,
      h('div', { class: 'muted', text: 'API-ключ' }), keyIn,
      h('div', { class: 'muted', text: 'Модель' }), modelIn,
      h('div', { class: 'muted', text: 'Temperature (0 = детерминированно)' }), tempIn,
      h('div', { class: 'muted', text: 'Max tokens' }), maxIn
    );
    const testOut = h('div', { class: 'muted', style: 'white-space:pre-wrap' });
    const testBtn = h('button', { class: 'smx-btn' }, 'Тест подключения');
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
        const { ok, status, text } = await aiTransport(base + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 5 })
        });
        const data = tryJSON(text);
        if (ok && data && data.choices) {
          const reply = (data.choices[0].message && data.choices[0].message.content) || '';
          testOut.textContent = '✓ Подключение ОК — модель "' + model + '" ответила: ' + JSON.stringify(shortStr(reply, 80));
          testOut.style.color = '#4ade80';
        } else {
          testOut.textContent = '✗ HTTP ' + status + ': ' + shortStr(text, 300);
          testOut.style.color = '#f87171';
        }
      } catch (err) {
        testOut.textContent = '✗ ' + String(err) + '\n(часто это CORS — сервер должен разрешать браузерные запросы)';
        testOut.style.color = '#f87171';
      }
    });
    b.append(h('div', {}, testBtn), testOut);
    openModal('AI settings', b, [
      h('button', { class: 'smx-btn primary', onclick: () => {
        aiCfg.baseUrl = urlIn.value.trim(); aiCfg.key = keyIn.value.trim();
        aiCfg.model = modelIn.value.trim(); aiCfg.temperature = tempIn.value.trim();
        aiCfg.maxTokens = maxIn.value.trim();
        localStorage.setItem(AI_STORAGE, JSON.stringify(aiCfg));
        document.querySelectorAll('.smx-modal-bg').forEach(m => m.remove());
        toast('Настройки сохранены'); renderTab();
      } }, 'Save')
    ]);
  }

  /* ---------------------------------------------------------- findings tab */

  let renderFindings = null;

  function buildFindings(container) {
    const toolbar = h('div', { style: 'display:flex;gap:6px;margin-bottom:8px' },
      h('button', { class: 'smx-btn', onclick: () => copyText(JSON.stringify(findings, null, 2)) }, 'Copy all'),
      h('button', { class: 'smx-btn', onclick: () => download('supermixer-findings-' + Date.now() + '.json', JSON.stringify(findings, null, 2)) }, 'Download'),
      h('span', { class: 'smx-spacer' }),
      h('button', { class: 'smx-btn', onclick: () => { findings.length = 0; renderFindings(); toast('Находки очищены'); } }, 'Clear')
    );
    const list = h('div');
    container.append(toolbar, list);

    renderFindings = () => {
      list.textContent = '';
      if (findingsBadge) findingsBadge.textContent = findings.length;
      if (!findings.length) {
        list.append(h('div', { class: 'smx-empty', text: 'Пока пусто. Находки добавляет ИИ (инструмент save_finding) во время исследования.' }));
        return;
      }
      [...findings].reverse().forEach((f) => {
        const body = h('div', { style: 'display:none;margin-top:6px' }, jsonTree(f.data));
        const head = h('div', { class: 'smx-finding-head' },
          h('span', { class: 'smx-finding-tag', text: f.type }),
          h('span', { class: 'smx-finding-title', text: f.title }),
          h('span', { class: 'muted', style: 'font-size:10px', text: new Date(f.ts).toLocaleTimeString() })
        );
        head.addEventListener('click', () => {
          const open = body.style.display !== 'none';
          body.style.display = open ? 'none' : '';
        });
        const card = h('div', { class: 'smx-finding' }, head, body,
          h('div', { style: 'display:flex;gap:4px;margin-top:4px' },
            h('button', { class: 'smx-btn', style: 'font-size:10px;padding:1px 7px',
              onclick: (ev) => { ev.stopPropagation(); copyText(JSON.stringify(f.data, null, 2)); } }, 'copy'),
            h('button', { class: 'smx-btn', style: 'font-size:10px;padding:1px 7px',
              onclick: (ev) => { ev.stopPropagation(); const i = findings.indexOf(f); if (i > -1) findings.splice(i, 1); renderFindings(); } }, '✕')));
        list.append(card);
      });
    };
    renderFindings();
  }

  /* ----------------------------------------------------------- main panel */

  document.querySelectorAll('.smx-root,.smx-toast').forEach(n => n.remove());

  // стиль — один на страницу, при повторном запуске не дублируем
  if (!document.getElementById('smx-style')) {
    const style = h('style'); style.id = 'smx-style'; style.textContent = CSS; document.head.appendChild(style);
  }

  const body = h('div', { class: 'smx-body' });
  netBadge = h('span', { class: 'smx-badge', text: String(netLog.length), title: 'перехвачено запросов' });
  findingsBadge = h('span', { class: 'smx-badge', text: String(findings.length), title: 'находок' });

  let activeTab = 'ai';
  let collapsed = false;

  const tabs = [['ai', 'AI'], ['findings', 'Находки']];
  const tabEls = tabs.map(([id, label]) => {
    const el = h('div', { class: 'smx-tab', text: label });
    el.addEventListener('click', () => { activeTab = id; renderTab(); });
    return el;
  });

  function renderTab() {
    tabEls.forEach((el, i) => el.classList.toggle('active', tabs[i][0] === activeTab));
    body.textContent = '';
    if (activeTab === 'ai') buildAI(body);
    else buildFindings(body);
  }

  const collapseBtn = h('button', { class: 'smx-btn', title: 'Свернуть/развернуть' }, '—');
  collapseBtn.addEventListener('click', () => {
    collapsed = !collapsed;
    root.classList.toggle('collapsed', collapsed);
    collapseBtn.textContent = collapsed ? '+' : '—';
  });

  const head = h('div', { class: 'smx-head' },
    h('span', { class: 'smx-title', text: '⚗ SuperMixer AI' }),
    netBadge, findingsBadge,
    h('span', { class: 'smx-spacer' }),
    h('button', { class: 'smx-btn', onclick: openSettings, title: aiCfg.model ? 'Модель: ' + aiCfg.model : 'Настроить API' },
      '⚙' + (aiCfg.model ? ' ' + aiCfg.model : '')),
    h('button', { class: 'smx-btn', title: 'Открыть relay-вкладку (нужно на сайтах со строгим CSP, например Яндекс)', onclick: () => openRelay() }, '⚡Relay'),
    h('button', { class: 'smx-btn', onclick: () => { root.remove(); style.remove(); toast('SuperMixer закрыт'); } }, '✕'),
    collapseBtn
  );

  head.addEventListener('mousedown', (ev) => {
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

  const root = h('div', { class: 'smx-root' },
    head,
    h('div', { class: 'smx-tabs' }, tabEls),
    body
  );
  document.body.appendChild(root);

  // хелперы, доступные ИИ в run_js
  window.$H = { $, $$, deepData, globals: (f) => { const { custom } = collectGlobals(); return f ? custom.filter(c => c.key.includes(f)) : custom; }, findInResponses, netLog };

  installNetHook();
  renderTab();
  toast('SuperMixer AI запущен');
})();
