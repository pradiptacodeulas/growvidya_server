/**
 * Lightweight Session Revocation Registry
 *
 * Stateless JWTs remain valid until their `exp` timestamp unless explicitly checked.
 * This service records per-account revocation timestamps whenever a user resets/changes
 * their password or triggers a forced session invalidation, ensuring old JWTs are
 * rejected immediately on the very next request.
 *
 * Key format: `${portalType}:${userId}` -> Unix epoch timestamp in seconds.
 */

const revokedBeforeByUser = new Map();

class SessionRevocationService {
  static _buildKey(portalType, userId) {
    const portal = String(portalType || 'AdminPortal').trim();
    const id = Number(userId);
    if (!portal || !id) return null;
    return `${portal}:${id}`;
  }

  /**
   * Immediately revoke all tokens issued BEFORE now for a given account.
   * Call after password reset, password change, or explicit revoke-all-sessions.
   */
  static revokeUserSessions(portalType, userId) {
    const key = this._buildKey(portalType, userId);
    if (!key) return;
    // Subtract 1 second only if you want tokens minted in the same second to remain valid;
    // using Math.floor(Date.now() / 1000) revokes any token with iat < nowSec, and any
    // newly generated token after this call will have iat >= nowSec.
    const cutoffSec = Math.floor(Date.now() / 1000);
    revokedBeforeByUser.set(key, cutoffSec);
  }

  /**
   * Check whether a decoded JWT (with `iat` in Unix seconds) has been revoked.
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
   * Clear revocation record (primarily for automated tests).
   */
  static clearForUser(portalType, userId) {
    const key = this._buildKey(portalType, userId);
    if (key) revokedBeforeByUser.delete(key);
  }
}

module.exports = SessionRevocationService;
