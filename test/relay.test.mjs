import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, generateKeyPairSync, randomBytes, verify, createPublicKey } from 'node:crypto';
import { createServer } from 'node:http';
import http2 from 'node:http2';
import { mkdtempSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay, checkVapid } from '../relay/relay.mjs';
import { createPush, decrypt, encrypt, loadVapid, vapidAuthorization, b64u, topicOf } from '../lib/push.mjs';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const quiet = { warn() {}, error() {}, info() {} };

/** A phone: its Web Push keys. */
function phone() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return { priv: ecdh.getPrivateKey(), keys: { p256dh: b64u(ecdh.getPublicKey()), auth: b64u(auth) } };
}

async function world() {
  const tmp = mkdtempSync(join(tmpdir(), 'relay-'));
  // Apple: a fake APNs over cleartext HTTP/2 that answers as `apnsAnswer` says.
  const apnsKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  writeFileSync(join(tmp, 'AuthKey.p8'), apnsKey.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const apnsSeen = [];
  const apnsAnswer = { production: [200, ''], sandbox: [200, ''] };
  const fakeApns = (env) => {
    const s = http2.createServer();
    s.on('stream', (stream, headers) => {
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', () => {
        apnsSeen.push({ env, headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        const [status, reason] = apnsAnswer[env];
        stream.respond({ ':status': status });
        stream.end(reason ? JSON.stringify({ reason }) : '');
      });
    });
    return s;
  };
  const prod = fakeApns('production');
  const sand = fakeApns('sandbox');
  const [pp, sp] = [await listen(prod), await listen(sand)];
  // Google: a fake OAuth token endpoint and FCM send endpoint.
  const fcmKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fcmSeen = [];
  const fcmAnswer = { status: 200, body: { name: 'projects/p/messages/1' } };
  const google = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/token') {
        const assertion = new URLSearchParams(text).get('assertion');
        const [h, c, sig] = assertion.split('.');
        const good = verify('sha256', Buffer.from(`${h}.${c}`), fcmKey.publicKey, Buffer.from(sig, 'base64url'));
        res.writeHead(good ? 200 : 400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(good ? { access_token: 'ya29.test', expires_in: 3599 } : { error: 'invalid_grant' }));
      }
      fcmSeen.push({ auth: req.headers.authorization, body: JSON.parse(text) });
      res.writeHead(fcmAnswer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(fcmAnswer.body));
    });
  });
  const gp = await listen(google);
  writeFileSync(join(tmp, 'sa.json'), JSON.stringify({ client_email: 'relay@p.iam.gserviceaccount.com', private_key: fcmKey.privateKey.export({ type: 'pkcs8', format: 'pem' }), project_id: 'p', token_uri: `http://127.0.0.1:${gp}/token` }));
  // The relay.
  let relay;
  const server = createServer((req, res) => relay.handler(req, res));
  const rp = await listen(server);
  const origin = `http://127.0.0.1:${rp}`;
  relay = createRelay({
    origin,
    db: join(tmp, 'data', 'relay.db'),
    apns: { keyFile: join(tmp, 'AuthKey.p8'), keyId: 'KEY1234567', teamId: 'TEAM123456', topic: 'com.kadaliao.dshbots', hosts: { production: `http://127.0.0.1:${pp}`, sandbox: `http://127.0.0.1:${sp}` } },
    fcm: { serviceAccountFile: join(tmp, 'sa.json'), sendUrl: `http://127.0.0.1:${gp}/send` },
    logger: quiet,
  });
  const call = (method, path, body, headers = {}) =>
    fetch(`${origin}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body) });
  const close = () => {
    relay.close();
    for (const s of [server, google, prod, sand]) s.close();
  };
  return { tmp, origin, call, apnsSeen, apnsAnswer, apnsKey, fcmSeen, fcmAnswer, close };
}

test('the relay passes a push from Bots on to APNs, encrypted, and the phone reads it', async () => {
  const w = await world();
  try {
    assert.deepEqual(await (await w.call('GET', '/healthz')).json(), { ok: true, apns: true, fcm: true });
    const privacy = await w.call('GET', '/privacy');
    assert.match(privacy.headers.get('content-type'), /^text\/html/);
    assert.match(await privacy.text(), /隐私政策[\s\S]*Privacy Policy/);
    // The computer: its key; the phone registers with the relay for it.
    const push = createPush({ dir: join(w.tmp, 'bots'), allowHttp: true, logger: quiet });
    const { vapid } = push.info();
    const reg = await w.call('POST', '/v1/endpoints', { platform: 'ios', token: 'ab'.repeat(32), env: 'sandbox', vapid });
    assert.equal(reg.status, 201);
    const { id, secret, endpoint } = await reg.json();
    assert.equal(endpoint, `${w.origin}/w/${id}`);
    assert.ok(secret.length >= 40);
    const p = phone();
    assert.equal(push.subscribe({ endpoint, keys: p.keys, name: 'iPhone', lang: 'zh' }).ok, true);
    const n = await push.send({ kind: 'asks', tag: 'ask-1', urgency: 'high', payload: (lang) => ({ title: lang === 'zh' ? 'Atlas 在问你' : 'Atlas asks', body: '部署到哪台机器？', kind: 'ask', ask: 'ask-1' }) });
    assert.equal(n, 1);
    const seen = w.apnsSeen.at(-1);
    assert.equal(seen.env, 'sandbox');
    assert.equal(seen.headers[':path'], `/3/device/${'ab'.repeat(32)}`);
    assert.equal(seen.headers['apns-topic'], 'com.kadaliao.dshbots');
    assert.equal(seen.headers['apns-push-type'], 'alert');
    assert.equal(seen.headers['apns-priority'], '10');
    assert.equal(seen.headers['apns-collapse-id'], topicOf('ask-1'));
    // The provider token is signed with the team's key.
    const [h, c, sig] = seen.headers.authorization.replace(/^bearer /, '').split('.');
    assert.ok(verify('sha256', Buffer.from(`${h}.${c}`), { key: w.apnsKey.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
    assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'ES256', kid: 'KEY1234567' });
    assert.equal(JSON.parse(Buffer.from(c, 'base64url')).iss, 'TEAM123456');
    // Apple sees only ciphertext; the phone's key opens it.
    assert.equal(seen.body.aps['mutable-content'], 1);
    assert.equal(seen.body.s, id);
    assert.doesNotMatch(JSON.stringify(seen.body), /Atlas|部署/);
    const plain = JSON.parse(decrypt(Buffer.from(seen.body.e, 'base64'), p.priv, p.keys.auth).toString('utf8'));
    assert.deepEqual(plain, { title: 'Atlas 在问你', body: '部署到哪台机器？', kind: 'ask', ask: 'ask-1' });

    // A development build's token sent to production first: the relay tries the other one and remembers it.
    const reg2 = await (await w.call('POST', '/v1/endpoints', { token: 'cd'.repeat(32), env: 'production', vapid })).json();
    w.apnsAnswer.production = [400, 'BadDeviceToken'];
    const p2 = phone();
    push.subscribe({ endpoint: reg2.endpoint, keys: p2.keys, name: 'iPad', kinds: ['tasks'] });
    push.subscribe({ endpoint, keys: p.keys, kinds: ['asks'] });
    assert.equal(await push.send({ kind: 'tasks', payload: () => ({ title: 't', body: 'b' }) }), 1, 'only the iPad hears about tasks');
    assert.deepEqual(w.apnsSeen.slice(-2).map((s) => s.env), ['production', 'sandbox']);
    w.apnsAnswer.production = [200, ''];

    // Apple says the device is gone: the relay forgets it, and so does the computer.
    w.apnsAnswer.sandbox = [410, 'Unregistered'];
    assert.equal(push.count, 2);
    await push.send({ kind: 'asks', payload: () => ({ title: 't', body: 'b' }) });
    assert.equal(push.count, 1, 'the iPhone is gone; the iPad stays');
    assert.equal((await w.call('POST', `/w/${id}`, encrypt(Buffer.from('x'), p.keys.p256dh, p.keys.auth), { authorization: vapidAuthorization(endpoint, loadVapid(join(w.tmp, 'bots', 'push-key.pem'))), 'content-encoding': 'aes128gcm', ttl: '60' })).status, 404);
    // Kept for the account only.
    // Windows keeps mode at 0o666 and chmod never fails there, so the mode bits are a POSIX-only check.
    if (process.platform !== 'win32') assert.equal(statSync(join(w.tmp, 'bots', 'push.json')).mode & 0o777, 0o600);
    // Windows keeps mode at 0o666 and chmod never fails there, so the mode bits are a POSIX-only check.
    if (process.platform !== 'win32') assert.equal(statSync(join(w.tmp, 'bots', 'push-key.pem')).mode & 0o777, 0o600);
  } finally {
    w.close();
  }
});

test('the relay passes a push on to FCM for an Android phone', async () => {
  const w = await world();
  try {
    const push = createPush({ dir: join(w.tmp, 'bots'), allowHttp: true, logger: quiet });
    const token = 'fcm-token_123:APA91bH' + 'x'.repeat(100);
    const r = await (await w.call('POST', '/v1/endpoints', { platform: 'android', token, vapid: push.info().vapid })).json();
    const p = phone();
    push.subscribe({ endpoint: r.endpoint, keys: p.keys, lang: 'en' });
    assert.equal(await push.send({ kind: 'messages', tag: 'chat-atlas', payload: () => ({ title: 'Atlas', body: 'Done: the build is green.' }) }), 1);
    const seen = w.fcmSeen.at(-1);
    assert.equal(seen.auth, 'Bearer ya29.test');
    assert.equal(seen.body.message.token, token);
    assert.equal(seen.body.message.android.priority, 'HIGH');
    assert.equal(seen.body.message.android.collapse_key, topicOf('chat-atlas'));
    assert.equal(seen.body.message.data.s, r.id);
    assert.deepEqual(JSON.parse(decrypt(Buffer.from(seen.body.message.data.e, 'base64'), p.priv, p.keys.auth)), { title: 'Atlas', body: 'Done: the build is green.' });
    // Google says the token is gone.
    w.fcmAnswer.status = 404;
    w.fcmAnswer.body = { error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } };
    await push.send({ kind: 'messages', payload: () => ({ title: 't', body: 'b' }) });
    assert.equal(push.count, 0);
  } finally {
    w.close();
  }
});

test('the relay checks who posts, what, and how much', async () => {
  const w = await world();
  try {
    const vapid = loadVapid(join(w.tmp, 'k1.pem'));
    const other = loadVapid(join(w.tmp, 'k2.pem'));
    for (const bad of [
      { token: 'zz', env: 'sandbox', vapid: vapid.publicKey },
      { token: 'ab'.repeat(32), env: 'staging', vapid: vapid.publicKey },
      { token: 'ab'.repeat(32), env: 'sandbox', vapid: 'nope' },
      { platform: 'windows', token: 'ab'.repeat(32), vapid: vapid.publicKey },
      { platform: 'android', token: 'has spaces in it and is long enough', vapid: vapid.publicKey },
    ]) {
      assert.equal((await w.call('POST', '/v1/endpoints', bad)).status, 400, JSON.stringify(bad));
    }
    const { id, secret, endpoint } = await (await w.call('POST', '/v1/endpoints', { token: 'ef'.repeat(32), env: 'sandbox', vapid: vapid.publicKey })).json();
    const p = phone();
    const body = encrypt(Buffer.from('{}'), p.keys.p256dh, p.keys.auth);
    const post = (headers, b = body) => w.call('POST', `/w/${id}`, b, { 'content-encoding': 'aes128gcm', ttl: '60', ...headers });
    assert.equal((await post({})).status, 401, 'no VAPID');
    assert.equal((await post({ authorization: vapidAuthorization(endpoint, other) })).status, 403, 'another computer’s key');
    assert.equal((await post({ authorization: vapidAuthorization('https://elsewhere.example/w/x', vapid) })).status, 401, 'another audience');
    assert.equal((await post({ authorization: vapidAuthorization(endpoint, vapid, { now: Date.now() - 13 * 3600_000 }) })).status, 401, 'expired');
    const auth = vapidAuthorization(endpoint, vapid);
    assert.equal((await post({ authorization: auth, 'content-encoding': 'gzip' })).status, 400);
    assert.equal((await post({ authorization: auth, ttl: '' })).status, 400);
    assert.equal((await post({ authorization: auth }, Buffer.alloc(3000))).status, 413);
    assert.equal((await post({ authorization: auth }, Buffer.alloc(200))).status, 400, 'not aes128gcm');
    assert.equal((await post({ authorization: auth })).status, 201);
    assert.equal(checkVapid(auth, vapid.publicKey, { origin: w.origin }), null);
    // Changing or removing an endpoint takes its secret.
    assert.equal((await w.call('PUT', `/v1/endpoints/${id}`, { token: '12'.repeat(32) }, { authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await w.call('PUT', `/v1/endpoints/${id}`, { token: '12'.repeat(32) }, { authorization: `Bearer ${secret}` })).status, 200);
    await post({ authorization: auth });
    assert.equal(w.apnsSeen.at(-1).headers[':path'], `/3/device/${'12'.repeat(32)}`);
    assert.equal((await w.call('DELETE', `/v1/endpoints/${id}`, undefined, { authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await w.call('DELETE', `/v1/endpoints/${id}`, undefined, { authorization: `Bearer ${secret}` })).status, 204);
    assert.equal((await post({ authorization: auth })).status, 404);
    // Ten registrations a minute from one address.
    let last = 0;
    for (let i = 0; i < 12; i += 1) last = (await w.call('POST', '/v1/endpoints', { token: `${i}`.padStart(2, '0').repeat(32), env: 'sandbox', vapid: vapid.publicKey }, { 'x-forwarded-for': '203.0.113.9' })).status;
    assert.equal(last, 429);
  } finally {
    w.close();
  }
});

test('the computer’s side: phones subscribe, choose what they hear, and a bad subscription is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'push-'));
  const push = createPush({ dir, logger: quiet });
  const p = phone();
  assert.equal(push.subscribe({ endpoint: 'http://relay.example/w/1', keys: p.keys }).ok, false, 'https only');
  assert.equal(push.subscribe({ endpoint: 'https://relay.example/w/1', keys: { ...p.keys, p256dh: b64u(Buffer.alloc(65, 4)) } }).ok, false, 'not on the curve');
  assert.equal(push.subscribe({ endpoint: 'https://relay.example/w/1', keys: { ...p.keys, auth: 'abc' } }).ok, false);
  const a = push.subscribe({ endpoint: 'https://relay.example/w/1', keys: p.keys, name: 'iPhone', lang: 'zh', kinds: ['asks', 'bogus'] });
  assert.deepEqual(a.phone.kinds, ['asks']);
  const again = push.subscribe({ endpoint: 'https://relay.example/w/1', keys: p.keys });
  assert.equal(again.phone.id, a.phone.id, 'the same endpoint is the same phone');
  assert.equal(again.phone.lang, 'zh');
  assert.equal(push.info().phones.length, 1);
  assert.equal(JSON.stringify(push.info()).includes(p.keys.auth), false, 'the view leaves the keys out');
  // Read back by the next process.
  const next = createPush({ dir, logger: quiet });
  assert.equal(next.info().vapid, push.info().vapid);
  assert.equal(next.unsubscribe({ id: a.phone.id }).removed, 1);
  assert.equal(JSON.parse(readFileSync(join(dir, 'push.json'), 'utf8')).phones.length, 0);
  assert.equal(createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(Buffer.from(push.info().vapid, 'base64url').subarray(1, 33)), y: b64u(Buffer.from(push.info().vapid, 'base64url').subarray(33)) }, format: 'jwk' }).asymmetricKeyType, 'ec');
});

test('encryption matches RFC 8291’s example', () => {
  const B = (s) => Buffer.from(s, 'base64url');
  const body = encrypt(Buffer.from('When I grow up, I want to be a watermelon'), 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', 'BTBZMqHH6r4Tts7J_aSIgg', {
    salt: B('DGv6ra1nlYgDCS1FRnbzlw'),
    senderPrivate: B('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
  });
  assert.equal(body.toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  assert.equal(decrypt(body, B('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94'), 'BTBZMqHH6r4Tts7J_aSIgg').toString(), 'When I grow up, I want to be a watermelon');
});

test('what a notification says, in the phone’s language', async () => {
  const { askNote, taskNote, messageNote, notifiesOf } = await import('../lib/push.mjs');
  assert.deepEqual(askNote({ questions: [{ question: 'Which **database**?' }, { question: 'Region?' }] }, 'Atlas', 'zh'), { title: 'Atlas 在问你', body: 'Which database?（还有 1 个问题）' });
  assert.deepEqual(askNote({ questions: [{ question: 'Which database?' }] }, 'Atlas', 'en'), { title: 'Atlas has a question', body: 'Which database?' });
  assert.deepEqual(askNote({ approval: { tool: 'bash', display: { en: 'Run `rm -rf build`' } }, questions: [] }, 'Nova', 'zh'), { title: 'Nova 需要你批准', body: 'Run rm -rf build' });
  const t = { title: 'Ship the release', reports: [{ status: 'blocked', text: 'The signing key is missing.' }] };
  assert.deepEqual(taskNote(t, 'failed', 'Atlas', 'zh'), { title: '任务失败：Ship the release', body: 'Atlas：The signing key is missing.' });
  assert.deepEqual(taskNote({ title: 'Ship', reports: [] }, 'stalled', 'Atlas', 'en'), { title: 'Task stalled: Ship', body: 'Atlas' });
  assert.deepEqual(messageNote({ text: '', delivered: [{}, {}] }, 'Atlas', 'en'), { title: 'Atlas', body: 'sent 2 files' });
  assert.equal(messageNote({ text: 'x'.repeat(400) }, 'Atlas', 'en').body.length, 200);
  assert.equal(notifiesOf({ kind: 'reply', to: 'user', text: 'hi' }), true);
  for (const m of [{ kind: 'reply', to: 'user', via: 'slack' }, { kind: 'reply', to: 'user', notSent: true }, { kind: 'dm', to: 'user' }, { kind: 'reply', to: 'nova' }, { kind: 'reply', to: 'user', hidden: true }]) assert.equal(notifiesOf(m), false, JSON.stringify(m));
});
