import { expect, test } from 'bun:test';
import { corsOriginsOf } from '../config/env';
import { MemoryMailer } from '../infrastructure/email/mailer';
import { createApp } from '../server';

const SITE = 'https://mangawy.cloud.thalmet.com';
const ADMIN = 'https://mangawy-admin-mangawy.cloud.thalmet.com';

test('addresses are read however they were typed', () => {
  const both = ['https://a.example', 'http://b.example:5190', SITE, ADMIN];
  for (const raw of ['https://a.example,http://b.example:5190', '"https://a.example/, http://b.example:5190/"', 'https://A.example/login\nhttp://b.example:5190', "'https://a.example';http://b.example:5190"])
    expect(corsOriginsOf(raw)).toEqual(both);
  expect(corsOriginsOf('', 'https://old.example/')).toEqual(['https://old.example', SITE, ADMIN]);
  expect(corsOriginsOf(undefined)).toEqual([SITE, ADMIN]);
  expect(corsOriginsOf('mangawy, *')).toEqual([SITE, ADMIN]);
});

test('our own sites may call the API, other sites may not', async () => {
  const server = createApp({ mailer: new MemoryMailer(), oauth: {} as never }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/auth/login`;
  const allowed = async (origin: string) =>
    (await fetch(url, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } })).headers.get('access-control-allow-origin');
  try {
    expect(await allowed(SITE)).toBe(SITE);
    expect(await allowed(ADMIN)).toBe(ADMIN);
    for (const other of ['https://evil.example', `${SITE}.evil.example`, 'https://evil-mangawy.cloud.thalmet.com', 'null']) expect(await allowed(other)).toBeNull();
  } finally {
    server.close();
  }
});
