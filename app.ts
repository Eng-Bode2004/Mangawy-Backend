import { env } from './config/env';
import { connectMongo } from './infrastructure/database/mongo';
import { ConsoleMailer } from './infrastructure/email/mailer';
import { initIdentity, JwksOAuthVerifier } from './Modules/Identity_Services';
import { createApp } from './server';

await connectMongo(env.mongoUri);
await initIdentity({ bootstrapAdminEmail: process.env.BOOTSTRAP_ADMIN_EMAIL });

const app = createApp({ mailer: new ConsoleMailer(), oauth: new JwksOAuthVerifier() });
app.listen(env.port, () => console.info(`Mangawy API on http://localhost:${env.port}/api/v1`));
