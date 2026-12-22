// Community groups end to end: who can find, join, read and write, and what
// people who are not in a private group must never see.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../config/env';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { ChatGroup, ChatMember, ChatMessage, communityModels } from '../Modules/Community_Services/Models';
import { initIdentity } from '../Modules/Identity_Services';
import { ImageBlob, MediaAsset } from '../Modules/Media_Services/Models';
import { setS3Client } from '../Modules/Media_Services/Services/storage';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let mediaRoot = '';
const mailer = new MemoryMailer();
const PASSWORD = 'correct-horse-1';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

type Json = any;
type Who = { id: string; token: string };
async function api(method: string, url: string, body?: unknown, who?: Who | string): Promise<{ status: number; body: Json }> {
  const raw = Buffer.isBuffer(body);
  const token = typeof who === 'string' ? who : who?.token;
  const res = await fetch(`${base}/api/v1${url}`, {
    method,
    headers: { 'content-type': raw ? 'image/png' : 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : raw ? new Uint8Array(body as Buffer) : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}
const account = async (username: string): Promise<Who> => {
  const r = await api('POST', '/auth/register', { username, email: `${username}@example.com`, password: PASSWORD, accountType: 'USER' });
  expect(r.status).toBe(201);
  return { id: r.body.me.user.id, token: r.body.accessToken };
};
const group = async (who: Who, over: object = {}) => {
  const r = await api('POST', '/community/groups', { name: 'Zoro fans', emoji: '⚔️', visibility: 'PUBLIC', ...over }, who);
  expect(r.status).toBe(201);
  return r.body as Json;
};
let n = 0;
const say = (g: Json, who: Who, text: string, over: object = {}) => api('POST', `/community/groups/${g.id}/messages`, { text, clientId: `client-${++n}`, ...over }, who);
const texts = async (g: Json, who: Who) => ((await api('GET', `/community/groups/${g.id}/messages`, undefined, who)).body.items as Json[]).filter((m) => m.kind === 'USER').map((m) => m.text);
const inviteJoin = (g: Json, who: Who, code = g.inviteCode) => api('POST', `/community/invites/${code}/join`, undefined, who);

/** An open page: collects what the server tells it. */
async function listen(who: Who) {
  const stop = new AbortController();
  const res = await fetch(`${base}/api/v1/community/events`, { headers: { authorization: `Bearer ${who.token}` }, signal: stop.signal });
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const events: Json[] = [];
  void (async () => {
    let buffer = '';
    const decoder = new TextDecoder();
    for await (const chunk of res.body as any) {
      buffer += decoder.decode(chunk, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop()!;
      for (const p of parts) if (p.startsWith('data: ')) events.push(JSON.parse(p.slice(6)));
    }
  })().catch(() => undefined);
  const wait = async (check: (e: Json) => boolean) => {
    for (let i = 0; i < 150 && !events.some(check); i++) await new Promise((r) => setTimeout(r, 20));
    const found = events.find(check);
    expect(found).toBeDefined();
    return found;
  };
  await wait((e) => e.type === 'ready');
  return { events, wait, close: () => stop.abort() };
}

let owner: Who;
let mona: Who;
let sam: Who;
let outsider: Who;

beforeAll(async () => {
  mediaRoot = await mkdtemp(path.join(tmpdir(), 'mangawy-chat-'));
  (env.streaming as { mediaRoot: string }).mediaRoot = mediaRoot;
  // Never the real bucket from .env.
  Object.assign(env.storage, { bucket: '', accessKeyId: '', secretAccessKey: '' });
  mongo = await MongoMemoryServer.create();
  await connectMongo(mongo.getUri('mangawy_chat_test'));
  await initIdentity();
  await Promise.all(communityModels.map((m) => (m as unknown as { syncIndexes(): Promise<unknown> }).syncIndexes()));
  const app = createApp({ mailer, oauth: { verify: async () => { throw new Error('not used'); } } });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  owner = await account('chat_owner');
  mona = await account('chat_mona');
  sam = await account('chat_sam');
  outsider = await account('chat_outsider');
}, 120_000);

afterAll(async () => {
  server?.closeAllConnections?.();
  server?.close();
  await disconnectMongo();
  await mongo?.stop();
  await rm(mediaRoot, { recursive: true, force: true });
});

describe('public groups', () => {
  test('anyone signed in can find, join and talk', async () => {
    expect((await api('GET', '/community/groups')).status).toBe(401);
    const g = await group(owner, { name: 'Public one (100%)', description: 'All about swords' });
    expect(g).toMatchObject({ role: 'OWNER', memberCount: 1, visibility: 'PUBLIC', sendPolicy: 'ALL' });
    await say(g, owner, 'welcome');

    const found = (await api('GET', `/community/discover?search=${encodeURIComponent('(100%')}`, undefined, mona)).body.items;
    expect(found.map((x: Json) => x.id)).toEqual([g.id]);
    expect(found[0].joined).toBe(false);
    expect(found[0].inviteCode).toBeUndefined();
    expect((await say(g, mona, 'not in yet')).status).toBe(404);

    const joined = await api('POST', `/community/groups/${g.id}/join`, undefined, mona);
    expect(joined.body.members.map((m: Json) => [m.username, m.role])).toEqual([['chat_owner', 'OWNER'], ['chat_mona', 'MEMBER']]);
    expect(JSON.stringify(joined.body)).not.toContain('@example.com');
    expect((await api('POST', `/community/groups/${g.id}/join`, undefined, mona)).body.memberCount).toBe(2);
    // The history of a public group is open to people who join.
    expect(await texts(g, mona)).toEqual(['welcome']);
    expect((await say(g, mona, 'hi')).status).toBe(201);
  });

  test('two people joining at the same moment are both counted', async () => {
    const g = await group(owner);
    await Promise.all([mona, sam, mona, sam].map((w) => api('POST', `/community/groups/${g.id}/join`, undefined, w)));
    expect((await api('GET', `/community/groups/${g.id}`, undefined, owner)).body.memberCount).toBe(3);
  });

  test('bad input is refused', async () => {
    const post = (b: object) => api('POST', '/community/groups', { name: 'Fine', emoji: '🔥', visibility: 'PUBLIC', ...b }, owner);
    expect((await post({ name: ' ' })).status).toBe(400);
    expect((await post({ emoji: '<b>' })).status).toBe(400);
    expect((await post({ visibility: 'SECRET' })).status).toBe(400);
    const g = await group(owner);
    expect((await say(g, owner, '   ')).status).toBe(400);
    expect((await say(g, owner, 'x'.repeat(4001))).status).toBe(400);
  });
});

describe('private groups', () => {
  test('nobody outside can see that it exists, or anything in it', async () => {
    const g = await group(owner, { name: 'Secret base', visibility: 'PRIVATE' });
    const img = (await api('POST', `/community/groups/${g.id}/images`, PNG, owner)).body.id;
    const m = (await say(g, owner, 'the plan', { imageId: img })).body;

    expect((await api('GET', '/community/discover?search=Secret', undefined, outsider)).body.items).toEqual([]);
    const tries: [string, string, unknown?][] = [
      ['GET', `/community/groups/${g.id}`],
      ['GET', `/community/groups/${g.id}/messages`],
      ['GET', `/community/groups/${g.id}/images/${img}`],
      ['GET', `/community/groups/${g.id}/removed`],
      ['POST', `/community/groups/${g.id}/join`],
      ['POST', `/community/groups/${g.id}/typing`],
      ['POST', `/community/groups/${g.id}/images`, PNG],
      ['POST', `/community/groups/${g.id}/invite/reset`],
      ['POST', `/community/groups/${g.id}/read`, { seq: 1 }],
      ['POST', `/community/groups/${g.id}/pin`, { messageId: m.id }],
      ['PATCH', `/community/groups/${g.id}`, { name: 'Mine now' }],
      ['DELETE', `/community/groups/${g.id}`],
      ['PATCH', `/community/messages/${m.id}`, { text: 'x' }],
      ['PUT', `/community/messages/${m.id}/reaction`, { emoji: '🔥' }],
      ['DELETE', `/community/messages/${m.id}`],
    ];
    for (const [method, url, body] of tries) expect([method, url, (await api(method, url, body, outsider)).status]).toEqual([method, url, 404]);
    // Chat pictures have no public address either.
    expect((await fetch(`${base}/api/v1/media/public/chat/${img}`)).status).toBe(404);
    expect((await fetch(`${base}/api/v1/media/public/shop/${img}`)).status).toBe(404);
    const ok = await fetch(`${base}/api/v1/community/groups/${g.id}/images/${img}`, { headers: { authorization: `Bearer ${owner.token}` } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toContain('private');
  });

  test('the invite link lets people in, from that moment on', async () => {
    const g = await group(owner, { name: 'Crew', visibility: 'PRIVATE' });
    const old = (await say(g, owner, 'before you came')).body;
    const preview = await api('GET', `/community/invites/${g.inviteCode}`, undefined, mona);
    expect(preview.body).toMatchObject({ name: 'Crew', memberCount: 1, joined: false });
    expect(JSON.stringify(preview.body)).not.toContain('before you came');
    expect((await inviteJoin(g, mona)).status).toBe(200);
    expect(await texts(g, mona)).toEqual([]);
    expect((await api('GET', `/community/groups/${g.id}/messages?search=before`, undefined, mona)).body.items).toEqual([]);
    expect((await api('PUT', `/community/messages/${old.id}/reaction`, { emoji: '🔥' }, mona)).status).toBe(404);
    expect((await say(g, mona, 'quoting', { replyTo: old.id })).status).toBe(404);
    await say(g, owner, 'hello mona');
    expect(await texts(g, mona)).toEqual(['hello mona']);
  });

  test('a new link stops the old one', async () => {
    const g = await group(owner, { visibility: 'PRIVATE' });
    await inviteJoin(g, mona);
    expect((await api('POST', `/community/groups/${g.id}/invite/reset`, undefined, mona)).body.error.details.reason).toBe('ADMINS_ONLY');
    const { inviteCode } = (await api('POST', `/community/groups/${g.id}/invite/reset`, undefined, owner)).body;
    expect((await inviteJoin(g, sam)).status).toBe(404);
    expect((await inviteJoin(g, sam, inviteCode)).status).toBe(200);
  });

  test('made public later: what was said in private stays private', async () => {
    const g = await group(owner, { visibility: 'PRIVATE' });
    await say(g, owner, 'private talk');
    await api('PATCH', `/community/groups/${g.id}`, { visibility: 'PUBLIC' }, owner);
    await say(g, owner, 'open talk');
    await api('POST', `/community/groups/${g.id}/join`, undefined, mona);
    expect(await texts(g, mona)).toEqual(['open talk']);
    expect(await texts(g, owner)).toEqual(['private talk', 'open talk']);
  });

  test('a pinned message or a quote does not show someone new what was said before they came', async () => {
    const g = await group(owner, { visibility: 'PRIVATE' });
    const secret = (await say(g, owner, 'old secret')).body;
    await api('POST', `/community/groups/${g.id}/pin`, { messageId: secret.id }, owner);
    const joined = await inviteJoin(g, mona);
    await say(g, owner, 'see above', { replyTo: secret.id });
    const list = await api('GET', `/community/groups/${g.id}/messages`, undefined, mona);
    expect(JSON.stringify(joined.body)).not.toContain('old secret');
    expect(JSON.stringify(list.body)).not.toContain('old secret');
  });
});

describe('messages', () => {
  test('reply, react, edit, delete, search and page back', async () => {
    const g = await group(owner);
    await api('POST', `/community/groups/${g.id}/join`, undefined, mona);
    const first = (await say(g, owner, 'Who is stronger?')).body;
    const reply = (await say(g, mona, 'Zoro (obviously)', { replyTo: first.id })).body;
    expect(reply.replyTo).toMatchObject({ id: first.id, text: 'Who is stronger?', sender: { username: 'chat_owner' } });

    await api('PUT', `/community/messages/${first.id}/reaction`, { emoji: '😂' }, mona);
    expect((await api('PUT', `/community/messages/${first.id}/reaction`, { emoji: '🔥' }, mona)).body.reactions).toEqual([{ userId: mona.id, emoji: '🔥' }]);
    expect((await api('PUT', `/community/messages/${first.id}/reaction`, { emoji: '$text' }, mona)).status).toBe(400);
    expect((await api('PUT', `/community/messages/${first.id}/reaction`, { emoji: null }, mona)).body.reactions).toEqual([]);

    expect((await api('PATCH', `/community/messages/${first.id}`, { text: 'mine' }, mona)).status).toBe(403);
    expect((await api('PATCH', `/community/messages/${first.id}`, { text: 'Who wins?' }, owner)).body).toMatchObject({ text: 'Who wins?', edited: true });
    await ChatMessage.collection.updateOne({ _id: reply.id as never }, { $set: { created_at: new Date(Date.now() - 16 * 60_000) } });
    expect((await api('PATCH', `/community/messages/${reply.id}`, { text: 'late' }, mona)).body.error.details.reason).toBe('TOO_LATE');

    expect((await api('GET', `/community/groups/${g.id}/messages?search=${encodeURIComponent('(OBV')}`, undefined, owner)).body.items.map((m: Json) => m.id)).toEqual([reply.id]);

    expect((await api('DELETE', `/community/messages/${first.id}`, undefined, mona)).status).toBe(403);
    expect((await api('DELETE', `/community/messages/${first.id}`, undefined, owner)).body).toMatchObject({ deleted: true, text: '' });
    expect((await api('DELETE', `/community/messages/${reply.id}`, undefined, owner)).status).toBe(200); // The group's admin.

    for (let i = 0; i < 5; i++) await say(g, owner, `line ${i}`);
    const last = (await api('GET', `/community/groups/${g.id}/messages?limit=2`, undefined, mona)).body;
    expect(last.items.map((m: Json) => m.text)).toEqual(['line 3', 'line 4']);
    expect(last.hasMore).toBe(true);
    expect((await api('GET', `/community/groups/${g.id}/messages?limit=2&before=${last.items[0].seq}`, undefined, mona)).body.items.map((m: Json) => m.text)).toEqual(['line 1', 'line 2']);
  });

  test('sent twice on a bad connection, stored once', async () => {
    const g = await group(owner);
    const sent = await Promise.all([1, 2, 3].map(() => say(g, owner, 'once', { clientId: 'same-client-id' })));
    expect(new Set(sent.map((s) => s.body.id)).size).toBe(1);
    expect(await texts(g, owner)).toEqual(['once']);
  });

  test('pictures: only real ones, only your own, and deleted with the message', async () => {
    const g = await group(owner);
    await api('POST', `/community/groups/${g.id}/join`, undefined, mona);
    expect((await api('POST', `/community/groups/${g.id}/images`, Buffer.from('<svg/>'), owner)).status).toBe(400);
    const img = (await api('POST', `/community/groups/${g.id}/images`, PNG, owner)).body.id;
    expect((await say(g, mona, '', { imageId: img })).status).toBe(400);
    const m = (await say(g, owner, '', { imageId: img })).body;
    const get = () => api('GET', `/community/groups/${g.id}/images/${img}`, undefined, mona).then((r) => r.status, () => 200);
    expect(await get()).toBe(200);
    await api('DELETE', `/community/messages/${m.id}`, undefined, owner);
    expect(await get()).toBe(404);
    expect(await MediaAsset.exists({ _id: img })).toBeNull();
  });

  test('pictures still work when the storage bucket refuses them or loses them', async () => {
    const files = new Map<string, Uint8Array>();
    let mode: 'refuse' | 'lose' | 'ok' = 'refuse';
    const bucket = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const key = new URL(req.url).pathname;
        if (req.method === 'PUT') {
          if (mode === 'refuse') return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
          files.set(key, new Uint8Array(await req.arrayBuffer()));
          return new Response('', { headers: { etag: '"x"' } });
        }
        if (req.method === 'DELETE') return files.delete(key), new Response(null, { status: 204 });
        const body = mode === 'ok' ? files.get(key) : undefined;
        return body ? new Response(body.slice(), { status: 206, headers: { 'content-range': `bytes 0-${body.length - 1}/${body.length}` } }) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      },
    });
    const before = { ...env.storage };
    Object.assign(env.storage, { bucket: 'b', region: 'us-east-1', endpoint: `http://127.0.0.1:${bucket.port}`, accessKeyId: 'k', secretAccessKey: 's' });
    setS3Client(null);
    const show = async (url: string) => {
      const r = await fetch(url);
      return [r.status, r.headers.get('content-type'), Buffer.from(await r.arrayBuffer()).equals(PNG)];
    };
    try {
      const g = await group(owner, { name: 'Pictures' });
      for (const m of ['refuse', 'lose', 'ok'] as const) {
        mode = m;
        const photoId = (await api('POST', '/community/photos', PNG, owner)).body.id;
        const changed = await api('PATCH', `/community/groups/${g.id}`, { photoId }, owner);
        expect(changed.status).toBe(200);
        expect(await show(changed.body.photo)).toEqual([200, 'image/png', true]);
        expect(await ImageBlob.countDocuments()).toBe(m === 'ok' ? 0 : 1); // The one before is gone.
      }
      expect(files.size).toBe(2); // 'lose' kept a copy nobody uses, 'ok' the real one.
      const photo = (await api('GET', `/community/groups/${g.id}`, undefined, owner)).body.photo;
      mode = 'lose';
      expect((await fetch(photo)).status).toBe(503); // It exists: "try again", not "gone".
    } finally {
      Object.assign(env.storage, before);
      setS3Client(null);
      void bucket.stop(true);
    }
  });

  test('unread counts and read receipts', async () => {
    const g = await group(owner, { name: 'Unread' });
    await api('POST', `/community/groups/${g.id}/join`, undefined, mona);
    await say(g, owner, 'one');
    const two = (await say(g, owner, 'two')).body;
    const mine = async (w: Who) => (await api('GET', '/community/groups', undefined, w)).body.items.find((x: Json) => x.id === g.id);
    expect(await mine(mona)).toMatchObject({ unread: 2, lastMessage: { text: 'two' } });
    expect((await mine(owner)).unread).toBe(0);
    await api('POST', `/community/groups/${g.id}/read`, { seq: two.seq + 999 }, mona);
    expect((await mine(mona)).unread).toBe(0);
    const members = (await api('GET', `/community/groups/${g.id}`, undefined, owner)).body.members;
    expect(members.find((m: Json) => m.id === mona.id).lastReadSeq).toBe(two.seq);
  });
});

describe('running a group', () => {
  test('admins only, announcements, roles and pins', async () => {
    const g = await group(owner);
    for (const w of [mona, sam]) await api('POST', `/community/groups/${g.id}/join`, undefined, w);
    expect((await api('PATCH', `/community/groups/${g.id}`, { name: 'Mine' }, mona)).status).toBe(403);
    await api('PATCH', `/community/groups/${g.id}`, { sendPolicy: 'ADMINS' }, owner);
    expect((await say(g, mona, 'hello?')).body.error.details.reason).toBe('ADMINS_ONLY');
    expect((await api('PUT', `/community/groups/${g.id}/members/${mona.id}`, { role: 'ADMIN' }, sam)).status).toBe(403);
    expect((await api('PUT', `/community/groups/${g.id}/members/${mona.id}`, { role: 'ADMIN' }, owner)).status).toBe(200);
    const m = (await say(g, mona, 'news')).body;
    expect((await api('POST', `/community/groups/${g.id}/pin`, { messageId: m.id }, mona)).status).toBe(200);
    expect((await api('GET', `/community/groups/${g.id}`, undefined, sam)).body.pinned.text).toBe('news');
    // An admin cannot take the group from its owner.
    expect((await api('DELETE', `/community/groups/${g.id}/members/${owner.id}`, undefined, mona)).status).toBe(403);
    expect((await api('PUT', `/community/groups/${g.id}/members/${mona.id}`, { role: 'OWNER' }, mona)).status).toBe(403);
    expect((await api('DELETE', `/community/groups/${g.id}`, undefined, mona)).status).toBe(403);
  });

  test('someone removed is out at once and stays out until allowed back', async () => {
    const g = await group(owner);
    await api('POST', `/community/groups/${g.id}/join`, undefined, mona);
    const page = await listen(mona);
    expect((await api('DELETE', `/community/groups/${g.id}/members/${mona.id}`, undefined, owner)).status).toBe(200);
    await page.wait((e) => e.type === 'removed' && e.groupId === g.id);
    const before = page.events.length;
    await say(g, owner, 'after');
    await new Promise((r) => setTimeout(r, 150));
    expect(page.events.length).toBe(before);
    page.close();
    expect((await say(g, mona, 'still here')).status).toBe(404);
    expect((await api('POST', `/community/groups/${g.id}/join`, undefined, mona)).body.error.details.reason).toBe('REMOVED_FROM_GROUP');
    expect((await inviteJoin(g, mona)).status).toBe(403);
    expect((await api('GET', `/community/groups/${g.id}/removed`, undefined, owner)).body.items.map((p: Json) => p.id)).toEqual([mona.id]);
    await api('DELETE', `/community/groups/${g.id}/removed/${mona.id}`, undefined, owner);
    expect((await inviteJoin(g, mona)).status).toBe(200);
  });

  test('when the owner leaves, an admin takes over; the last one out closes it', async () => {
    const g = await group(owner);
    for (const w of [mona, sam]) await api('POST', `/community/groups/${g.id}/join`, undefined, w);
    await api('PUT', `/community/groups/${g.id}/members/${sam.id}`, { role: 'ADMIN' }, owner);
    await api('POST', `/community/groups/${g.id}/leave`, undefined, owner);
    const left = (await api('GET', `/community/groups/${g.id}`, undefined, sam)).body;
    expect(left).toMatchObject({ role: 'OWNER', memberCount: 2 });
    for (const w of [mona, sam]) await api('POST', `/community/groups/${g.id}/leave`, undefined, w);
    expect(await ChatGroup.exists({ _id: g.id })).toBeNull();
    expect(await ChatMessage.countDocuments({ group_id: g.id })).toBe(0);
  });
});

describe('live updates', () => {
  test('members hear about messages at once; others hear nothing', async () => {
    expect((await fetch(`${base}/api/v1/community/events`)).status).toBe(401);
    const g = await group(owner, { visibility: 'PRIVATE' });
    await inviteJoin(g, mona);
    const [hers, his] = await Promise.all([listen(mona), listen(outsider)]);
    const m = (await say(g, owner, 'live!')).body;
    expect((await hers.wait((e) => e.type === 'message' && e.message.id === m.id)).message.text).toBe('live!');
    await api('POST', `/community/groups/${g.id}/typing`, undefined, owner);
    expect((await hers.wait((e) => e.type === 'typing')).user.username).toBe('chat_owner');
    await api('DELETE', `/community/messages/${m.id}`, undefined, owner);
    await hers.wait((e) => e.type === 'message-changed' && e.message.deleted);
    expect((await api('GET', `/community/groups/${g.id}`, undefined, owner)).body.members.find((x: Json) => x.id === mona.id).online).toBe(true);
    expect(his.events.filter((e) => e.type !== 'ready')).toEqual([]);
    hers.close();
    his.close();
    for (let i = 0; i < 100; i++) {
      if (!(await api('GET', `/community/groups/${g.id}`, undefined, owner)).body.members.find((x: Json) => x.id === mona.id).online) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((await api('GET', `/community/groups/${g.id}`, undefined, owner)).body.members.find((x: Json) => x.id === mona.id).online).toBe(false);
  });
});

describe('deleted accounts', () => {
  test('deleted for good by an admin: out of every group, and what they wrote is gone', async () => {
    const boss = await account('chat_boss');
    await initIdentity({ bootstrapAdminEmail: 'chat_boss@example.com' });
    const step = await api('POST', '/admin/auth/login', { email: 'chat_boss@example.com', password: PASSWORD });
    const admin = (await api('POST', '/admin/auth/verify-code', { challengeToken: step.body.challengeToken, code: mailer.last('ADMIN_LOGIN')!.code! })).body.accessToken as string;
    void boss;
    const gone = await account('chat_gone');
    const g = await group(gone);
    await api('POST', `/community/groups/${g.id}/join`, undefined, mona);
    const img = (await api('POST', `/community/groups/${g.id}/images`, PNG, gone)).body.id;
    await say(g, gone, 'my words', { imageId: img });
    const hers = (await say(g, mona, 'her words')).body;
    await api('PUT', `/community/messages/${hers.id}/reaction`, { emoji: '🔥' }, gone);

    const r = await api('POST', `/admin/users/${gone.id}/delete`, { username: 'chat_gone' }, admin);
    const del = r.status === 404 ? await api('DELETE', `/admin/users/${gone.id}`, { username: 'chat_gone', confirm: 'chat_gone' }, admin) : r;
    expect(del.status).toBe(200);
    expect(await texts(g, mona)).toEqual(['', 'her words']);
    expect(await ChatMessage.countDocuments({ group_id: g.id, $or: [{ sender_id: gone.id }, { 'reactions.user_id': gone.id }] })).toBe(0);
    expect(await MediaAsset.exists({ _id: img })).toBeNull();
    expect(await ChatMember.countDocuments({ user_id: gone.id })).toBe(0);
    expect((await api('GET', `/community/groups/${g.id}`, undefined, mona)).body).toMatchObject({ role: 'OWNER', memberCount: 1 });
  });

  test('closed by the person: they leave their groups', async () => {
    const leaver = await account('chat_leaver');
    const g = await group(owner);
    await api('POST', `/community/groups/${g.id}/join`, undefined, leaver);
    const r = await api('DELETE', '/me', { password: PASSWORD }, leaver);
    expect(r.status).toBeLessThan(300);
    expect((await api('GET', `/community/groups/${g.id}`, undefined, owner)).body.memberCount).toBe(1);
  });
});
