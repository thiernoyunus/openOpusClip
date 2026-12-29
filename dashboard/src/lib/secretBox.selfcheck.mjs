import assert from 'node:assert/strict';
import { decrypt, encrypt } from './secretBox.js';

// A provider name in any script must not leave the keys next to it readable.
const config = JSON.stringify({ 'custom:1': { name: 'مزود 🔥', key: 'sk-secret' } });
assert(!encrypt(config).includes('sk-secret'));
assert.equal(decrypt(encrypt(config)), config);

// Values saved by earlier versions still open: ASCII, accented letters, and
// text from before encryption existed.
assert.equal(decrypt('ENC:PBtIGjYbGw=='), 'sk-test');
assert.equal(decrypt('ENC:DBEDhw=='), 'Café');
assert.equal(decrypt('plain-old-key'), 'plain-old-key');
console.log('secretBox self-check passed');
