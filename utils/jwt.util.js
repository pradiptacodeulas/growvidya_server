const jwt = require('jsonwebtoken');
const config = require('../config/app.config');

/**
 * Cap session JWT TTL to a safe maximum (30 days) even if an environment file
 * accidentally sets an overly long expiry like 3650d.
 */
function resolveSafeSessionExpiry(rawExpiry) {
  const str = String(rawExpiry || '30d').trim();
  const dayMatch = str.match(/^(\d+)d$/i);
  if (dayMatch && Number(dayMatch[1]) > 30) {
    return '30d';
  }
  return str || '30d';
}

/**
 * Issue a standard user session JWT signed with the primary JWT secret.
 */
function generateToken(payload, customOptions = {}) {
  const options = {
    expiresIn: resolveSafeSessionExpiry(config.jwt.expiresIn),
    ...customOptions,
  };
  return jwt.sign(payload, config.jwt.secret, options);
}

/**
 * Verify a standard user session JWT.
 */
function verifyToken(token) {
  try {
    return jwt.verify(token, config.jwt.secret);
  } catch (error) {
    return null;
  }
}

/**
 * Issue a purpose-scoped short-lived JWT (e.g., 'password_reset') signed with a
 * scope-derived secret so it can NEVER be accepted by standard session middleware.
 */
function generateScopedToken(payload, scope, expiresIn = '10m') {
  const scopedSecret = `${config.jwt.secret}::${String(scope).trim()}`;
  return jwt.sign(
    {
      ...payload,
      purpose: String(scope).trim(),
    },
    scopedSecret,
    { expiresIn }
  );
}

/**
 * Verify a purpose-scoped JWT against its exact derived secret and purpose claim.
 */
function verifyScopedToken(token, expectedScope) {
  try {
    const scope = String(expectedScope).trim();
    const scopedSecret = `${config.jwt.secret}::${scope}`;
    const decoded = jwt.verify(token, scopedSecret);
    if (!decoded || decoded.purpose !== scope) return null;
    return decoded;
  } catch (error) {
    return null;
  }
}

module.exports = {
  generateToken,
  verifyToken,
  generateScopedToken,
  verifyScopedToken,
  resolveSafeSessionExpiry,
};
