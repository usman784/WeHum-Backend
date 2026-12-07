// Tests use a separate database + Redis DB index so they never touch dev data.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://wehum:wehum@localhost:5432/wehum_test';
process.env.REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15';
process.env.LOG_LEVEL = 'silent';
process.env.APPLE_BUNDLE_IDS = 'app.wehum.meditation';
process.env.GOOGLE_CLIENT_IDS = 'test-google-client';
process.env.TOTP_ENC_KEY_BASE64 = Buffer.alloc(32, 7).toString('base64');
process.env.ADMIN_APP_URL = 'http://localhost:5173';
process.env.S3_ENDPOINT = process.env.TEST_S3_ENDPOINT ?? 'http://localhost:9000';
process.env.S3_BUCKET = 'wehum-test';
process.env.S3_ACCESS_KEY = 'minio';
process.env.S3_SECRET_KEY = 'minio12345';
process.env.FFMPEG_PATH = process.env.FFMPEG_PATH ?? require('ffmpeg-static');
process.env.FFPROBE_PATH = process.env.FFPROBE_PATH ?? require('@ffprobe-installer/ffprobe').path;
// One signing key for every pod started in a test (in production the keys come from the environment, shared by all pods).
{
  const { createPrivateKey, createPublicKey } = require('node:crypto') as typeof import('node:crypto');
  const seed = Buffer.alloc(32, 42);
  const priv = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
  process.env.JWT_PRIVATE_KEY_B64 = Buffer.from(priv.export({ type: 'pkcs8', format: 'pem' }) as string).toString('base64');
  process.env.JWT_PUBLIC_KEYS_B64 = Buffer.from(JSON.stringify([{ kid: 'test', pem: createPublicKey(priv).export({ type: 'spki', format: 'pem' }) }])).toString('base64');
  process.env.JWT_KID = 'test';
}
process.env.REVENUECAT_WEBHOOK_SECRET = 'rc-test-secret';
process.env.REVENUECAT_API_KEY_V2 = 'rc-test-key';
process.env.REVENUECAT_PROJECT_ID = 'proj-test';
// Beta testers: generated logins are aliases on this reserved fixture domain (never a real inbox).
process.env.BETA_TEST_EMAIL_DOMAIN = 'testers.wehum.test';
// In-app feedback fix pipeline: a fake GitHub (test/p20) and the alert/operator lists.
process.env.GITHUB_TOKEN = 'gh-test-token';
process.env.GITHUB_OWNER = 'wehum-test';
process.env.GITHUB_API_URL = 'http://127.0.0.1:3997';
process.env.GITHUB_WEBHOOK_SECRET = 'gh-hook-secret';
process.env.BUGFIX_AGENT_TOKEN = 'agent-test-token';
process.env.BUG_ALERT_EMAILS = 'alerts@wehum.test';
process.env.BUGFIX_OPERATOR_EMAILS = 'operator@wehum.test';
