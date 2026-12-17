import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { initIdentity } from '../Modules/Identity_Services';
import { AdminAuditLog, AuthIdentity, User, UserPreferences, UserProfile, UserSession } from '../Modules/Identity_Services/Models';
import '../Modules/Progress_Services/Models';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const mailer = new MemoryMailer();

type Json = Record<string, any>;
async function api(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

let adminToken = '';
let adminId = '';

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await connectMongo(mongo.getUri('mangawy_delete_test'));
  await initIdentity();
  const app = createApp({ mailer, oauth: { verify: async () => { throw new Error('not used'); } } });
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  const reg = await api('POST', '/auth/register', { username: 'del_boss', email: 'del_boss@example.com', password: 'correct-horse-1' });
  expect(reg.status).toBe(201);
  adminId = reg.body.me.user.id;
  await initIdentity({ bootstrapAdminEmail: 'del_boss@example.com' });
  const step1 = await api('POST', '/admin/auth/login', { email: 'del_boss@example.com', password: 'correct-horse-1' });
  const done = await api('POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code: mailer.last('ADMIN_LOGIN')!.code! });
  expect(done.body.step).toBe('DONE');
  adminToken = done.body.accessToken;
}, 120_000);

afterAll(async () => {
  server?.close();
  await disconnectMongo();
  await mongo?.stop();
});

describe('profile answers from sign-up', () => {
  test('country, favourite language, birth date and gender are saved', async () => {
    const reg = await api('POST', '/auth/register', { username: 'otaku_one', email: 'otaku1@example.com', password: 'correct-horse-1' });
    const r = await api('PATCH', '/me/profile', { countryCode: 'eg', favoriteLanguage: 'JA', dateOfBirth: '2004-05-06', gender: 'FEMALE' }, reg.body.accessToken);
    expect(r.status).toBe(200);
    const profile = r.body.profile ?? r.body;
    expect(profile).toMatchObject({ countryCode: 'EG', favoriteLanguage: 'ja', dateOfBirth: '2004-05-06', gender: 'FEMALE' });
    expect((await api('PATCH', '/me/profile', { gender: 'ROBOT' }, reg.body.accessToken)).status).toBe(400);
    expect((await api('PATCH', '/me/profile', { favoriteLanguage: 'japanese' }, reg.body.accessToken)).status).toBe(400);
  });
});

describe('admin deletes an account', () => {
  test('removes the user and everything tied to them; the email can sign up again', async () => {
    const reg = await api('POST', '/auth/register', { username: 'gone_soon', email: 'gone@example.com', password: 'correct-horse-1' });
    expect(reg.status).toBe(201);
    const id = reg.body.me.user.id as string;
    await mongoose.connection.collection('watching_progress').insertOne({ _id: 'p1' as any, user_id: id, anime_id: 'a1' });
    await mongoose.connection.collection('watching_history').insertOne({ _id: 'h1' as any, user_id: id, anime_id: 'a1', episode_id: 'e1' });
    await mongoose.connection.collection('watching_progress').insertOne({ _id: 'p2' as any, user_id: adminId, anime_id: 'a1' });

    const r = await api('DELETE', `/admin/users/${id}`, undefined, adminToken);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ deleted: true, username: 'gone_soon', email: 'gone@example.com' });

    expect(await User.exists({ _id: id })).toBeNull();
    for (const m of [AuthIdentity, UserProfile, UserSession, UserPreferences] as any[]) expect(await m.countDocuments({ user_id: id })).toBe(0);
    expect(await mongoose.connection.collection('watching_progress').countDocuments({ user_id: id })).toBe(0);
    expect(await mongoose.connection.collection('watching_history').countDocuments({ user_id: id })).toBe(0);
    // Other people's data stays.
    expect(await mongoose.connection.collection('watching_progress').countDocuments({ user_id: adminId })).toBe(1);
    // Their old token no longer works, the admin log keeps the record, the email is free again.
    expect((await api('GET', '/me', undefined, reg.body.accessToken)).status).toBe(401);
    expect(await AdminAuditLog.exists({ action: 'user.deleted', target_id: id })).not.toBeNull();
    expect((await api('GET', `/admin/users/${id}`, undefined, adminToken)).status).toBe(404);
    expect((await api('POST', '/auth/register', { username: 'gone_soon', email: 'gone@example.com', password: 'correct-horse-1' })).status).toBe(201);
  });

  test('an admin cannot delete their own account here, and users cannot delete others', async () => {
    expect((await api('DELETE', `/admin/users/${adminId}`, undefined, adminToken)).status).toBe(403);
    const other = await api('POST', '/auth/register', { username: 'plain_user', email: 'plain@example.com', password: 'correct-horse-1' });
    expect((await api('DELETE', `/admin/users/${adminId}`, undefined, other.body.accessToken)).status).toBeGreaterThanOrEqual(401);
    expect(await User.exists({ _id: adminId })).not.toBeNull();
  });
});
