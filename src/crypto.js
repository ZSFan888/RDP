import { blake2b } from '@noble/hashes/blake2.js';
import nacl from 'tweetnacl';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64(bytes) {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
}

export function fromBase64(text) {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), character => character.charCodeAt(0));
}

export function randomToken() {
  return base64(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function digest(text) {
  return base64(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text))));
}

async function derivePassword(password, salt) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(JSON.stringify(password)), 'PBKDF2', false, ['deriveBits']);
  return base64(new Uint8Array(await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000
  }, key, 256)));
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `${base64(salt)}.${await derivePassword(password, salt)}`;
}

export async function verifyPassword(password, stored) {
  const [salt, expected] = stored.split('.');
  const actual = await derivePassword(password, fromBase64(salt));
  return nacl.verify(encoder.encode(expected), encoder.encode(actual));
}

async function dataKey(key, usage) {
  return crypto.subtle.importKey('raw', fromBase64(key), 'AES-GCM', false, [usage]);
}

export async function encrypt(key, value, context) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) },
    await dataKey(key, 'encrypt'), encoder.encode(value));
  return `${base64(iv)}.${base64(new Uint8Array(ciphertext))}`;
}

export async function decrypt(key, value, context) {
  const [iv, ciphertext] = value.split('.').map(fromBase64);
  return decoder.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) },
    await dataKey(key, 'decrypt'), ciphertext));
}

export function sealSecret(value, publicKey) {
  const recipient = fromBase64(publicKey);
  const ephemeral = nacl.box.keyPair();
  try {
    const keyPair = new Uint8Array(64);
    keyPair.set(ephemeral.publicKey);
    keyPair.set(recipient, 32);
    const nonce = blake2b(keyPair, { dkLen: 24 });
    const ciphertext = nacl.box(encoder.encode(value), nonce, recipient, ephemeral.secretKey);
    const combined = new Uint8Array(32 + ciphertext.length);
    combined.set(ephemeral.publicKey);
    combined.set(ciphertext, 32);
    return base64(combined);
  } finally {
    ephemeral.secretKey.fill(0);
  }
}
