// Live updates: each open page keeps one connection (server-sent events) and
// is told about messages in its groups as they happen. Kept in memory, like the
// rate limiter: right for one API server; several would need a shared bus.
import type { Response } from 'express';
import { USABLE_STATUSES, type AccountStatus } from '../../../common/constants';
import { User } from '../../Identity_Services/Models';
import { activeSession } from '../../Identity_Services/Services/sessions';
import { ChatMember } from '../Models';

const HEARTBEAT_MS = 20_000;
const MAX_CONNECTIONS = 8;
/** A page this far behind (bytes) is dropped; it reconnects and loads what it missed. */
const MAX_BACKLOG = 1024 * 1024;

interface Connection {
  res: Response;
  close: () => void;
}
const online = new Map<string, Set<Connection>>();

export const isOnline = (userId: string) => online.has(userId);

function write(c: Connection, data: unknown) {
  if (c.res.writableLength > MAX_BACKLOG) return c.close();
  c.res.write(`data: ${JSON.stringify(data)}\n\n`);
}

export function connect(res: Response, userId: string, sessionId: string) {
  res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();

  const mine = online.get(userId) ?? new Set<Connection>();
  online.set(userId, mine);
  // Signed out, banned or deleted meanwhile: the connection ends too.
  const beat = setInterval(async () => {
    try {
      const [session, user] = await Promise.all([activeSession(sessionId, userId), User.findById(userId, { account_status: 1 }).lean()]);
      if (!session || !user || !USABLE_STATUSES.includes(user.account_status as AccountStatus)) return c.close();
    } catch {
      /* the database is away for a moment */
    }
    if (open) res.write(': beat\n\n');
  }, HEARTBEAT_MS);
  let open = true;
  const c: Connection = {
    res,
    close: () => {
      if (!open) return;
      open = false;
      clearInterval(beat);
      mine.delete(c);
      if (!mine.size && online.get(userId) === mine) online.delete(userId);
      res.end();
    },
  };
  mine.add(c);
  if (mine.size > MAX_CONNECTIONS) [...mine][0]!.close();
  // Bun reports a page that went away on the request, Node on the response.
  res.on('close', c.close);
  res.req.on('close', c.close);
  write(c, { type: 'ready' });
}

export function tellUsers(userIds: Iterable<string>, event: unknown) {
  for (const id of userIds) for (const c of [...(online.get(id) ?? [])]) write(c, event);
}

/**
 * Tells the members who are online. With `seq`, only those allowed to see that message.
 * `event` may depend on where a member's view of the group starts.
 */
export async function tellGroup(groupId: string, event: object | ((fromSeq: number) => object), opts: { seq?: number; except?: string } = {}) {
  const ids = [...online.keys()].filter((id) => id !== opts.except);
  if (!ids.length) return;
  const members = await ChatMember.find(
    { group_id: groupId, state: 'ACTIVE', user_id: { $in: ids }, ...(opts.seq !== undefined && { from_seq: { $lt: opts.seq } }) },
    { user_id: 1, from_seq: 1 },
  ).lean();
  for (const m of members) tellUsers([m.user_id], typeof event === 'function' ? event(m.from_seq) : event);
}
