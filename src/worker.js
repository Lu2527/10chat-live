import { DurableObject } from 'cloudflare:workers';
import { b64u, newVapidKeys, sendPush, validSub } from './push.js';

const MAX_TEXT = 4000;      // 單則訊息字數上限
const PAGE = 50;            // 每次載入幾則
const SESSION_DAYS = 90;    // 你登入後多久要重新登入
const MIN_PASSWORD = 10;    // 管理密碼最短長度
const FRESH_MS = 70_000;    // 超過這段時間沒有心跳，就不算在線上

// ---------------------------------------------------------------- 入口

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p.startsWith('/ws/')) return env.HUB.getByName('main').fetch(req);
    if (p.startsWith('/api/')) return secure(await env.HUB.getByName('main').fetch(req), url);

    if (req.method !== 'GET' && req.method !== 'HEAD') return secure(new Response('Method not allowed', { status: 405 }), url);

    const friend = p.match(/^\/c\/([\w-]{20,40})(\/app\.webmanifest)?$/);
    if (friend?.[2]) return secure(manifest(`/c/${friend[1]}`), url);
    if (p === '/app.webmanifest') return secure(manifest('/'), url);
    if (p === '/' || friend) {
      const page = await env.ASSETS.fetch(new Request(new URL('/', url), { headers: { accept: 'text/html' } }));
      const base = friend ? `/c/${friend[1]}` : '';
      return secure(new HTMLRewriter().on('link[rel=manifest]', {
        element(el) { el.setAttribute('href', `${base}/app.webmanifest`); },
      }).transform(page), url);
    }
    return secure(await env.ASSETS.fetch(req), url);
  },
};

function manifest(start) {
  return new Response(JSON.stringify({
    name: '10chat', short_name: '10chat', lang: 'zh-Hant-TW', id: start, start_url: start, scope: start,
    display: 'standalone', background_color: '#d6eaf6', theme_color: '#d6eaf6',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }), { headers: { 'Content-Type': 'application/manifest+json' } });
}

function secure(res, url) {
  const r = new Response(res.body, res);
  r.headers.set('Content-Security-Policy',
    `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; manifest-src 'self'; worker-src 'self'; ` +
    `connect-src 'self' wss://${url.host}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`);
  r.headers.set('X-Content-Type-Options', 'nosniff');
  r.headers.set('Referrer-Policy', 'no-referrer');
  r.headers.set('X-Robots-Tag', 'noindex, nofollow');
  r.headers.set('Cache-Control', 'no-cache');
  return r;
}

// ---------------------------------------------------------------- 工具

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const random = (bytes) => b64u(crypto.getRandomValues(new Uint8Array(bytes)));
const sha = async (s) => b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const cleanName = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
const sameSecret = (a, b) => {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
};

// ---------------------------------------------------------------- 聊天室本體
// 身分用 room 表示：0 = 你（站長），其他數字 = 某位朋友的聊天室編號。

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.rate = new WeakMap();
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rooms(
        id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT UNIQUE NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL,
        read_me INTEGER NOT NULL DEFAULT 0, read_fr INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS msgs(
        id INTEGER PRIMARY KEY AUTOINCREMENT, room INTEGER NOT NULL, mine INTEGER NOT NULL, cid TEXT NOT NULL,
        text TEXT NOT NULL, ts INTEGER NOT NULL, UNIQUE(room, mine, cid));
      CREATE INDEX IF NOT EXISTS msgs_room ON msgs(room, id);
      CREATE TABLE IF NOT EXISTS subs(endpoint TEXT, room INTEGER, json TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY(endpoint, room));
      CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, pw TEXT NOT NULL, exp INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS fails(ip TEXT NOT NULL, ts INTEGER NOT NULL);
    `);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  all(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
  one(q, ...a) { return this.all(q, ...a)[0]; }
  get(k) { return this.one('SELECT v FROM kv WHERE k=?', k)?.v; }
  set(k, v) { if (this.get(k) !== v) this.sql.exec('INSERT OR REPLACE INTO kv VALUES(?,?)', k, v); }

  // ---------- HTTP

  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    const origin = req.headers.get('Origin');
    const sameOrigin = (() => { try { return new URL(origin).host === url.host; } catch { return false; } })();

    if (p.startsWith('/ws/')) {
      if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected websocket', { status: 426 });
      if (!sameOrigin) return new Response('Forbidden', { status: 403 });
      this.set('origin', url.origin);
      return this.connect(req, p);
    }

    if (req.method !== 'POST') return json({ error: 'Not found' }, 404);
    if (!sameOrigin) return json({ error: 'Forbidden' }, 403);
    if (p === '/api/login') return this.login(req);
    if (p === '/api/logout') {
      const s = this.cookie(req);
      if (s) this.sql.exec('DELETE FROM sessions WHERE hash=?', await sha(s));
      return json({ ok: true }, 200, { 'Set-Cookie': '__Host-s=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict' });
    }
    return json({ error: 'Not found' }, 404);
  }

  cookie(req) { return req.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-s=([\w-]+)/)?.[1]; }
  passwordReady() { return (this.env.OWNER_PASSWORD ?? '').length >= MIN_PASSWORD; }
  passwordTag() { return sha('tag:' + this.env.OWNER_PASSWORD); }

  async login(req) {
    if (!this.passwordReady()) return json({ error: `還沒設定管理密碼，或密碼少於 ${MIN_PASSWORD} 個字。請到 Cloudflare 設定 OWNER_PASSWORD。` }, 503);
    const ip = req.headers.get('CF-Connecting-IP') ?? 'local';
    const now = Date.now();
    this.sql.exec('DELETE FROM fails WHERE ts<?', now - 15 * 60_000);
    if (this.one('SELECT COUNT(*) n FROM fails WHERE ip=?', ip).n >= 8) return json({ error: '密碼錯太多次，請 15 分鐘後再試。' }, 429);
    const body = await req.json().catch(() => ({}));
    if (!sameSecret(await sha(String(body?.password ?? '')), await sha(this.env.OWNER_PASSWORD))) {
      this.sql.exec('INSERT INTO fails VALUES(?,?)', ip, now);
      return json({ error: '密碼不對，再試一次。' }, 401);
    }
    const s = random(32);
    const age = SESSION_DAYS * 86400;
    this.sql.exec('DELETE FROM sessions WHERE exp<?', now);
    this.sql.exec('INSERT INTO sessions VALUES(?,?,?)', await sha(s), await this.passwordTag(), now + age * 1000);
    return json({ ok: true }, 200, { 'Set-Cookie': `__Host-s=${s}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Strict` });
  }

  async loggedIn(req) {
    const s = this.cookie(req);
    if (!s || !this.passwordReady()) return null;
    const hash = await sha(s);
    // 換了管理密碼，舊的登入全部失效
    return this.one('SELECT hash FROM sessions WHERE hash=? AND pw=? AND exp>?', hash, await this.passwordTag(), Date.now())?.hash ?? null;
  }

  // ---------- WebSocket 連線

  async connect(req, p) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const refuse = (code) => {
      server.accept();
      server.close(code, 'refused');
      return new Response(null, { status: 101, webSocket: client });
    };

    let room = 0, session;
    if (p === '/ws/me') {
      session = await this.loggedIn(req);
      if (!session) return refuse(4001);
    } else {
      room = this.one('SELECT id FROM rooms WHERE token=?', p.slice('/ws/c/'.length))?.id;
      if (!room) return refuse(4004);
    }
    if (this.ctx.getWebSockets('r' + room).length >= 20) return refuse(4029);

    this.ctx.acceptWebSocket(server, ['r' + room]);
    server.serializeAttachment({ room, session, vis: false, ts: Date.now(), ep: '' });
    const vapid = (await this.vapid()).pub;
    const me = this.get('name') ?? '';
    if (room === 0) {
      this.to(server, { t: 'init', me, vapid, rooms: this.all('SELECT * FROM rooms').map((r) => this.summary(r)) });
    } else {
      this.to(server, { t: 'init', me, vapid, online: this.online(0) });
      this.history(server, this.room(room));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async vapid() {
    if (!this.get('vapid')) {
      const fresh = JSON.stringify(await newVapidKeys());
      if (!this.get('vapid')) this.set('vapid', fresh);
    }
    return JSON.parse(this.get('vapid'));
  }

  room(id) { return Number.isInteger(id) ? this.one('SELECT * FROM rooms WHERE id=?', id) : undefined; }

  summary(r) {
    return {
      id: r.id, name: r.name, token: r.token, created: r.created, seen: r.seen, online: this.online(r.id),
      readMe: r.read_me, readOther: r.read_fr,
      unread: this.one('SELECT COUNT(*) n FROM msgs WHERE room=? AND mine=0 AND id>?', r.id, r.read_me).n,
      last: this.one('SELECT id,mine,substr(text,1,80) text,ts FROM msgs WHERE room=? ORDER BY id DESC LIMIT 1', r.id) ?? null,
    };
  }

  to(ws, data) { try { ws.send(JSON.stringify(data)); } catch { /* 已斷線 */ } }
  cast(room, data) { for (const ws of this.ctx.getWebSockets('r' + room)) this.to(ws, data); }

  watching(ws) {
    const a = ws.deserializeAttachment();
    const beat = Math.max(a.ts, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0);
    return a.vis && Date.now() - beat < FRESH_MS;
  }
  online(room, except) { return this.ctx.getWebSockets('r' + room).some((ws) => ws !== except && this.watching(ws)); }

  presence(room, except) {
    if (room === 0) {
      const online = this.online(0, except);
      for (const r of this.all('SELECT id FROM rooms')) this.cast(r.id, { t: 'pres', online });
    } else {
      const r = this.room(room);
      if (r) this.cast(0, { t: 'pres', room, online: this.online(room, except), seen: r.seen });
    }
  }

  history(ws, r, before) {
    const rows = before
      ? this.all('SELECT id,mine,cid,text,ts FROM msgs WHERE room=? AND id<? ORDER BY id DESC LIMIT ?', r.id, before, PAGE + 1)
      : this.all('SELECT id,mine,cid,text,ts FROM msgs WHERE room=? ORDER BY id DESC LIMIT ?', r.id, PAGE + 1);
    const more = rows.length > PAGE;
    const owner = ws.deserializeAttachment().room === 0;
    this.to(ws, {
      t: 'hist', room: r.id, older: !!before, more, msgs: rows.slice(0, PAGE).reverse(),
      readOther: owner ? r.read_fr : r.read_me,
    });
  }

  // ---------- 收到訊息

  allow(ws) {
    const now = Date.now();
    const q = this.rate.get(ws) ?? { at: now, n: 0 };
    if (now - q.at > 10_000) { q.at = now; q.n = 0; }
    q.n++;
    this.rate.set(ws, q);
    return q.n <= 60;
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 30_000 || !this.allow(ws)) return;
    let d;
    try { d = JSON.parse(raw); } catch { return; }
    const a = ws.deserializeAttachment();
    const owner = a.room === 0;

    if (owner && !this.one('SELECT 1 FROM sessions WHERE hash=? AND exp>?', a.session, Date.now())) return ws.close(4001, 'signed out');

    switch (d?.t) {
      case 'vis': {
        ws.serializeAttachment({ ...a, vis: !!d.v, ts: Date.now() });
        if (!owner) this.sql.exec('UPDATE rooms SET seen=? WHERE id=?', Date.now(), a.room);
        return this.presence(a.room);
      }
      case 'pres': {
        if (!owner) return this.to(ws, { t: 'pres', online: this.online(0) });
        for (const r of this.all('SELECT id,seen FROM rooms')) this.to(ws, { t: 'pres', room: r.id, online: this.online(r.id), seen: r.seen });
        return;
      }
      case 'sub': {
        if (!validSub(d.sub)) return;
        const sub = { endpoint: d.sub.endpoint, keys: { p256dh: d.sub.keys.p256dh, auth: d.sub.keys.auth } };
        this.sql.exec('INSERT OR REPLACE INTO subs VALUES(?,?,?,?)', sub.endpoint, a.room, JSON.stringify(sub), Date.now());
        this.sql.exec('DELETE FROM subs WHERE room=? AND endpoint NOT IN (SELECT endpoint FROM subs WHERE room=? ORDER BY ts DESC LIMIT 10)', a.room, a.room);
        const ep = await sha(sub.endpoint);
        return ws.serializeAttachment({ ...ws.deserializeAttachment(), ep });
      }
      case 'unsub':
        this.sql.exec('DELETE FROM subs WHERE room=? AND endpoint=?', a.room, String(d.endpoint ?? ''));
        return;
      case 'name':
        if (!owner) return;
        this.set('name', cleanName(d.name));
        for (const r of this.all('SELECT id FROM rooms')) this.cast(r.id, { t: 'name', me: this.get('name') });
        return this.cast(0, { t: 'name', me: this.get('name') });
      case 'add': {
        const name = cleanName(d.name);
        if (!owner || !name) return;
        const r = this.one('INSERT INTO rooms(token,name,created) VALUES(?,?,?) RETURNING *', random(18), name, Date.now());
        this.cast(0, { t: 'room', room: this.summary(r) });
        return this.to(ws, { t: 'added', room: r.id });
      }
    }

    // 以下都是針對某個聊天室的動作。朋友只碰得到自己那一間。
    const r = this.room(owner ? d?.room : a.room);
    if (!r) return;

    switch (d.t) {
      case 'open': return this.history(ws, r);
      case 'older': return Number.isInteger(d.before) && this.history(ws, r, d.before);
      case 'typing': return this.cast(owner ? r.id : 0, { t: 'typing', room: r.id });
      case 'read': {
        const col = owner ? 'read_me' : 'read_fr';
        const top = this.one('SELECT MAX(id) m FROM msgs WHERE room=? AND mine=?', r.id, owner ? 0 : 1).m ?? 0;
        const id = Math.min(Number(d.id) || 0, top);
        if (id <= r[col]) return;
        this.sql.exec(`UPDATE rooms SET ${col}=? WHERE id=?`, id, r.id);
        this.cast(owner ? r.id : 0, { t: 'read', room: r.id, id });
        if (owner) this.cast(0, { t: 'room', room: this.summary(this.room(r.id)) });
        return;
      }
      case 'send': return this.receive(ws, r, owner, d);
      case 'rename': {
        const name = cleanName(d.name);
        if (!owner || !name) return;
        this.sql.exec('UPDATE rooms SET name=? WHERE id=?', name, r.id);
        return this.cast(0, { t: 'room', room: this.summary(this.room(r.id)) });
      }
      case 'relink':
        if (!owner) return;
        this.sql.exec('UPDATE rooms SET token=? WHERE id=?', random(18), r.id);
        this.kick(r.id);
        return this.cast(0, { t: 'room', room: this.summary(this.room(r.id)) });
      case 'drop':
        if (!owner) return;
        this.sql.exec('DELETE FROM msgs WHERE room=?', r.id);
        this.sql.exec('DELETE FROM rooms WHERE id=?', r.id);
        this.kick(r.id);
        return this.cast(0, { t: 'gone', room: r.id });
    }
  }

  kick(room) {
    this.sql.exec('DELETE FROM subs WHERE room=?', room);
    for (const ws of this.ctx.getWebSockets('r' + room)) { try { ws.close(4004, 'link changed'); } catch { /* 已斷線 */ } }
  }

  async receive(ws, r, owner, d) {
    const text = String(d.text ?? '').replace(/\r\n?/g, '\n').trim().slice(0, MAX_TEXT);
    const cid = String(d.cid ?? '');
    if (!text || !/^[\w-]{8,40}$/.test(cid)) return;
    const mine = owner ? 1 : 0;
    // cid 由手機產生：斷線重送同一則時，不會重複出現。
    const find = () => this.one('SELECT id,mine,cid,text,ts FROM msgs WHERE room=? AND mine=? AND cid=?', r.id, mine, cid);
    const dup = find();
    if (dup) return this.to(ws, { t: 'msg', room: r.id, m: dup });
    this.sql.exec('INSERT INTO msgs(room,mine,cid,text,ts) VALUES(?,?,?,?,?)', r.id, mine, cid, text, Date.now());
    const m = find();
    this.cast(r.id, { t: 'msg', room: r.id, m });
    this.cast(0, { t: 'msg', room: r.id, m });
    await this.notify(owner ? r.id : 0, {
      title: owner ? (this.get('name') || '10chat') : r.name,
      body: text.length > 120 ? text.slice(0, 120) + '…' : text,
      tag: 'r' + r.id,
      url: owner ? `/c/${r.token}` : `/#r${r.id}`,
    });
  }

  // 正開著聊天畫面的那台裝置不通知，其他裝置都通知。
  async notify(room, payload) {
    const looking = new Set(this.ctx.getWebSockets('r' + room).filter((ws) => this.watching(ws)).map((ws) => ws.deserializeAttachment().ep));
    const subs = this.all('SELECT endpoint,json FROM subs WHERE room=?', room);
    if (!subs.length) return;
    const keys = await this.vapid();
    await Promise.all(subs.map(async (s) => {
      if (looking.has(await sha(s.endpoint))) return;
      try {
        const alive = await sendPush(JSON.parse(s.json), payload, keys, this.get('origin'));
        if (!alive) this.sql.exec('DELETE FROM subs WHERE endpoint=?', s.endpoint);
      } catch (e) { console.warn('push error', e?.message); }
    }));
  }

  webSocketClose(ws) { this.left(ws); }
  webSocketError(ws) { this.left(ws); }
  left(ws) {
    const { room, vis } = ws.deserializeAttachment() ?? {};
    if (room === undefined) return;
    if (room && vis) this.sql.exec('UPDATE rooms SET seen=? WHERE id=?', Date.now(), room);
    this.presence(room, ws);
  }
}
