// Runs the API on a throwaway in-memory MongoDB, for trying the dashboard
// or the apps locally. Emails (and their codes) are printed here, not sent.
//   bun run dev:memory
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../config/env';
import { connectMongo } from '../infrastructure/database/mongo';
import { ConsoleMailer } from '../infrastructure/email/mailer';
import { initIdentity, JwksOAuthVerifier } from '../Modules/Identity_Services';
import { createApp } from '../server';

const mongo = await MongoMemoryServer.create();
await connectMongo(mongo.getUri('mangawy_dev'));
await initIdentity();
const app = createApp({ mailer: new ConsoleMailer(), oauth: new JwksOAuthVerifier() });
app.listen(env.port, () => {
  console.info(`Mangawy API (in-memory database) on http://localhost:${env.port}/api/v1`);
  console.info(`Admin owner email(s): ${env.adminEmails.join(', ')}. Codes appear below as [mail] lines.`);
});
const stop = async () => {
  await mongo.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
