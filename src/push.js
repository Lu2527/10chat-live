// Web Push（RFC 8291 內容加密 + RFC 8292 VAPID），只用 WebCrypto，不需要任何套件。

const enc = new TextEncoder();
const EC = { name: 'ECDH', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', namedCurve: 'P-256' };

export const b64u = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64u = (s) =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) { out.set(new Uint8Array(p), at); at += p.byteLength; }
  return out;
}

async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}

export async function newVapidKeys() {
  const pair = await crypto.subtle.generateKey(SIGN, true, ['sign', 'verify']);
  return {
    pub: b64u(await crypto.subtle.exportKey('raw', pair.publicKey)),
    jwk: await crypto.subtle.exportKey('jwk', pair.privateKey),
  };
}

export async function encrypt(text, p256dh, auth) {
  const ua = unb64u(p256dh);
  const eph = await crypto.subtle.generateKey(EC, true, ['deriveBits']);
  const own = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, EC, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256);
  const ikm = await hkdf(unb64u(auth), shared, concat(enc.encode('WebPush: info\0'), ua, own), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const iv = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, concat(enc.encode(text), new Uint8Array([2])));
  return concat(salt, new Uint8Array([0, 0, 16, 0, own.length]), own, body);
}

async function vapidHeader(endpoint, keys, subject) {
  const part = (o) => b64u(enc.encode(JSON.stringify(o)));
  const unsigned = part({ typ: 'JWT', alg: 'ES256' }) + '.' + part({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject,
  });
  const key = await crypto.subtle.importKey('jwk', keys.jwk, SIGN, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned));
  return `vapid t=${unsigned}.${b64u(sig)}, k=${keys.pub}`;
}

// 只准送到各家瀏覽器的官方推播主機，避免有人拿伺服器去打任意網址。
const HOSTS = [/^fcm\.googleapis\.com$/, /\.push\.apple\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];

export function validSub(s) {
  try {
    const u = new URL(s.endpoint);
    return u.protocol === 'https:' && !u.port && s.endpoint.length < 1500 && HOSTS.some((h) => h.test(u.hostname)) &&
      unb64u(s.keys.p256dh).length === 65 && unb64u(s.keys.auth).length === 16;
  } catch { return false; }
}

// 回傳 false 代表這個訂閱已經失效，可以刪掉。
export async function sendPush(sub, payload, keys, subject) {
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidHeader(sub.endpoint, keys, subject),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '259200',
      Urgency: 'high',
    },
    body: await encrypt(JSON.stringify(payload), sub.keys.p256dh, sub.keys.auth),
  });
  await res.body?.cancel();
  if (res.status >= 400 && res.status !== 404 && res.status !== 410) console.warn('push failed', res.status);
  return res.status !== 404 && res.status !== 410;
}
