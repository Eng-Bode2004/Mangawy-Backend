import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectMongo, disconnectMongo } from '../infrastructure/database/mongo';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { initIdentity } from '../Modules/Identity_Services';
import { forgetCachedRules, normaliseRule, ruleMatches } from '../Modules/Identity_Services/Services/adminIpAllowlist';
import { env } from '../config/env';
import { createApp } from '../server';

process.env.DISABLE_RATE_LIMIT = '1';

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const mailer = new MemoryMailer();

type Json = Record<string, any>;
/** Every request comes "from" an IP: the app trusts one proxy, so X-Forwarded-For sets it. */
async function api(ip: string, method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

async function adminLogin(ip: string, email: string, password: string) {
  const step1 = await api(ip, 'POST', '/admin/auth/login', { email, password });
  if (step1.status !== 200) return step1;
  const code = mailer.last('ADMIN_LOGIN')!.code!;
  return api(ip, 'POST', '/admin/auth/verify-code', { challengeToken: step1.body.challengeToken, code });
}

const OFFICE = '41.33.12.7';
const HOME = '197.45.1.20';
const STRANGER = '102.40.9.9';
let token = '';

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await connectMongo(mongo.getUri('mangawy_ip_test'));
  await initIdentity();
  const app = createApp({ mailer, oauth: { verify: async () => { throw new Error('not used'); } } });
  app.set('trust proxy', 1);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  const reg = await api(OFFICE, 'POST', '/auth/register', { username: 'ip_boss', email: 'ip_boss@example.com', password: 'correct-horse-1' });
  expect(reg.status).toBe(201);
  await initIdentity({ bootstrapAdminEmail: 'ip_boss@example.com' });
  const login = await adminLogin(OFFICE, 'ip_boss@example.com', 'correct-horse-1');
  expect(login.body.step).toBe('DONE');
  token = login.body.accessToken;
}, 120_000);

afterAll(async () => {
  server?.close();
  await disconnectMongo();
  await mongo?.stop();
});

describe('IP rules', () => {
  test('accepts addresses and IPv4 ranges, rejects anything else', () => {
    expect(normaliseRule(' 41.33.12.7 ')).toBe('41.33.12.7');
    expect(normaliseRule('41.33.12.0/24')).toBe('41.33.12.0/24');
    expect(normaliseRule('2001:DB8::1')).toBe('2001:db8::1');
    for (const bad of ['41.33.12', '300.1.1.1', '41.33.12.0/33', 'office', '2001:db8::/64', '1.2.3.4/8/2', '']) expect(normaliseRule(bad)).toBeNull();
  });

  test('matches exact addresses and ranges', () => {
    expect(ruleMatches('41.33.12.7', '41.33.12.7')).toBe(true);
    expect(ruleMatches('41.33.12.7', '::ffff:41.33.12.7')).toBe(true);
    expect(ruleMatches('41.33.12.7', '41.33.12.8')).toBe(false);
    expect(ruleMatches('41.33.12.0/24', '41.33.12.200')).toBe(true);
    expect(ruleMatches('41.33.12.0/24', '41.33.13.1')).toBe(false);
    expect(ruleMatches('0.0.0.0/0', '8.8.8.8')).toBe(true);
    expect(ruleMatches('2001:db8::1', '2001:db8::1')).toBe(true);
  });
});

describe('admin IP allow-list', () => {
  test('empty list: the dashboard works from any IP', async () => {
    const r = await api(STRANGER, 'GET', '/admin/security/ip-allowlist', undefined, token);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ items: [], yourIp: STRANGER, switchedOff: false });
    expect(r.body.network.headers['x-forwarded-for']).toBe(STRANGER);
    expect((await api(STRANGER, 'GET', '/admin/auth/access')).body).toEqual({ allowed: true, ip: STRANGER });
    expect(r.body.network.headers['x-real-ip']).toBeNull();
  });

  test('refuses a list that would lock out the admin saving it', async () => {
    const r = await api(OFFICE, 'PUT', '/admin/security/ip-allowlist', { ips: [{ value: HOME }] }, token);
    expect(r.status).toBe(400);
    expect(r.body.error.details.reason).toBe('WOULD_LOCK_OUT');
    expect((await api(OFFICE, 'PUT', '/admin/security/ip-allowlist', { ips: [{ value: 'not-an-ip' }] }, token)).status).toBe(400);
  });

  test('with entries, only those IPs can sign in or use the admin API', async () => {
    const saved = await api(OFFICE, 'PUT', '/admin/security/ip-allowlist', { ips: [{ value: OFFICE, label: 'Office' }, { value: '197.45.1.0/24', label: 'Home' }, { value: OFFICE }] }, token);
    expect(saved.status).toBe(200);
    expect(saved.body.items.map((i: Json) => i.value)).toEqual([OFFICE, '197.45.1.0/24']);
    expect(saved.body.items[0].label).toBe('Office');

    // Allowed: the office and anywhere in the home range.
    expect((await api(OFFICE, 'GET', '/admin/users', undefined, token)).status).toBe(200);
    expect((await api(HOME, 'GET', '/admin/stats/overview', undefined, token)).status).toBe(200);
    expect((await adminLogin(HOME, 'ip_boss@example.com', 'correct-horse-1')).body.step).toBe('DONE');

    // Blocked: an existing admin session from another IP, and sign-in from it.
    const blocked = await api(STRANGER, 'GET', '/admin/users', undefined, token);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.details).toMatchObject({ reason: 'ADMIN_IP_NOT_ALLOWED', ip: STRANGER });
    expect((await api(STRANGER, 'GET', '/admin/catalog/anime', undefined, token)).status).toBe(403);
    const access = await api(STRANGER, 'GET', '/admin/auth/access');
    expect(access.status).toBe(403);
    expect(access.body.error.details).toMatchObject({ reason: 'ADMIN_IP_NOT_ALLOWED', ip: STRANGER });
    expect((await api(HOME, 'GET', '/admin/auth/access')).body.allowed).toBe(true);
    const signIn = await api(STRANGER, 'POST', '/admin/auth/login', { email: 'ip_boss@example.com', password: 'correct-horse-1' });
    expect(signIn.status).toBe(403);
    expect(signIn.body.error.details.reason).toBe('ADMIN_IP_NOT_ALLOWED');

    // The website and app keep working from any IP.
    expect((await api(STRANGER, 'POST', '/auth/login', { email: 'ip_boss@example.com', password: 'correct-horse-1' })).status).toBe(200);
  });

  test('the recovery switch turns the list off', async () => {
    (env as { adminIpAllowlistOff: boolean }).adminIpAllowlistOff = true;
    try {
      const r = await api(STRANGER, 'GET', '/admin/security/ip-allowlist', undefined, token);
      expect(r.status).toBe(200);
      expect(r.body.switchedOff).toBe(true);
    } finally {
      (env as { adminIpAllowlistOff: boolean }).adminIpAllowlistOff = false;
    }
  });

  test('clearing the list allows any IP again', async () => {
    expect((await api(OFFICE, 'PUT', '/admin/security/ip-allowlist', { ips: [] }, token)).status).toBe(200);
    forgetCachedRules();
    expect((await api(STRANGER, 'GET', '/admin/users', undefined, token)).status).toBe(200);
  });
});
