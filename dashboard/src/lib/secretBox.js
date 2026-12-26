// XOR + base64: hides keys from a casual look, not real encryption.
const SECRET_KEY = import.meta.env?.VITE_ENCRYPTION_KEY || "OpenShorts-Static-Salt-Change-Me";
const ENCRYPTION_PREFIX = "ENC:";

const mask = (i) => SECRET_KEY.charCodeAt(i % SECRET_KEY.length);

// btoa only takes characters up to U+00FF, so the text is turned into bytes first.
export const encrypt = (text) => {
  if (!text) return '';
  const xor = Array.from(new TextEncoder().encode(text), (byte, i) => String.fromCharCode(byte ^ mask(i))).join('');
  return ENCRYPTION_PREFIX + btoa(xor);
};

export const decrypt = (text) => {
  if (!text) return '';
  // No prefix: saved before encryption existed.
  if (!text.startsWith(ENCRYPTION_PREFIX)) return text;
  try {
    const bytes = Uint8Array.from(atob(text.slice(ENCRYPTION_PREFIX.length)), (c, i) => c.charCodeAt(0) ^ mask(i));
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      // Older values hold one byte per character instead of UTF-8.
      return Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
    }
  } catch {
    return '';
  }
};

export const readSecret = (name) => decrypt(localStorage.getItem(name));

export const saveSecret = (name, value) => (value
  ? localStorage.setItem(name, encrypt(value))
  : localStorage.removeItem(name));
