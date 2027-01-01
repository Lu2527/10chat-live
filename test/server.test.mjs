// 伺服器測試：node test/server.test.mjs
// 推播會被攔在本機，用獨立的 Node 加密函式解開，確認手機收得到、看得懂。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Miniflare, Response, convertV4MiniflareOptions } from 'miniflare';

const pushed = [];
let pushStatus = 201;
const make = (password) => new Miniflare(convertV4MiniflareOptions({
  modules: [
    { type: 'ESModule', path: 'src/worker.js' },
    { type: 'ESModule', path: 'src/push.js' },
  ],
  compatibilityDate: '2026-09-01',
  bindings: { OWNER_PASSWORD: password },
  durableObjects: { HUB: { className: 'Hub', useSQLite: true } },
  serviceBindings: { ASSETS: () => new Response('<link rel="manifest" href="x">', { headers: { 'Content-Type': 'text/html' } }) },
  outboundService: async (req) => {
    pushed.push({ url: req.url, headers: Object.fromEntries(req.headers), body: Buffer.from(await req.arrayBuffer()) });
    return new Response(null, { status: pushStatus });
  },
}));

const H = 'https://chat.test';
const mf = make('correct-horse');
const post = (path, body, headers = {}, m = mf) => m.dispatchFetch(H + path, { method: 'POST', body: JSON.stringify(body ?? {}), headers: { Origin: H, ...headers } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sock(path, { cookie, origin = H } = {}) {
  const res = await mf.dispatchFetch(H + path, { headers: { Upgrade: 'websocket', Origin: origin, ...(cookie ? { Cookie: cookie } : {}) } });
  if (!res.webSocket) return { status: res.status };
  const got = [], ws = res.webSocket, o = { got, code: 0 };
  ws.addEventListener('message', (e) => got.push(JSON.parse(e.data)));
  ws.addEventListener('close', (e) => { o.code = e.code; });
  ws.accept();
  o.send = (d) => ws.send(typeof d === 'string' ? d : JSON.stringify(d));
  o.close = () => ws.close(1000);
  o.wait = async (t, ok = () => true) => {
    for (let i = 0; i < 200; i++) { const m = got.find((x) => x.t === t && ok(x)); if (m) return m; await sleep(10); }
    throw new Error(`等不到 ${t}，收到：${JSON.stringify(got)}`);
  };
  return o;
}
const cid = () => crypto.randomBytes(12).toString('hex');
const test = async (name, fn) => { await fn(); console.log('PASS', name); };

function device() {
  const ec = crypto.createECDH('prime256v1'); ec.generateKeys();
  const auth = crypto.randomBytes(16);
  const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/' + cid(), keys: { p256dh: ec.getPublicKey('base64url'), auth: auth.toString('base64url') } };
  const open = (b) => {
    const salt = b.subarray(0, 16), len = b[20], as = b.subarray(21, 21 + len), data = b.subarray(21 + len);
    const ikm = Buffer.from(crypto.hkdfSync('sha256', ec.computeSecret(as), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ec.getPublicKey(), as]), 32));
    const key = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16));
    const iv = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
    const d = crypto.createDecipheriv('aes-128-gcm', key, iv); d.setAuthTag(data.subarray(-16));
    const out = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
    assert.equal(out.at(-1), 2);
    return JSON.parse(out.subarray(0, -1));
  };
  return { sub, open };
}

let cookie, me, friend, other, A, B;
try {
  await test('沒設密碼或密碼太短時不給登入', async () => {
    const weak = make('short');
    assert.equal((await post('/api/login', { password: 'short' }, {}, weak)).status, 503);
    await weak.dispose();
  });
  await test('沒登入不能進管理端', async () => assert.equal((await settle(await sock('/ws/me'))).code, 4001));
  await test('亂猜連結進不去', async () => assert.equal((await settle(await sock('/ws/c/' + 'x'.repeat(24)))).code, 4004));
  await test('別的網站不能登入，也不能偷開連線', async () => {
    assert.equal((await post('/api/login', { password: 'correct-horse' }, { Origin: 'https://evil.test' })).status, 403);
    assert.equal((await sock('/ws/me', { origin: 'https://evil.test' })).status, 403);
  });
  await test('登入成功，cookie 只限本站', async () => {
    const res = await post('/api/login', { password: 'correct-horse' });
    assert.equal(res.status, 200);
    const set = res.headers.get('set-cookie');
    assert.match(set, /^__Host-s=.*HttpOnly; Secure; SameSite=Strict$/);
    cookie = set.split(';')[0];
  });
  await test('同一來源猜錯 8 次就擋 15 分鐘，別人不受影響', async () => {
    const ip = { 'CF-Connecting-IP': '203.0.113.9' };
    for (let i = 0; i < 8; i++) assert.equal((await post('/api/login', { password: 'no' + i }, ip)).status, 401);
    assert.equal((await post('/api/login', { password: 'correct-horse' }, ip)).status, 429);
    assert.equal((await post('/api/login', { password: 'correct-horse' }, { 'CF-Connecting-IP': '203.0.113.10' })).status, 200);
  });
  await test('新增兩位朋友，互傳訊息', async () => {
    me = await sock('/ws/me', { cookie });
    me.send({ t: 'name', name: 'Lucia' });
    me.send({ t: 'add', name: '小安' }); me.send({ t: 'add', name: '阿德' });
    A = (await me.wait('room', (x) => x.room.name === '小安')).room; B = (await me.wait('room', (x) => x.room.name === '阿德')).room;
    friend = await sock('/ws/c/' + A.token); other = await sock('/ws/c/' + B.token);
    assert.equal((await friend.wait('init')).me, 'Lucia');
    friend.send({ t: 'send', cid: cid(), text: '哈囉' });
    assert.equal((await me.wait('msg')).m.text, '哈囉');
    me.send({ t: 'send', room: A.id, cid: cid(), text: '嗨' });
    await friend.wait('msg', (x) => x.m.text === '嗨');
  });
  await test('同一則重送不會重複', async () => {
    const c = cid();
    for (let i = 0; i < 3; i++) friend.send({ t: 'send', cid: c, text: '只有一則' });
    await sleep(150);
    assert.equal(me.got.filter((x) => x.t === 'msg' && x.m.cid === c).length, 1);
  });
  await test('朋友碰不到別人的聊天室，也不能用站長功能', async () => {
    const before = me.got.length;
    other.send({ t: 'open', room: A.id });
    other.send({ t: 'older', room: A.id, before: 999 });
    for (const t of ['add', 'rename', 'relink', 'drop', 'name']) other.send({ t, room: A.id, name: '駭' });
    other.send({ t: 'send', room: A.id, cid: cid(), text: '想混進去' });
    const m = await me.wait('msg', (x) => x.m.text === '想混進去');
    assert.equal(m.room, B.id);
    assert.ok(!JSON.stringify(other.got).includes('哈囉'));
    assert.ok(!JSON.stringify(friend.got).includes('想混進去'));
    assert.deepEqual(me.got.slice(before).filter((x) => x.t !== 'msg' && x.t !== 'pres'), []);
    assert.ok(!JSON.stringify(other.got).includes(A.token));
  });
  await test('壞資料不會弄垮伺服器', async () => {
    for (const bad of ['{', 'null', '[]', '"x"', '{"t":"send"}', '{"t":"send","cid":"' + cid() + '","text":"   "}', '{"t":"sub","sub":{}}', '{"t":"read","id":"abc"}']) friend.send(bad);
    friend.send({ t: 'send', cid: cid(), text: '還活著' });
    await me.wait('msg', (x) => x.m.text === '還活著');
  });
  await test('推播：加密正確、簽章正確、內容正確', async () => {
    const phone = device();
    me.send({ t: 'vis', v: false }); me.send({ t: 'sub', sub: phone.sub }); await sleep(80);
    friend.send({ t: 'send', cid: cid(), text: '你在嗎？' });
    for (let i = 0; i < 100 && !pushed.length; i++) await sleep(10);
    assert.equal(pushed.length, 1);
    assert.deepEqual(phone.open(pushed[0].body), { title: '小安', body: '你在嗎？', tag: 'r' + A.id, url: '/#r' + A.id });
    const [, t, k] = pushed[0].headers.authorization.match(/^vapid t=(\S+), k=(\S+)$/);
    const [h, p, s] = t.split('.');
    const raw = Buffer.from(k, 'base64url');
    const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') } });
    assert.ok(crypto.verify('sha256', Buffer.from(h + '.' + p), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
    const claims = JSON.parse(Buffer.from(p, 'base64url'));
    assert.equal(claims.aud, 'https://fcm.googleapis.com'); assert.equal(claims.sub, H);
    assert.equal(me.got.find((x) => x.t === 'init').vapid, k);
  });
  await test('正在看畫面的那台不通知，另一台照樣通知', async () => {
    pushed.length = 0;
    me.send({ t: 'vis', v: true }); await sleep(50);
    friend.send({ t: 'send', cid: cid(), text: '看得到' }); await sleep(200);
    assert.equal(pushed.length, 0);
    const second = await sock('/ws/me', { cookie }); const tab = device();
    second.send({ t: 'sub', sub: tab.sub }); await sleep(80); second.close(); await sleep(80);
    friend.send({ t: 'send', cid: cid(), text: '第二台' }); await sleep(200);
    assert.equal(pushed.length, 1); assert.equal(pushed[0].url, tab.sub.endpoint);
  });
  await test('失效的推播訂閱會自動清掉', async () => {
    pushed.length = 0; pushStatus = 410;
    friend.send({ t: 'send', cid: cid(), text: 'a' }); await sleep(200);
    pushStatus = 201; friend.send({ t: 'send', cid: cid(), text: 'b' }); await sleep(200);
    assert.equal(pushed.length, 1);
  });
  await test('推播不能拿來打任意網址', async () => {
    pushed.length = 0;
    for (const endpoint of ['https://evil.test/x', 'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.test/x', 'https://127.0.0.1/']) me.send({ t: 'sub', sub: { ...device().sub, endpoint } });
    me.send({ t: 'vis', v: false }); await sleep(50);
    friend.send({ t: 'send', cid: cid(), text: 'c' }); await sleep(200);
    assert.ok(pushed.every((x) => new URL(x.url).hostname === 'fcm.googleapis.com'));
    assert.ok(pushed.length <= 1);
  });
  await test('換新連結：舊的踢出，新的看得到舊對話', async () => {
    me.got.length = 0; me.send({ t: 'relink', room: A.id });
    const fresh = (await me.wait('room')).room.token;
    await sleep(80); assert.equal(friend.code, 4004);
    assert.equal((await settle(await sock('/ws/c/' + A.token))).code, 4004);
    friend = await sock('/ws/c/' + fresh);
    assert.ok((await friend.wait('hist')).msgs.some((m) => m.text === '哈囉'));
  });
  await test('登出後，已開著的連線也不能再操作', async () => {
    await post('/api/logout', {}, { Cookie: cookie });
    me.send({ t: 'add', name: '不該出現' }); await sleep(100);
    assert.equal(me.code, 4001);
    assert.equal((await settle(await sock('/ws/me', { cookie }))).code, 4001);
  });
  console.log('全部通過');
} finally { await mf.dispose(); }

async function settle(s) { for (let i = 0; i < 100 && !s.code; i++) await sleep(10); return s; }
