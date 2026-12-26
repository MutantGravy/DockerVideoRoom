// The room's HTTPS certificate: uploaded on the admin page, or a temporary
// self-made one until then.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { config } from './config.js';
import { HttpError } from './http.js';

const uploadedFile = path.join(config.tlsDir, 'certificate.pem');
const temporaryFile = path.join(config.tlsDir, 'temporary.pem');
const DAY = 24 * 60 * 60 * 1000;

let current; // { key, cert }
let temporary;
const listeners = [];
export const currentTls = () => current;
export const onTlsChange = (fn) => listeners.push(fn);

const BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]+?-----END \1-----/g;
const blocks = (text) => [...text.matchAll(BLOCK)].map((m) => ({ type: m[1], pem: `${m[0]}\n` }));

function load(file) {
  const found = blocks(fs.readFileSync(file, 'utf8'));
  return {
    key: found.filter((b) => b.type.endsWith('PRIVATE KEY')).map((b) => b.pem).join(''),
    cert: found.filter((b) => b.type === 'CERTIFICATE').map((b) => b.pem).join(''),
  };
}

// Key and certificate share one file, so they can never be out of step.
function store(file, { key, cert }) {
  fs.writeFileSync(`${file}.tmp`, key + cert, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

const namesOf = (x509) => (x509.subjectAltName || '')
  .split(', ').filter((n) => n.startsWith('DNS:') || n.startsWith('IP Address:')).map((n) => n.replace(/^[^:]+:/, ''));

export function tlsInfo() {
  const chain = blocks(current.cert).map((b) => new crypto.X509Certificate(b.pem));
  const [leaf] = chain;
  const last = chain.at(-1);
  return {
    temporary,
    names: namesOf(leaf),
    issuer: /(?:^|\n)O=(.+)/.exec(leaf.issuer)?.[1] ?? /(?:^|\n)CN=(.+)/.exec(leaf.issuer)?.[1] ?? '',
    starts: Date.parse(leaf.validFrom),
    expires: Date.parse(leaf.validTo),
    // Browsers often cope, but phones and other devices may refuse the link.
    chainMissing: !temporary && chain.length === 1 && !last.checkIssued(last),
  };
}

// `files` are the raw uploaded files, in any order: certificate, private key
// and, when the provider supplies them separately, the chain certificates.
export function installCertificate(files, passphrase) {
  const keys = [];
  const certs = [];
  for (const data of files) {
    const found = blocks(data.toString('latin1'));
    for (const { type, pem } of found) {
      if (type.endsWith('PRIVATE KEY')) {
        try {
          keys.push(crypto.createPrivateKey({ key: pem, passphrase: passphrase || undefined }));
        } catch (err) {
          const locked = type.startsWith('ENCRYPTED') || pem.includes('ENCRYPTED');
          throw new HttpError(400, locked
            ? 'The private key is locked. Enter its password, or check that the password is right.'
            : 'The private key could not be read.');
        }
      } else if (type.endsWith('CERTIFICATE')) {
        certs.push(readCertificate(pem));
      }
    }
    if (!found.length) certs.push(readCertificate(data));
  }
  if (!certs.length) throw new HttpError(400, 'There is no certificate in those files. Add the .crt or .pem file too.');
  if (!keys.length) throw new HttpError(400, 'There is no private key in those files. Add the .key file too.');

  let leaf;
  let key;
  for (const k of keys) {
    leaf = certs.find((c) => c.checkPrivateKey(k));
    if (leaf) {
      key = k;
      break;
    }
  }
  if (!leaf) throw new HttpError(400, 'The private key doesn’t belong to this certificate.');
  if (Date.parse(leaf.validTo) < Date.now()) throw new HttpError(400, 'This certificate has already expired.');
  if (Date.parse(leaf.validFrom) > Date.now() + DAY) throw new HttpError(400, 'This certificate isn’t valid yet.');

  // Servers must send the chain in order: own certificate first, then issuers.
  const chain = [leaf];
  for (let next; (next = certs.find((c) => !chain.includes(c) && chain.at(-1).checkIssued(c))); ) chain.push(next);

  const made = {
    key: key.export({ type: 'pkcs8', format: 'pem' }),
    cert: chain.map((c) => `${c.toString().trim()}\n`).join(''),
  };
  try {
    tls.createSecureContext(made);
  } catch (err) {
    throw new HttpError(400, `This certificate can’t be used: ${err.message}`);
  }
  store(uploadedFile, made);
  current = made;
  temporary = false;
  for (const fn of listeners) fn(current);
}

function readCertificate(data) {
  try {
    return new crypto.X509Certificate(data);
  } catch {
    throw new HttpError(400, 'One of the files is not a PEM or DER certificate or key. '
      + 'If you have a .pfx or .p12 file, export it as PEM first.');
  }
}

export function startTls() {
  if (fs.existsSync(uploadedFile)) {
    current = load(uploadedFile);
    temporary = false;
    try {
      tls.createSecureContext(current);
      return;
    } catch (err) {
      console.error('The saved certificate can’t be used, so a temporary one is in place:', err.message);
    }
  }
  temporary = true;
  if (fs.existsSync(temporaryFile)) {
    current = load(temporaryFile);
    if (Date.parse(new crypto.X509Certificate(current.cert).validTo) > Date.now() + 30 * DAY) return;
  }
  current = makeTemporary();
  store(temporaryFile, current);
}

// ---------- the temporary certificate ----------
// Node can't create certificates, so this writes the few fields by hand (DER).

const der = (tag, ...parts) => {
  const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
  const n = body.length;
  const size = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const SEQ = 0x30;
const hex = (s) => Buffer.from(s, 'hex');

function makeTemporary() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const ecdsaSha256 = der(SEQ, hex('06082a8648ce3d040302'));
  const name = der(SEQ, der(0x31, der(SEQ, hex('0603550403'), der(0x0c, 'Watch Room (temporary)'))));
  const time = (ms) => der(0x17, `${new Date(ms).toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`);
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const altNames = der(SEQ, der(0x82, 'localhost'), der(0x87, [127, 0, 0, 1]));
  const body = der(
    SEQ,
    hex('a003020102'), // version 3
    der(0x02, serial),
    ecdsaSha256,
    name,
    der(SEQ, time(Date.now() - DAY), time(Date.now() + 365 * DAY)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, der(SEQ, der(SEQ, hex('0603551d11'), der(0x04, altNames)))),
  );
  const signature = crypto.sign('sha256', body, privateKey);
  const cert = der(SEQ, body, ecdsaSha256, der(0x03, [0], signature));
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
  };
}
