/**
 * Lightweight Session Revocation Registry
 *
 * Stateless JWTs remain valid until their `exp` timestamp unless explicitly checked.
 * This service tracks:
 * 1. Per-account revocation timestamps (`portalType:userId` -> cutoffSec) whenever a user
 *    resets/changes their password or triggers a forced revoke-all-sessions.
 * 2. Per-session-family revocations (`sid` -> expiresAtSec) whenever a user logs out or
 *    refresh-token reuse is detected, so the active short-lived access JWT is rejected
 *    immediately without affecting the user's other logged-in devices.
 */

const revokedBeforeByUser = new Map();
// sid (UUID family_id) -> Unix epoch expiry timestamp in seconds (for auto-eviction)
const revokedSessionFamilies = new Map();

const DEFAULT_SESSION_TTL_SEC = 3600; // 1h upper bound for short-lived access tokens

const cleanupTimer = setInterval(() => {
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [sid, expSec] of revokedSessionFamilies.entries()) {
    if (expSec <= nowSec) {
      revokedSessionFamilies.delete(sid);
    }
  }
}, 5 * 60 * 1000);

if (typeof cleanupTimer.unref === 'function') {
  cleanupTimer.unref();
}

class SessionRevocationService {
  static _buildKey(portalType, userId) {
    const portal = String(portalType || 'AdminPortal').trim();
    const id = Number(userId);
    if (!portal || !id) return null;
    return `${portal}:${id}`;
  }

  /**
   * Immediately revoke all tokens issued BEFORE now for a given account.
   * Call after password reset or forced revoke-all-sessions.
   */
  static revokeUserSessions(portalType, userId) {
    const key = this._buildKey(portalType, userId);
    if (!key) return;
    const cutoffSec = Math.floor(Date.now() / 1000);
    revokedBeforeByUser.set(key, cutoffSec);
  }

  /**
   * Check whether a decoded JWT (with `iat` in Unix seconds) has been revoked
   * at the account level.
   */
  static isTokenRevoked(portalType, userId, tokenIssuedAtSec) {
    const key = this._buildKey(portalType, userId);
    if (!key) return false;
    const cutoffSec = revokedBeforeByUser.get(key);
    if (!cutoffSec) return false;
    const iat = Number(tokenIssuedAtSec || 0);
    return iat < cutoffSec;
  }

  /**
   * Immediately revoke a single login session family (`sid`) so its active short-lived
   * access JWT is rejected on the very next request (e.g. immediately after Logout or
   * refresh-token reuse detection).
   */
  static revokeSessionFamily(sid, expiresAtSec = null) {
    const cleanSid = String(sid || '').trim();
    if (!cleanSid) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const parsedExp = Number(expiresAtSec);
    const ttlUntil =
      Number.isFinite(parsedExp) && parsedExp > nowSec
        ? Math.min(parsedExp + 60, nowSec + 86400)
        : nowSec + DEFAULT_SESSION_TTL_SEC;
    revokedSessionFamilies.set(cleanSid, ttlUntil);
  }

  /**
   * Check whether a decoded JWT's `sid` (session family ID) has been explicitly revoked.
   */
  static isSessionFamilyRevoked(sid) {
    const cleanSid = String(sid || '').trim();
    if (!cleanSid) return false;
    const expSec = revokedSessionFamilies.get(cleanSid);
    if (!expSec) return false;
    const nowSec = Math.floor(Date.now() / 1000);
    if (expSec <= nowSec) {
      revokedSessionFamilies.delete(cleanSid);
      return false;
    }
    return true;
  }

  /**
   * Clear account revocation record (primarily for automated tests).
   */
  static clearForUser(portalType, userId) {
    const key = this._buildKey(portalType, userId);
    if (key) revokedBeforeByUser.delete(key);
  }

  /**
   * Clear session-family revocation record (primarily for automated tests).
   */
  static clearSessionFamily(sid) {
    const cleanSid = String(sid || '').trim();
    if (cleanSid) revokedSessionFamilies.delete(cleanSid);
  }
}

module.exports = SessionRevocationService;
