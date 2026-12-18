const jwt = require('jsonwebtoken');
const config = require('../config/app.config');

/**
 * Parse a simple duration string (e.g. '15m', '1h', '1d', '900s', or numeric seconds)
 * into whole seconds. Falls back to fallbackSeconds when unparseable.
 */
function parseDurationToSeconds(rawDuration, fallbackSeconds = 900) {
  if (typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0) {
    return Math.floor(rawDuration);
  }
  const str = String(rawDuration || '').trim();
  if (!str) return fallbackSeconds;
  if (/^\d+$/.test(str)) {
    const val = parseInt(str, 10);
    return val > 0 ? val : fallbackSeconds;
  }
  const match = str.match(/^(\d+)\s*([smhd])$/i);
  if (!match) return fallbackSeconds;
  const amount = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  if (amount <= 0) return fallbackSeconds;
  const multipliers = { s: 1, m: 60, h: 3600, d: 86400 };
  return amount * (multipliers[unit] || 1);
}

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
 * Resolve short-lived web access token lifetime in seconds (default 15m, max 1h),
 * capped to the remaining refresh session window when provided so an access token
 * never outlives the underlying 1-day or 30-day session ceiling.
 */
function resolveAccessTokenSeconds(maxRemainingSeconds = null) {
  const configuredSec = parseDurationToSeconds(config.jwt?.accessExpiresIn || '15m', 900);
  const safeSec = Math.min(3600, Math.max(5, configuredSec));
  if (maxRemainingSeconds !== null && maxRemainingSeconds !== undefined) {
    const rem = Math.floor(Number(maxRemainingSeconds));
    if (Number.isFinite(rem) && rem > 0) {
      return Math.max(1, Math.min(safeSec, rem));
    }
  }
  return safeSec;
}

/**
 * Issue a standard user session JWT signed with the primary JWT secret.
 * Used by legacy mobile Bearer clients and general session helpers.
 */
function generateToken(payload, customOptions = {}) {
  const options = {
    expiresIn: resolveSafeSessionExpiry(config.jwt.expiresIn),
    ...customOptions,
  };
  return jwt.sign(payload, config.jwt.secret, options);
}

/**
 * Issue a short-lived web access JWT (default 15m), optionally capped by remaining
 * refresh session lifetime.
 */
function generateAccessToken(payload, { maxRemainingSeconds = null, customOptions = {} } = {}) {
  const expiresInSeconds = resolveAccessTokenSeconds(maxRemainingSeconds);
  const options = {
    expiresIn: expiresInSeconds,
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
 * Decode a JWT without verifying signature/expiry (e.g. reading `sid` / `exp` during logout).
 */
function decodeTokenUnsafe(token) {
  try {
    const decoded = jwt.decode(token);
    return decoded && typeof decoded === 'object' ? decoded : null;
  } catch {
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
  generateAccessToken,
  verifyToken,
  decodeTokenUnsafe,
  generateScopedToken,
  verifyScopedToken,
  resolveSafeSessionExpiry,
  resolveAccessTokenSeconds,
  parseDurationToSeconds,
};
