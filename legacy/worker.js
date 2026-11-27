/* SuperMixer hub worker: Telegram-интеграция + старые /relay и /proxy.
 *
 * Требуемые bindings (CF dashboard):
 *   KV namespace: KV
 *   Secrets/vars: BOT_TOKEN, ALLOWED_CHAT_ID, TAB_SECRET
 * Вебхук (один раз после deploy):
 *   https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://<worker>/tg/webhook
 *
 * KV-ключи:
 *   tab:<id>   {secret,title,url,lastSeen}   TTL 90s (heartbeat продлевает)
 *   stat:<id>  {status,updated}              TTL 300s
 *   cmd:<id>   [{op,arg,ts}]                 TTL 10min
 *   idx:tabs   JSON-массив активных id
 */

const RELAY_HTML = `<!doctype html><html><body><script>
window.addEventListener('message', async (ev) => {
  const msg = ev.data;
  if (!msg || msg.type !== 'ai-request' || !msg.id) return;
  try {
    const resp = await fetch(msg.url, {
      method: msg.method || 'POST',
      headers: msg.headers || { 'Content-Type': 'application/json' },
      body: msg.body
    });
    const text = await resp.text();
    ev.source.postMessage({ type: 'ai-response', id: msg.id, ok: resp.ok, status: resp.status, text }, ev.origin);
  } catch (e) {
    ev.source.postMessage({ type: 'ai-response', id: msg.id, ok: false, status: 0, text: String(e) }, ev.origin);
  }
});
window.opener && window.opener.postMessage({ type: 'relay-ready' }, '*');
<\/script><body style="background:#14161c;color:#9aa4b2;font:12px monospace;display:flex;align-items:center;justify-content:center">
SuperMixer relay — не закрывайте эту вкладку, сверните её.</html>`;

const TAB_TTL = 90;        // сек: вкладка считается живой
const STAT_TTL = 300;
const CMD_TTL = 600;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json', ...extra }
  });
}

async function tgSend(env, text) {
  if (!env.BOT_TOKEN || !env.ALLOWED_CHAT_ID) return;
  try {
    await fetch('https://api.telegram.org/bot' + env.BOT_TOKEN + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.ALLOWED_CHAT_ID, text: String(text).slice(0, 3900) })
    });
  } catch (e) { /* не роняем запрос из-за TG */ }
}

async function updateTabIndex(env, addId, removeIds = []) {
  const raw = await env.KV.get('idx:tabs');
  let ids = [];
  try { ids = JSON.parse(raw || '[]') || []; } catch (e) { ids = []; }
  const set = new Set(ids);
  if (addId) set.add(addId);
  removeIds.forEach(id => set.delete(id));
  // чистим мёртвые: оставляем только те, чей tab: жив
  const alive = [];
  for (const id of set) {
    if (await env.KV.get('tab:' + id)) alive.push(id);
  }
  await env.KV.put('idx:tabs', JSON.stringify(alive));
  return alive;
}

async function readBody(req) {
  try { return await req.json(); } catch (e) { return {}; }
}

function authTab(env, body, url) {
  const id = body.id || url.searchParams.get('id');
  const secret = body.secret || url.searchParams.get('secret');
  if (!id || !secret || secret !== env.TAB_SECRET) return null;
  return id;
}

async function handleWebhook(env, req) {
  const upd = await readBody(req);
  const msg = upd.message || upd.edited_message;
  if (!msg || !msg.text) return json({ ok: true });
  if (String(msg.chat.id) !== String(env.ALLOWED_CHAT_ID)) return json({ ok: true, note: 'чужой чат' });
  const text = msg.text.trim();
  const [cmdRaw, ...rest] = text.split(/\s+/);
  const cmd = cmdRaw.toLowerCase();
  const arg = text.slice(cmdRaw.length).trim();

  if (cmd === '/tabs' || cmd === '/start') {
    const ids = await updateTabIndex(env, null);
    if (!ids.length) { await tgSend(env, 'Нет живых вкладок SuperMixer.'); return json({ ok: true }); }
    const lines = ['Живые вкладки:'];
    for (const id of ids) {
      const t = JSON.parse((await env.KV.get('tab:' + id)) || '{}');
      const st = JSON.parse((await env.KV.get('stat:' + id)) || '{}');
      lines.push('• ' + id + ' — ' + (t.title || '?').slice(0, 60) + '\n  ' + (t.url || '').slice(0, 80) +
        '\n  ' + (st.status || 'idle'));
    }
    await tgSend(env, lines.join('\n'));
    return json({ ok: true });
  }

  // команды с id: /scan <id> <задача>, /stop <id>, /status <id>
  const parts = arg.split(/\s+/);
  const id = parts[0];
  if (!id) return json(await tgSend(env, 'Укажи id вкладки: ' + cmd + ' <id> … (список: /tabs)'), 200);

  if (cmd === '/scan') {
    const task = arg.slice(id.length).trim();
    if (!task) { await tgSend(env, 'Формат: /scan <id> <задача>'); return json({ ok: true }); }
    if (!(await env.KV.get('tab:' + id))) { await tgSend(env, 'Вкладка ' + id + ' не найдена (/tabs)'); return json({ ok: true }); }
    const q = JSON.parse((await env.KV.get('cmd:' + id)) || '[]') || [];
    q.push({ op: 'scan', arg: task, ts: Date.now() });
    await env.KV.put('cmd:' + id, JSON.stringify(q), { expirationTtl: CMD_TTL });
    await tgSend(env, '▶ Задача поставлена в очередь вкладке ' + id + '.');
    return json({ ok: true });
  }
  if (cmd === '/stop') {
    if (!(await env.KV.get('tab:' + id))) { await tgSend(env, 'Вкладка ' + id + ' не найдена'); return json({ ok: true }); }
    const q = JSON.parse((await env.KV.get('cmd:' + id)) || '[]') || [];
    q.push({ op: 'stop', ts: Date.now() });
    await env.KV.put('cmd:' + id, JSON.stringify(q), { expirationTtl: CMD_TTL });
    await tgSend(env, '■ Стоп поставлен в очередь вкладке ' + id + '.');
    return json({ ok: true });
  }
  if (cmd === '/status') {
    const t = JSON.parse((await env.KV.get('tab:' + id)) || 'null');
    if (!t) { await tgSend(env, 'Вкладка ' + id + ' не найдена (мертва или не регистрировалась)'); return json({ ok: true }); }
    const st = JSON.parse((await env.KV.get('stat:' + id)) || '{}');
    await tgSend(env, '⚙ ' + id + ' — ' + (t.title || '?').slice(0, 60) +
      '\nСтатус: ' + (st.status || 'idle') +
      '\nОбновлён: ' + (st.updated ? new Date(st.updated).toISOString().slice(11, 19) + ' UTC' : '—'));
    return json({ ok: true });
  }
  await tgSend(env, 'Команды: /tabs, /scan <id> <задача>, /stop <id>, /status <id>');
  return json({ ok: true });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (url.pathname === '/relay') {
      return new Response(RELAY_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }

    if (url.pathname === '/tg/webhook' && req.method === 'POST') {
      if (!env.KV || !env.BOT_TOKEN) return json({ error: 'worker не настроен (KV/BOT_TOKEN)' }, 500);
      try { return await handleWebhook(env, req); }
      catch (e) { return json({ ok: true, note: String(e) }); }
    }

    if (url.pathname === '/tab/register' && req.method === 'POST') {
      const body = await readBody(req);
      const id = authTab(env, body, url);
      if (!id) return json({ error: 'bad id/secret' }, 403);
      await env.KV.put('tab:' + id, JSON.stringify({
        secret: body.secret, title: String(body.title || '').slice(0, 100),
        url: String(body.url || '').slice(0, 200), lastSeen: Date.now()
      }), { expirationTtl: TAB_TTL });
      await updateTabIndex(env, id);
      return json({ ok: true, id });
    }

    if (url.pathname === '/tab/heartbeat' && req.method === 'POST') {
      const body = await readBody(req);
      const id = authTab(env, body, url);
      if (!id) return json({ error: 'bad id/secret' }, 403);
      const prev = JSON.parse((await env.KV.get('tab:' + id)) || 'null');
      if (prev) {
        prev.lastSeen = Date.now();
        if (body.title) prev.title = String(body.title).slice(0, 100);
        if (body.url) prev.url = String(body.url).slice(0, 200);
        await env.KV.put('tab:' + id, JSON.stringify(prev), { expirationTtl: TAB_TTL });
      }
      if (body.status)
        await env.KV.put('stat:' + id, JSON.stringify({ status: String(body.status).slice(0, 120), updated: Date.now() }), { expirationTtl: STAT_TTL });
      return json({ ok: true });
    }

    if (url.pathname === '/tab/poll' && req.method === 'GET') {
      const id = authTab(env, {}, url);
      if (!id) return json({ error: 'bad id/secret' }, 403);
      const raw = await env.KV.get('cmd:' + id);
      if (raw) await env.KV.delete('cmd:' + id);
      return json({ cmds: raw ? JSON.parse(raw) : [] });
    }

    if (url.pathname === '/tab/event' && req.method === 'POST') {
      const body = await readBody(req);
      const id = authTab(env, body, url);
      if (!id) return json({ error: 'bad id/secret' }, 403);
      const emo = { start: '▶', done: '✅', error: '⚠️', finding: '💎', stop: '■' }[body.kind] || '•';
      await tgSend(env, emo + ' [' + id + '] ' + String(body.text || '').slice(0, 800));
      return json({ ok: true });
    }

    /* ---- старый proxy для AI API ---- */
    const origin = req.headers.get('Origin') || '*';
    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization',
      'Vary': 'Origin'
    };
    if (req.method === 'OPTIONS')
      return new Response(null, { headers: cors });

    const api = url.searchParams.get('api');
    if (!api) return new Response('missing ?api=', { status: 400, headers: cors });

    let target = api;
    const tail = url.pathname.replace(/^\/proxy/, '');
    if (tail && tail !== '/') target = api.replace(/\/+$/, '') + tail;

    const resp = await fetch(target, {
      method: req.method,
      headers: { 'Content-Type': 'application/json', 'Authorization': req.headers.get('Authorization') || '' },
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : await req.text()
    });
    const h = new Headers(resp.headers);
    Object.entries(cors).forEach(([k, v]) => h.set(k, v));
    return new Response(resp.body, { status: resp.status, headers: h });
  }
};
