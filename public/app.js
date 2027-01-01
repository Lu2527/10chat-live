const $ = (id) => document.getElementById(id);
const token = location.pathname.match(/^\/c\/([\w-]+)/)?.[1];
const FRIEND = !!token;
const body = document.body;
const iOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
body.classList.add(FRIEND ? 'friend' : 'owner');

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 無痕模式可能不給存 */ } },
};
const OUTBOX = FRIEND ? 'outbox:' + token : 'outbox:me';

const rooms = new Map();            // id → 聊天室；朋友端固定用 id 0
let cur = null;                     // 目前打開的聊天室 id
let me = '';                        // 站長的名字
let vapid = '';
let outbox = store.get(OUTBOX, []); // 還沒送達的訊息
let ready = false;

const blank = (id) => ({ id, name: '', msgs: [], more: false, loaded: false, online: false, readOther: 0, unread: 0, last: null, typing: 0, draft: '', sentRead: 0 });
if (FRIEND) { rooms.set(0, blank(0)); cur = 0; }
const rid = (d) => (FRIEND ? 0 : d.room);
const own = (m) => (FRIEND ? !m.mine : !!m.mine);

// ---------------------------------------------------------------- 連線

let ws = null, retry = 0, retryTimer = 0, pongTimer = 0;
const open = () => ws?.readyState === 1;
const send = (d) => { if (open()) ws.send(JSON.stringify(d)); };

function connect() {
  clearTimeout(retryTimer);
  if (ws && ws.readyState < 2) return;
  const sock = ws = new WebSocket(`${location.protocol === 'http:' ? 'ws' : 'wss'}://${location.host}/ws/${FRIEND ? 'c/' + token : 'me'}`);
  const giveUp = setTimeout(() => sock.readyState === 0 && sock.close(), 10_000);
  sock.onmessage = (e) => {
    if (sock !== ws) return;
    if (e.data === 'pong') return clearTimeout(pongTimer);
    handle(JSON.parse(e.data));
  };
  sock.onclose = (e) => {
    clearTimeout(giveUp);
    if (sock !== ws) return;
    clearTimeout(pongTimer);
    ready = false; ws = null;
    if (e.code === 4001) return show('login');
    if (e.code === 4004) { store.set(OUTBOX, []); return show('gone'); }
    for (const r of rooms.values()) r.online = false;
    if (body.dataset.view === 'boot') $('boot-text').textContent = '連不上，正在重試…';
    retryTimer = setTimeout(connect, Math.min(15_000, 600 * 2 ** retry++) * (0.7 + Math.random() * 0.6));
    paint();
  };
}

// 心跳：確認連線還活著，也讓對方看到你在線上
function beat(wait = 8000) {
  if (!open()) return connect();
  ws.send('ping');
  clearTimeout(pongTimer);
  const sock = ws;
  pongTimer = setTimeout(() => { if (sock === ws) { sock.close(); sock.onclose({ code: 1006 }); } }, wait);
}
setInterval(() => { if (!document.hidden) beat(); }, 25_000);
setInterval(() => { if (!document.hidden) send({ t: 'pres' }); }, 60_000);
// 送出 5 秒還沒收到確認就再送一次；同一則不會重複出現
setInterval(() => {
  for (const o of outbox.filter((x) => Date.now() - x.ts > 5000).slice(0, 20)) send({ t: 'send', room: o.room, cid: o.cid, text: o.text });
}, 12_000);
// iPhone 切到別的 App 後，舊連線多半已經死了。離開超過 10 秒就直接重連，不等它逾時。
let leftAt = 0;
function wake() {
  retry = 0;
  const sock = ws;
  if (sock && leftAt && Date.now() - leftAt > 10_000) { sock.close(); sock.onclose({ code: 1006 }); connect(); }
  else { send({ t: 'vis', v: true }); beat(3000); markRead(); }
  leftAt = 0;
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return wake();
  leftAt = Date.now();
  send({ t: 'vis', v: false });
});
addEventListener('pageshow', (e) => { if (e.persisted) { leftAt ||= 1; wake(); } });
addEventListener('online', () => { retry = 0; connect(); });

function handle(d) {
  const r = rooms.get(rid(d));
  switch (d.t) {
    case 'init': {
      retry = 0; ready = true; me = d.me; vapid = d.vapid;
      if (FRIEND) rooms.get(0).online = d.online;
      else {
        const ids = new Set(d.rooms.map((x) => x.id));
        for (const id of rooms.keys()) if (!ids.has(id)) rooms.delete(id);
        d.rooms.forEach(upsert);
      }
      send({ t: 'vis', v: !document.hidden });
      if (!FRIEND) { route(); if (cur !== null) send({ t: 'open', room: cur }); }
      else { show('chat'); paint(); }
      for (const o of outbox.slice(0, 40)) send({ t: 'send', room: o.room, cid: o.cid, text: o.text });
      refreshPush();
      if (!FRIEND && !me) openSettings();
      return;
    }
    case 'room': upsert(d.room); return paint();
    case 'added': return showLink(d.room, true);
    case 'gone': rooms.delete(d.room); if (cur === d.room) go(null); return paint();
    case 'name': me = d.me; return paint();
    case 'pres': if (r) { r.online = d.online; if (d.seen) r.seen = d.seen; paintHead(); paintRooms(); paintNudge(); } return;
    case 'typing':
      if (!r) return;
      r.typing = Date.now() + 4000;
      paintTyping(); setTimeout(paintTyping, 4100);
      return;
    case 'read': if (r) { r.readOther = Math.max(r.readOther, d.id); paintLog(); paintNudge(); } return;
    case 'hist': {
      if (!r) return;
      const box = $('scroll'), fromEnd = box.scrollHeight - box.scrollTop, stick = atEnd() || !r.loaded;
      const top = r.msgs[r.msgs.length - 1]?.id ?? 0;
      if (d.older) { r.msgs = merge(d.msgs, r.msgs); r.more = d.more; }
      else if (!r.loaded || (d.more && d.msgs[0]?.id > top)) { r.msgs = d.msgs; r.more = d.more; }
      else r.msgs = merge(r.msgs, d.msgs);
      r.loaded = true;
      r.readOther = Math.max(r.readOther, d.readOther);
      settle(r, d.msgs);
      paint();
      if (r.id === cur) { if (d.older) box.scrollTop = box.scrollHeight - fromEnd; else if (stick) toEnd(); }
      return markRead();
    }
    case 'msg': {
      if (!r) return;
      const stick = atEnd() || own(d.m);
      if (r.loaded) r.msgs = merge(r.msgs, [d.m]);
      r.last = d.m;
      settle(r, [d.m]);
      if (!own(d.m)) { r.typing = 0; if (!FRIEND && !(r.id === cur && !document.hidden)) r.unread++; }
      paint();
      if (r.id === cur) { if (stick) toEnd(); else $('to-end').hidden = false; }
      return markRead();
    }
  }
}

function upsert(x) { rooms.set(x.id, Object.assign(rooms.get(x.id) ?? blank(x.id), x)); }
function merge(a, b) {
  const all = new Map([...a, ...b].map((m) => [m.id, m]));
  return [...all.values()].sort((x, y) => x.id - y.id);
}
function settle(r, msgs) {
  const done = new Set(msgs.filter(own).map((m) => m.cid));
  const left = outbox.filter((o) => !done.has(o.cid));
  if (left.length !== outbox.length) { outbox = left; store.set(OUTBOX, outbox); }
}
function markRead() {
  const r = rooms.get(cur);
  if (!r?.loaded || document.hidden || !open()) return;
  const id = r.msgs.filter((m) => !own(m)).pop()?.id ?? 0;
  if (id > r.sentRead) { r.sentRead = id; send({ t: 'read', room: cur, id }); }
}

// ---------------------------------------------------------------- 畫面

function show(view) {
  body.dataset.view = view;
  for (const v of ['boot', 'gone', 'login']) $(v).hidden = v !== view;
  $('app').hidden = view !== 'chat' && view !== 'list';
  if (view === 'login') $('password').focus();
}
function go(id) { location.hash = id === null ? '' : 'r' + id; }
function route() {
  if (FRIEND || !ready) return;
  const id = Number(location.hash.match(/^#r(\d+)$/)?.[1]);
  const next = rooms.has(id) ? id : null;
  if (next !== cur) {
    if (rooms.has(cur)) rooms.get(cur).draft = $('text').value;
    cur = next;
    $('log').replaceChildren(); nodes.clear();
    $('text').value = rooms.get(cur)?.draft ?? ''; fit();
    if (cur !== null) send({ t: 'open', room: cur });
  }
  show(cur === null ? 'list' : 'chat');
  paint(); toEnd();
}
addEventListener('hashchange', route);

const clock = new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dayKey = (ts) => new Date(ts).toDateString();
function dayName(ts) {
  const d = new Date(ts), now = new Date();
  if (dayKey(ts) === now.toDateString()) return '今天';
  if (dayKey(ts) === new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString()) return '昨天';
  return d.toLocaleDateString('zh-TW', { year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric', month: 'long', day: 'numeric', weekday: 'short' });
}
function shortTime(ts) {
  const day = dayName(ts);
  return day === '今天' ? clock.format(ts) : day === '昨天' ? day : new Date(ts).toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric' });
}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function paint() { paintRooms(); paintHead(); paintLog(); paintTyping(); paintNotice(); paintNudge(); }

// 朋友不在線上、又還沒看到你的訊息時，讓你一鍵傳簡訊叫他來看
const linkOf = (r) => `${location.origin}/c/${r.token}`;
const smsTo = (msg) => `sms:${iOS || /Mac/.test(navigator.userAgent) ? '?&' : '?'}body=${encodeURIComponent(msg)}`;
function paintNudge() {
  const r = rooms.get(cur), stick = atEnd();
  const show = !FRIEND && !!r?.loaded && !r.online && r.msgs.some((m) => own(m) && m.id > r.readOther);
  if (show) {
    $('nudge').firstElementChild.textContent = `${r.name}還沒看到`;
    $('nudge').lastElementChild.href = smsTo(`我留言給你了，點開就能看和回覆：${linkOf(r)}`);
  }
  if ($('nudge').hidden === !show) return;
  $('nudge').hidden = !show;
  if (stick) toEnd();
}

function paintRooms() {
  if (FRIEND) return;
  const list = [...rooms.values()].sort((a, b) => (b.last?.ts ?? b.created) - (a.last?.ts ?? a.created));
  const focus = document.activeElement?.dataset?.room;
  $('rooms').replaceChildren(...list.map((r) => {
    const b = el('button', 'room');
    b.dataset.room = r.id;
    b.setAttribute('aria-current', r.id === cur);
    const name = el('b', r.online ? 'on' : '', r.name);
    if (r.online) name.title = '在線上';
    b.append(name, el('time', '', r.last ? shortTime(r.last.ts) : ''),
      el('span', '', r.last ? (r.last.mine ? '你：' : '') + r.last.text.replace(/\s+/g, ' ') : '還沒有訊息'));
    if (r.unread) b.append(el('span', 'count', r.unread > 99 ? '99+' : r.unread));
    b.onclick = () => go(r.id);
    return b;
  }));
  if (focus) $('rooms').querySelector(`[data-room="${focus}"]`)?.focus();
  $('no-rooms').hidden = list.length > 0;
  const total = list.reduce((n, r) => n + r.unread, 0);
  const others = total - (rooms.get(cur)?.unread ?? 0);
  $('back-count').hidden = !others;
  $('back-count').textContent = others > 99 ? '99+' : others;
  document.title = (total ? `(${total}) ` : '') + '10chat';
}

function paintHead() {
  const r = rooms.get(cur);
  if (!r) return;
  $('btn-back').hidden = $('btn-room').hidden = FRIEND;
  $('chat-name').textContent = FRIEND ? me || '10chat' : r.name;
  if (FRIEND && me) document.title = me + '｜10chat';
  $('chat-status').textContent = !open() ? '連線中斷，正在重新連線…'
    : r.online ? '在線上'
    : FRIEND ? '不在線上，留言他之後會看到'
    : r.seen ? `上次上線：${dayName(r.seen)} ${clock.format(r.seen)}` : '還沒打開過連結';
}

const nodes = new Map(); // 沿用舊的節點，新訊息進來時不會整個重畫
function paintLog() {
  const r = rooms.get(cur);
  if (!r) return;
  const pending = outbox.filter((o) => FRIEND || o.room === cur).map((o) => ({ cid: o.cid, text: o.text, ts: o.ts, mine: FRIEND ? 0 : 1, pending: true }));
  const want = [];
  let day = '', prev = null;
  for (const m of [...r.msgs, ...pending]) {
    if (dayKey(m.ts) !== day) { day = dayKey(m.ts); prev = null; want.push(node('d' + day, () => el('div', 'day', dayName(m.ts)))); }
    const key = (own(m) ? 'o' : 'f') + m.cid;
    const n = node(key, () => { const x = el('div'); x.append(bubble(m.text), el('small')); return x; });
    n.className = 'msg' + (own(m) ? ' own' : '') + (prev && own(prev) === own(m) && m.ts - prev.ts < 300_000 ? ' same' : '');
    const state = m.pending ? (open() ? '傳送中' : '等待連線') : own(m) && m.id <= r.readOther ? '已讀' : '';
    const sig = state + '|' + clock.format(m.ts);
    if (n.dataset.sig !== sig) {
      n.dataset.sig = sig;
      n.lastChild.replaceChildren(...(state ? [el('span', '', state)] : []), el('span', '', m.pending ? '' : clock.format(m.ts)));
    }
    want.push(n); prev = m;
  }
  const log = $('log');
  want.forEach((n, i) => { if (log.children[i] !== n) log.insertBefore(n, log.children[i] ?? null); });
  while (log.children.length > want.length) log.lastChild.remove();
  $('older').hidden = !r.more;
  $('intro').hidden = !r.loaded || r.more;
  $('intro').textContent = FRIEND
    ? '下次點同一個連結，就能繼續聊。拿到連結的人都看得到對話，請不要轉傳。'
    : r.msgs.length ? '對話從這裡開始' : '把連結傳給朋友，他點開就會出現在這裡。';
}
function node(key, make) { if (!nodes.has(key)) nodes.set(key, make()); return nodes.get(key); }
function bubble(text) {
  const p = el('p');
  let at = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'，。！？、；：「」『』（）【】]+/g)) {
    const url = m[0].replace(/[.,!?;:)\]]+$/, '');
    p.append(text.slice(at, m.index));
    const a = el('a', '', url);
    a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer';
    p.append(a);
    at = m.index + url.length;
  }
  p.append(text.slice(at));
  return p;
}
function paintTyping() {
  const on = (rooms.get(cur)?.typing ?? 0) > Date.now(), stick = atEnd();
  if ($('typing').hidden === !on) return;
  $('typing').hidden = !on;
  if (on && stick) toEnd();
}

const atEnd = () => { const b = $('scroll'); return b.scrollHeight - b.scrollTop - b.clientHeight < 80; };
const toEnd = () => { const b = $('scroll'); b.scrollTop = b.scrollHeight; $('to-end').hidden = true; };
$('scroll').addEventListener('scroll', () => { if (atEnd()) $('to-end').hidden = true; }, { passive: true });
$('to-end').onclick = toEnd;
$('older').onclick = () => send({ t: 'older', room: cur, before: rooms.get(cur).msgs[0]?.id });
let wasEnd = true;
$('scroll').addEventListener('scroll', () => { wasEnd = atEnd(); }, { passive: true });
new ResizeObserver(() => { if (wasEnd) toEnd(); }).observe($('scroll'));

// iPhone 鍵盤彈出時，把畫面縮到鍵盤上方
const vv = window.visualViewport;
if (vv && /iP(hone|ad|od)/.test(navigator.userAgent)) {
  const size = () => {
    document.documentElement.style.setProperty('--vh', vv.height + 'px');
    document.documentElement.classList.toggle('kb', innerHeight - vv.height > 120);
    scrollTo(0, 0);
  };
  vv.addEventListener('resize', size); vv.addEventListener('scroll', size); size();
}

// ---------------------------------------------------------------- 輸入

const text = $('text');
const touch = matchMedia('(pointer: coarse)').matches;
if (!touch) text.enterKeyHint = 'send';
function fit() {
  text.style.height = '44px';
  if (text.scrollHeight) text.style.height = Math.min(140, Math.max(44, text.scrollHeight + 2)) + 'px'; // 畫面藏著時量不到高度
  $('send').disabled = !text.value.trim();
}
let lastTyping = 0;
text.addEventListener('input', () => {
  fit();
  if (text.value.trim() && Date.now() - lastTyping > 2500) { lastTyping = Date.now(); send({ t: 'typing', room: cur }); }
});
text.addEventListener('keydown', (e) => {
  // 注音、拼音選字時按的 Enter 不送出；手機上 Enter 是換行
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && !touch) { e.preventDefault(); submit(); }
});
$('send').addEventListener('pointerdown', (e) => e.preventDefault()); // 送出後鍵盤不收起來
$('composer').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
function submit() {
  const t = text.value.trim();
  if (!t || cur === null) return;
  const cid = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
  const o = { room: cur, cid, text: t, ts: Date.now() };
  outbox.push(o); store.set(OUTBOX, outbox);
  send({ t: 'send', room: cur, cid, text: t });
  text.value = ''; lastTyping = 0; fit(); paintLog(); toEnd();
}

// ---------------------------------------------------------------- 通知

const canPush = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const inApp = /FBAN|FBAV|Instagram|Line\/|MicroMessenger/i.test(navigator.userAgent);
const NOTICE = FRIEND ? 'notice:' + token : 'notice:me';

function paintNotice() {
  const box = $('notice'), yes = $('notice-yes');
  let msg = '', action = '';
  if (!store.get(NOTICE, false)) {
    if (canPush && !inApp && Notification.permission === 'default') { msg = '開啟通知，關掉這一頁也不會漏訊息。'; action = '開啟'; }
    else if (FRIEND) msg = ''; // 朋友不必做任何設定；iPhone 收不到通知時，由站長傳簡訊提醒
    else if (inApp) msg = iOS ? '用 Safari 打開這一頁，會比較穩定。' : '用 Chrome 打開這一頁，才能收到通知。';
    else if (!canPush && iOS && !installed) msg = '想收到新訊息通知：按「分享」→「加入主畫面」，再從主畫面打開。';
  }
  box.hidden = !msg || !rooms.has(cur);
  box.firstElementChild.textContent = msg;
  yes.hidden = !action; yes.textContent = action;
}
$('notice-no').onclick = () => { store.set(NOTICE, true); paintNotice(); };
$('notice-yes').onclick = async () => { await enablePush(); paintNotice(); };

async function enablePush() {
  if (!canPush) return toast(iOS && !installed ? '請先加入主畫面，再從主畫面打開' : '這個瀏覽器不支援通知');
  if (await Notification.requestPermission() !== 'granted') return toast('通知沒有開啟，可以到瀏覽器設定打開');
  toast(await refreshPush() ? '通知已開啟' : '通知沒有開成功，請稍後再試');
}
async function refreshPush() {
  if (!canPush || Notification.permission !== 'granted' || !vapid) return false;
  try {
    const reg = await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    const key = Uint8Array.from(atob(vapid.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    let sub = await reg.pushManager.getSubscription();
    const old = sub?.options.applicationServerKey && new Uint8Array(sub.options.applicationServerKey);
    if (old && old.join() !== key.join()) { await sub.unsubscribe(); sub = null; }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    send({ t: 'sub', sub: sub.toJSON() });
    return true;
  } catch (e) { console.warn(e); return false; }
}
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (!FRIEND && typeof e.data?.hash === 'string') location.hash = e.data.hash;
});

// ---------------------------------------------------------------- 站長功能

let toastTimer;
function toast(msg) {
  $('toast').textContent = msg; $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2600);
}
document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => b.closest('dialog').close(); });
document.querySelectorAll('dialog').forEach((d) => d.addEventListener('click', (e) => { if (e.target === d && d.id !== 'dlg-settings') d.close(); }));
const online = () => open() || (toast('現在沒有連線，等一下再試'), false);

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button');
  btn.disabled = true; $('login-error').textContent = '';
  try {
    const res = await fetch('/api/login', { method: 'POST', body: JSON.stringify({ password: $('password').value }) });
    if (res.ok) { $('password').value = ''; show('boot'); connect(); }
    else $('login-error').textContent = (await res.json()).error;
  } catch { $('login-error').textContent = '連不上伺服器，請檢查網路。'; }
  btn.disabled = false;
});
$('btn-back').onclick = () => go(null);
$('btn-add').onclick = () => { $('add-name').value = ''; $('dlg-add').showModal(); };
$('dlg-add').querySelector('form').addEventListener('submit', (e) => {
  const name = $('add-name').value.trim();
  if (!name || !online()) return e.preventDefault();
  send({ t: 'add', name });
});

function showLink(id, isNew) {
  const r = rooms.get(id);
  const url = linkOf(r);
  $('link-title').textContent = isNew ? `「${r.name}」的連結好了` : `「${r.name}」的連結`;
  $('link-url').textContent = url;
  $('link-share').hidden = !navigator.share;
  $('link-copy').onclick = async () => {
    try { await navigator.clipboard.writeText(url); toast('連結已複製'); }
    catch { getSelection().selectAllChildren($('link-url')); toast('請長按連結自行複製'); }
  };
  $('link-sms').href = smsTo(`點開就能跟我聊天，不用安裝：${url}`);
  $('link-share').onclick = () => navigator.share({ text: '點這個連結就能跟我聊天，不用安裝任何東西：', url }).catch(() => {});
  $('dlg-link').showModal();
  if (isNew) go(id);
}
$('btn-room').onclick = () => { $('room-name').value = rooms.get(cur).name; $('dlg-room').showModal(); };
$('dlg-room').querySelector('form').addEventListener('submit', (e) => {
  const name = $('room-name').value.trim();
  if (!name || !online()) return e.preventDefault();
  send({ t: 'rename', room: cur, name });
});
$('room-link').onclick = () => { $('dlg-room').close(); showLink(cur); };
$('room-relink').onclick = () => sure('換新連結？', '舊連結會立刻失效，你要把新連結重新傳給他。對話會保留。', '換新連結', (id) => {
  send({ t: 'relink', room: id });
  setTimeout(() => rooms.has(id) && showLink(id), 600);
});
$('room-drop').onclick = () => sure(`刪除「${rooms.get(cur).name}」？`, '這位朋友和你們的全部對話都會刪除，救不回來。', '全部刪除', (id) => send({ t: 'drop', room: id }));
function sure(title, msg, yes, act) {
  const id = cur;
  $('dlg-room').close();
  $('sure-title').textContent = title; $('sure-text').textContent = msg; $('sure-yes').textContent = yes;
  $('sure-yes').onclick = () => { $('dlg-sure').close(); if (online()) act(id); };
  $('dlg-sure').showModal();
}
function openSettings() {
  if ($('dlg-settings').open) return;
  $('my-name').value = me;
  $('push-state').textContent = !canPush ? (iOS && !installed ? '先加入主畫面才能開啟' : '這個瀏覽器不支援')
    : { granted: '已開啟', denied: '被瀏覽器封鎖，請到瀏覽器設定打開', default: '未開啟，按這裡開啟' }[Notification.permission];
  $('dlg-settings').showModal();
}
$('btn-settings').onclick = openSettings;
$('dlg-settings').querySelector('form').addEventListener('submit', (e) => {
  const name = $('my-name').value.trim();
  if (!name || !online()) return e.preventDefault();
  send({ t: 'name', name });
});
$('set-push').onclick = async () => { $('dlg-settings').close(); await enablePush(); };
$('logout').onclick = async () => {
  try {
    const sub = canPush && await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
    if (sub) { send({ t: 'unsub', endpoint: sub.endpoint }); await sub.unsubscribe(); }
  } catch { /* 沒有訂閱就算了 */ }
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  location.href = '/';
};

connect();
