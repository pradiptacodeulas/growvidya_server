const crypto = require('crypto');
const bcrypt = require('bcryptjs');

/**
 * Hash a plain-text password using bcrypt (cost factor 10).
 */
async function hashPassword(plainPassword) {
  if (plainPassword === null || plainPassword === undefined) return '';
  return await bcrypt.hash(String(plainPassword), 10);
}

/**
 * Detect whether a stored password hash is a legacy 32-character hex MD5 digest
 * so login controllers can transparently re-hash it to bcrypt upon next sign-in.
 */
function isLegacyMd5Hash(storedHash) {
  if (!storedHash) return false;
  return /^[a-f0-9]{32}$/i.test(String(storedHash).trim());
}

/**
 * Compare plain-text password against a stored hash.
 * Supports bcrypt (primary) and legacy MD5 (for seamless migration on login).
 */
async function comparePassword(plainPassword, storedHash) {
  if (!storedHash || !plainPassword) return false;

  const cleanPlain = String(plainPassword);
  const cleanStored = String(storedHash).trim();

  // 1. Primary check: bcrypt hash
  if (cleanStored.startsWith('$2a$') || cleanStored.startsWith('$2b$') || cleanStored.startsWith('$2y$')) {
    try {
      const isBcryptValid = await bcrypt.compare(cleanPlain, cleanStored);
      if (isBcryptValid) return true;
    } catch (_) {}
  }

  // 2. Legacy check: MD5 hash (auto-upgraded to bcrypt by login controllers on match)
  if (isLegacyMd5Hash(cleanStored)) {
    const md5Hash = crypto.createHash('md5').update(cleanPlain).digest('hex');
    if (md5Hash.toLowerCase() === cleanStored.toLowerCase()) {
      return true;
    }
  }

  return false;
}

module.exports = {
  hashPassword,
  comparePassword,
  isLegacyMd5Hash,
};

