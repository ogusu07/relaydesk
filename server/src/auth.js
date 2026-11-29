import crypto from 'node:crypto';

const DEFAULT_USER_ID = 'user-owner';

export function getAppSecret() {
  const raw = process.env.APP_SECRET || 'relaydesk-dev-secret-32-bytes-key!!';
  return crypto.createHash('sha256').update(raw).digest();
}

export function encryptSecret(plaintext) {
  if (!plaintext) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getAppSecret(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;
}

export function decryptSecret(ciphertext) {
  if (!ciphertext) return null;
  const [ivB64, tagB64, dataB64] = ciphertext.split('.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', getAppSecret(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
}

export function authMiddleware(req, res, next) {
  const expected = process.env.DEMO_API_TOKEN || 'relaydesk-local-dev-token';
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : req.query.token;

  // 個人用ローカル開発・検証時はヘッダ未指定でも本人ユーザーとして動作可能（本番ではTOKEN必須化可）
  if (process.env.REQUIRE_AUTH === 'true' && token !== expected) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  req.userId = DEFAULT_USER_ID;
  next();
}

export function agentAuthMiddleware(req, res, next) {
  const expected = process.env.WINDOWS_AGENT_TOKEN || 'relaydesk-win-agent-token';
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (token && token !== expected) {
    return res.status(401).json({ error: 'invalid_agent_token' });
  }
  req.userId = DEFAULT_USER_ID;
  next();
}
