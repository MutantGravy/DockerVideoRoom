// Gets and renews the room's certificate from Let's Encrypt.
//
// Let's Encrypt checks that the domain leads here by connecting to port 443
// with a special protocol name (TLS-ALPN-01). The room's own port answers that
// check, so no other port has to be opened.
import dns from 'node:dns/promises';
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import acme from 'acme-client';
import { config } from './config.js';
import { HttpError } from './http.js';
import { db, save } from './store.js';
import { installCertificate, tlsInfo } from './tls.js';

const LIVE = process.env.ACME_LIVE || acme.directory.letsencrypt.production;
const TRIAL = process.env.ACME_TRIAL || acme.directory.letsencrypt.staging;
const HOUR = 60 * 60 * 1000;
const PROTOCOL = 'acme-tls/1';

// The library would otherwise sleep for as long as a rate limit lasts.
acme.axios.defaults.acmeSettings.retryMaxAttempts = 0;
acme.axios.defaults.timeout = 30_000;

let job = null; // what is happening now, in words
let lastError = '';

export const letsEncryptStatus = () => ({
  domain: db.letsencrypt.domain,
  auto: db.letsencrypt.auto,
  working: job,
  error: lastError,
});

// ---------- answering the check ----------

let answer = null; // a TLS server holding the proof, while a check is expected

// Sends connections from Let's Encrypt to `answer` and all others to the room.
export const interceptChecks = (toRoom) => (socket) => {
  if (!answer) return toRoom(socket);
  let seen = Buffer.alloc(0);
  const stop = () => {
    clearTimeout(timer);
    socket.off('data', read);
    socket.off('error', stop);
    socket.off('close', stop);
  };
  const read = (data) => {
    seen = Buffer.concat([seen, data]);
    // Wait for the whole first message: it can arrive in several packets.
    const isTls = seen[0] === 0x16;
    if (isTls && (seen.length < 5 || seen.length < 5 + seen.readUInt16BE(3))) return;
    stop();
    socket.pause();
    socket.unshift(seen);
    if (answer && seen.includes(PROTOCOL)) answer.emit('connection', socket);
    else toRoom(socket);
  };
  const timer = setTimeout(() => socket.destroy(), 15_000);
  socket.on('data', read);
  socket.on('error', stop);
  socket.on('close', stop);
};

async function withAnswer({ key, cert }, action) {
  const server = tls.createServer({ key, cert, ALPNProtocols: [PROTOCOL] }, (socket) => {
    socket.on('error', () => {});
    socket.end();
  });
  server.on('tlsClientError', () => {});
  answer = server;
  try {
    return await action();
  } finally {
    if (answer === server) answer = null;
  }
}

// ---------- asking for a certificate ----------

function accountKey() {
  const file = path.join(config.tlsDir, 'letsencrypt-account.pem');
  if (fs.existsSync(file)) return fs.promises.readFile(file);
  return acme.crypto.createPrivateEcdsaKey().then((key) => {
    fs.writeFileSync(file, key, { mode: 0o600 });
    return key;
  });
}

const HELP = {
  dns: (d) => `Let’s Encrypt couldn’t look up ${d}. Check that its DNS record points to your home’s public IP address. New records can take a while to spread.`,
  connection: (d) => `Let’s Encrypt couldn’t reach this server through ${d}. Check that the domain points to your home’s public IP address and that your router forwards TCP port 443 to this server.`,
  unauthorized: (d) => `Something other than this room answered at ${d} on port 443. Check where the domain and your router’s port 443 lead. If the domain uses Cloudflare’s proxy (the orange cloud), switch it to “DNS only”.`,
  caa: (d) => `The DNS settings of ${d} don’t allow Let’s Encrypt. Change or remove its CAA record.`,
};
HELP.tls = HELP.unauthorized;

async function request(directoryUrl, domain) {
  const client = new acme.Client({
    directoryUrl, accountKey: await accountKey(), backoffAttempts: 20, backoffMin: 2000, backoffMax: 8000,
  });
  try {
    await client.createAccount({ termsOfServiceAgreed: true });
  } catch (err) {
    // For an account that already exists, the library also sends an update that
    // some servers refuse. The account itself is fine once its address is known.
    try {
      client.getAccountUrl();
    } catch {
      throw err;
    }
  }
  const order = await client.createOrder({ identifiers: [{ type: 'dns', value: domain }] });
  const [authz] = await client.getAuthorizations(order);
  if (authz.status !== 'valid') {
    const challenge = authz.challenges.find((c) => c.type === 'tls-alpn-01');
    if (!challenge) throw new Error('Let’s Encrypt did not offer a check over port 443.');
    const proof = await client.getChallengeKeyAuthorization(challenge);
    const [key, cert] = await acme.crypto.createAlpnCertificate(authz, proof, await acme.crypto.createPrivateEcdsaKey());
    await withAnswer({ key, cert }, async () => {
      await client.completeChallenge(challenge);
      try {
        await client.waitForValidStatus(challenge);
      } catch (err) {
        const [after] = await client.getAuthorizations(order).catch(() => []);
        const problem = after?.challenges.find((c) => c.error)?.error;
        const unreachable = /timeout|timed out|refused|failed to connect|unreachable/i.test(problem?.detail);
        const help = HELP[unreachable ? 'connection' : problem?.type?.split(':').pop()];
        if (problem) console.error('Let’s Encrypt check failed:', problem.type, problem.detail);
        throw new Error(help ? help(domain) : problem?.detail || err.message);
      }
    });
  }
  const [key, csr] = await acme.crypto.createCsr({ altNames: [domain] }, await acme.crypto.createPrivateEcdsaKey());
  const finished = await client.finalizeOrder(order, csr);
  const cert = await client.getCertificate(finished);
  return [Buffer.from(key), Buffer.from(cert)];
}

function explain(err) {
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'ENETUNREACH'].includes(err.code)) {
    return 'This server can’t reach Let’s Encrypt. Check its internet connection and try again.';
  }
  return err.message;
}

async function run(domain, rehearse) {
  db.letsencrypt.lastTry = Date.now();
  save();
  lastError = '';
  try {
    if (rehearse) {
      // Failed checks are strictly limited on the real service, so mistakes in
      // the DNS or router settings are found on its test service first.
      job = `Checking that ${domain} leads to this room…`;
      await request(TRIAL, domain);
    }
    job = `Getting the certificate for ${domain}…`;
    installCertificate(await request(LIVE, domain));
    Object.assign(db.letsencrypt, { domain, auto: true });
    save();
    console.log(`Installed a Let’s Encrypt certificate for ${domain}`);
  } catch (err) {
    lastError = explain(err);
    console.error(`No Let’s Encrypt certificate for ${domain}:`, lastError);
  } finally {
    job = null;
  }
}

// Checks what was typed, then works in the background.
export async function requestCertificate(typed) {
  if (job) throw new HttpError(409, 'A certificate is already being requested.');
  let domain = '';
  try {
    domain = new URL(/^https?:\/\//i.test(typed) ? typed : `https://${typed}`).hostname;
  } catch {}
  if (domain.includes('*')) throw new HttpError(400, 'Enter one full name, like watch.example.com, without a *.');
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(domain) || isIP(domain)) {
    throw new HttpError(400, 'Enter a domain name like watch.example.com.');
  }
  job = `Looking up ${domain}…`;
  try {
    await dns.lookup(domain);
  } catch (err) {
    job = null;
    if (err.code === 'ENOTFOUND') {
      throw new HttpError(400, `${domain} doesn’t exist in DNS yet. Add a record that points it to your home’s public IP address, then try again.`);
    }
    throw new HttpError(400, 'This server can’t look up domain names. Check its internet connection.');
  }
  run(domain, true);
}

export function stopRenewing() {
  db.letsencrypt.auto = false;
  lastError = '';
  save();
}

function renewIfDue() {
  const { auto, domain, lastTry } = db.letsencrypt;
  if (!auto || job || Date.now() - lastTry < 12 * HOUR) return;
  // Renew when a third of the lifetime is left, however long that is.
  const { starts, expires } = tlsInfo();
  if (expires - Date.now() < (expires - starts) / 3) run(domain, false);
}

export function startRenewing() {
  setTimeout(renewIfDue, 20_000).unref();
  setInterval(renewIfDue, HOUR).unref();
}
