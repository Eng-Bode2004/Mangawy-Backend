import express, { Router, type Request } from 'express';
import { z } from 'zod';
import { AppError, notFound } from '../../../common/errors';
import { apiBaseOf } from '../../../common/http';
import { auth, authenticate } from '../../Identity_Services/Middleware/authenticate';
import { rateLimit } from '../../Identity_Services/Middleware/rateLimit';
import { validate } from '../../Identity_Services/Middleware/validate';
import { GROUP_VISIBILITIES, MEMBER_ROLES, SEND_POLICIES } from '../Models';
import * as groups from '../Services/groups';
import { connect } from '../Services/hub';
import { MAX_IMAGE_BYTES, readImage, uploadChatImage, uploadPhoto } from '../Services/images';
import * as messages from '../Services/messages';

const id = z.object({ id: z.uuid() });
const member = z.object({ id: z.uuid(), userId: z.uuid() });
const code = z.object({ code: z.string().regex(/^[\w-]{8,40}$/) });
const text = z.string().trim().max(4000);
const emoji = z.string().trim().min(1).max(16).regex(/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u, 'Pick an emoji.');
const groupFields = {
  name: z.string().trim().min(2, 'The name is too short.').max(60),
  description: z.string().trim().max(300),
  emoji,
  visibility: z.enum(GROUP_VISIBILITIES),
  photoId: z.uuid().nullable(),
};
const groupBody = z.object({ ...groupFields, description: groupFields.description.default(''), photoId: groupFields.photoId.optional() });
const groupPatch = z.object({ ...groupFields, sendPolicy: z.enum(SEND_POLICIES) }).partial();
const messageBody = z
  .object({ text: text.default(''), imageId: z.uuid().nullish(), replyTo: z.uuid().nullish(), clientId: z.string().min(8).max(64) })
  .refine((m) => m.text || m.imageId, { message: 'Write a message.', path: ['text'] });
const listQuery = z.object({ before: z.coerce.number().int().min(0).optional(), search: z.string().trim().max(80).optional(), limit: z.coerce.number().int().min(1).max(100).default(40) });

const MIN = 60_000;
const perUser = (name: string, max: number, windowMs = MIN) => rateLimit({ name: `chat-${name}`, max, windowMs, keyBy: (req) => req.auth?.userId ?? req.ip ?? '' });
const me = (req: Request) => auth(req).userId;
const param = (req: Request, name = 'id') => req.params[name] as string;
const picture = express.raw({ type: () => true, limit: MAX_IMAGE_BYTES });
const bytesOf = (req: Request) => {
  if (!Buffer.isBuffer(req.body)) throw new AppError('VALIDATION_FAILED', 'Send the picture file itself.', { field: 'image' });
  return req.body;
};

/** Community: public and private chat groups. Mounted under /api/v1. */
export function communityRouter() {
  const r = Router();
  // Group photos show in Discover and on invites.
  r.get('/media/public/chat/:id', validate({ params: id }), async (req, res) => {
    const img = await readImage(param(req), null);
    if (!img) throw notFound('Picture');
    res.set({ 'Content-Type': img.mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff' });
    res.end(img.bytes);
  });
  r.use('/community', chatRoutes());
  return r;
}

function chatRoutes() {
  const r = Router();
  r.use(authenticate);

  r.get('/events', perUser('events', 60), (req, res) => connect(res, me(req), auth(req).sessionId));

  // ── Groups ──
  r.get('/groups', async (req, res) => void res.json({ items: await groups.myGroups(me(req), apiBaseOf(req)) }));
  r.get('/discover', validate({ query: z.object({ search: z.string().trim().max(80).optional() }) }), async (req, res) => {
    res.json({ items: await groups.discover(me(req), res.locals.query.search, apiBaseOf(req)) });
  });
  r.post('/photos', perUser('photo', 30, 60 * MIN), picture, async (req, res) => {
    res.status(201).json({ id: await uploadPhoto(me(req), bytesOf(req)) });
  });
  r.post('/groups', perUser('create', 10, 60 * MIN), validate({ body: groupBody }), async (req, res) => {
    res.status(201).json(await groups.createGroup(me(req), req.body, apiBaseOf(req)));
  });
  r.get('/groups/:id', validate({ params: id }), async (req, res) => void res.json(await groups.detail(param(req), me(req), apiBaseOf(req))));
  r.patch('/groups/:id', perUser('update', 60, 60 * MIN), validate({ params: id, body: groupPatch }), async (req, res) => {
    res.json(await groups.updateGroup(param(req), me(req), req.body, apiBaseOf(req)));
  });
  r.delete('/groups/:id', validate({ params: id }), async (req, res) => {
    await groups.deleteOwnGroup(param(req), me(req));
    res.json({ deleted: true });
  });
  const join = perUser('join', 60, 60 * MIN);
  r.post('/groups/:id/join', join, validate({ params: id }), async (req, res) => void res.json(await groups.joinPublic(param(req), me(req), apiBaseOf(req))));
  r.post('/groups/:id/leave', validate({ params: id }), async (req, res) => {
    await groups.leaveGroup(param(req), me(req));
    res.json({ left: true });
  });
  r.post('/groups/:id/mute', validate({ params: id, body: z.object({ muted: z.boolean() }) }), async (req, res) => {
    await groups.setMuted(param(req), me(req), req.body.muted);
    res.json({ muted: req.body.muted });
  });
  r.post('/groups/:id/read', perUser('read', 240), validate({ params: id, body: z.object({ seq: z.number().int().min(0) }) }), async (req, res) => {
    await groups.markRead(param(req), me(req), req.body.seq);
    res.json({ ok: true });
  });
  r.post('/groups/:id/typing', perUser('typing', 60), validate({ params: id }), async (req, res) => {
    await groups.typing(param(req), me(req));
    res.json({ ok: true });
  });

  // ── Invite links ──
  r.get('/invites/:code', perUser('invite', 60), validate({ params: code }), async (req, res) => void res.json(await groups.invitePreview(param(req, 'code'), me(req), apiBaseOf(req))));
  r.post('/invites/:code/join', join, validate({ params: code }), async (req, res) => void res.json(await groups.joinByInvite(param(req, 'code'), me(req), apiBaseOf(req))));
  r.post('/groups/:id/invite/reset', perUser('reset', 30, 60 * MIN), validate({ params: id }), async (req, res) => void res.json(await groups.resetInvite(param(req), me(req))));

  // ── Members ──
  r.put('/groups/:id/members/:userId', validate({ params: member, body: z.object({ role: z.enum(MEMBER_ROLES) }) }), async (req, res) => {
    await groups.setRole(param(req), me(req), param(req, 'userId'), req.body.role);
    res.json({ role: req.body.role });
  });
  r.delete('/groups/:id/members/:userId', validate({ params: member }), async (req, res) => {
    await groups.removeMember(param(req), me(req), param(req, 'userId'));
    res.json({ removed: true });
  });
  r.get('/groups/:id/removed', validate({ params: id }), async (req, res) => void res.json({ items: await groups.removedPeople(param(req), me(req)) }));
  r.delete('/groups/:id/removed/:userId', validate({ params: member }), async (req, res) => {
    await groups.allowBack(param(req), me(req), param(req, 'userId'));
    res.json({ allowed: true });
  });

  // ── Messages ──
  r.get('/groups/:id/messages', validate({ params: id, query: listQuery }), async (req, res) => void res.json(await messages.list(param(req), me(req), res.locals.query)));
  r.post('/groups/:id/messages', perUser('send', 60), validate({ params: id, body: messageBody }), async (req, res) => {
    res.status(201).json(await messages.send(param(req), me(req), req.body));
  });
  r.patch('/messages/:id', perUser('edit', 60), validate({ params: id, body: z.object({ text: text.min(1, 'Write a message.') }) }), async (req, res) => {
    res.json(await messages.edit(param(req), me(req), req.body.text));
  });
  r.delete('/messages/:id', validate({ params: id }), async (req, res) => void res.json(await messages.remove(param(req), me(req))));
  r.put('/messages/:id/reaction', perUser('react', 120), validate({ params: id, body: z.object({ emoji: emoji.nullable() }) }), async (req, res) => {
    res.json(await messages.react(param(req), me(req), req.body.emoji));
  });
  r.post('/groups/:id/pin', perUser('pin', 60, 60 * MIN), validate({ params: id, body: z.object({ messageId: z.uuid().nullable() }) }), async (req, res) => {
    await messages.pin(param(req), me(req), req.body.messageId);
    res.json({ pinned: req.body.messageId });
  });

  // ── Pictures in a chat (members only) ──
  r.post('/groups/:id/images', perUser('image', 60, 60 * MIN), validate({ params: id }), picture, async (req, res) => {
    await groups.requireMember(param(req), me(req));
    res.status(201).json({ id: await uploadChatImage(me(req), param(req), bytesOf(req)) });
  });
  r.get('/groups/:id/images/:imageId', validate({ params: z.object({ id: z.uuid(), imageId: z.uuid() }) }), async (req, res) => {
    const img = (await messages.canSeeImage(param(req), me(req), param(req, 'imageId'))) ? await readImage(param(req, 'imageId'), param(req)) : null;
    if (!img) throw notFound('Picture');
    res.set({ 'Content-Type': img.mime, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
    res.end(img.bytes);
  });
  return r;
}
