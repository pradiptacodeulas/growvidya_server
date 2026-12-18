const crypto = require('crypto');
const { pool } = require('../config/db.config');
const config = require('../config/app.config');

const CONCURRENT_ROTATION_GRACE_SEC = 15;

let tableInitializedPromise = null;

function extractClientIp(req) {
  if (!req) return null;
  const forwarded = req.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim().slice(0, 64);
  }
  const raw = req.ip || req.socket?.remoteAddress || null;
  return raw ? String(raw).slice(0, 64) : null;
}

function extractUserAgent(req) {
  if (!req) return null;
  const ua = req.headers?.['user-agent'];
  return ua ? String(ua).slice(0, 255) : null;
}

class RefreshTokenModel {
  /**
   * Ensure `auth_refresh_tokens` table exists in MySQL.
   */
  static async initTable() {
    if (!tableInitializedPromise) {
      tableInitializedPromise = (async () => {
        await pool.query(`
          CREATE TABLE IF NOT EXISTS auth_refresh_tokens (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            token_hash CHAR(64) NOT NULL,
            family_id CHAR(36) NOT NULL,
            portal_type ENUM('AdminPortal', 'TeacherPortal', 'ParentPortal', 'StudentPortal') NOT NULL,
            user_id BIGINT UNSIGNED NOT NULL,
            school_id BIGINT UNSIGNED NULL,
            active_student_id BIGINT UNSIGNED NULL DEFAULT NULL,
            remember_me TINYINT(1) NOT NULL DEFAULT 0,
            expires_at DATETIME NOT NULL,
            revoked_at DATETIME NULL DEFAULT NULL,
            replaced_by_hash CHAR(64) NULL DEFAULT NULL,
            user_agent VARCHAR(255) NULL DEFAULT NULL,
            ip_address VARCHAR(64) NULL DEFAULT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            last_used_at DATETIME NULL DEFAULT NULL,
            PRIMARY KEY (id),
            UNIQUE KEY uq_refresh_token_hash (token_hash),
            KEY idx_refresh_family (family_id),
            KEY idx_refresh_user (portal_type, user_id, revoked_at),
            KEY idx_refresh_expires (expires_at)
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        `);

        // Idempotent schema upgrades for existing databases
        const [columns] = await pool.query('SHOW COLUMNS FROM auth_refresh_tokens');
        const portalCol = (columns || []).find((c) => c.Field === 'portal_type');
        const portalColType = String(portalCol?.Type || '');
        if (!portalColType.includes('ParentPortal') || !portalColType.includes('StudentPortal')) {
          await pool.query(`
            ALTER TABLE auth_refresh_tokens
            MODIFY COLUMN portal_type ENUM('AdminPortal', 'TeacherPortal', 'ParentPortal', 'StudentPortal') NOT NULL
          `);
        }

        const hasActiveStudentCol = (columns || []).some((c) => c.Field === 'active_student_id');
        if (!hasActiveStudentCol) {
          await pool.query(`
            ALTER TABLE auth_refresh_tokens
            ADD COLUMN active_student_id BIGINT UNSIGNED NULL DEFAULT NULL AFTER school_id
          `);
        }
      })().catch((err) => {
        tableInitializedPromise = null;
        throw err;
      });
    }
    return tableInitializedPromise;
  }

  /**
   * Compute SHA-256 hex digest of a raw refresh token.
   */
  static hashToken(rawToken) {
    return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
  }

  /**
   * Generate a cryptographically random opaque refresh token (base64url, 384 bits).
   */
  static generateRawToken() {
    return crypto.randomBytes(48).toString('base64url');
  }

  /**
   * Resolve session lifetime in seconds based on Remember Me flag:
   * - rememberMe = true  -> 30 days (default, configurable via REFRESH_TOKEN_REMEMBER_DAYS, max 30d)
   * - rememberMe = false -> 24 hours (1 day, configurable via REFRESH_TOKEN_SHORT_HOURS)
   */
  static getSessionLifetimeSeconds(rememberMe = false) {
    if (rememberMe) {
      const days = config.refreshToken?.rememberDays || 30;
      return days * 24 * 60 * 60;
    }
    const hours = config.refreshToken?.shortHours || 24;
    return hours * 60 * 60;
  }

  /**
   * Issue and persist a new refresh token family upon login.
   */
  static async createToken({
    portalType,
    userId,
    schoolId = null,
    activeStudentId = null,
    rememberMe = false,
    req = null,
    userAgent = null,
    ipAddress = null,
  }) {
    await RefreshTokenModel.initTable();

    const normalizedRemember = Boolean(rememberMe);
    const lifetimeSeconds = RefreshTokenModel.getSessionLifetimeSeconds(normalizedRemember);
    const rawToken = RefreshTokenModel.generateRawToken();
    const tokenHash = RefreshTokenModel.hashToken(rawToken);
    const familyId = crypto.randomUUID();
    const resolvedUa = userAgent || extractUserAgent(req);
    const resolvedIp = ipAddress || extractClientIp(req);
    const normalizedSchoolId = schoolId ? Number(schoolId) : null;
    const normalizedActiveStudentId = activeStudentId ? Number(activeStudentId) : null;

    await pool.query(
      `INSERT INTO auth_refresh_tokens
         (token_hash, family_id, portal_type, user_id, school_id, active_student_id, remember_me, expires_at, user_agent, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND), ?, ?)`,
      [
        tokenHash,
        familyId,
        portalType,
        Number(userId),
        normalizedSchoolId,
        normalizedActiveStudentId,
        normalizedRemember ? 1 : 0,
        lifetimeSeconds,
        resolvedUa,
        resolvedIp,
      ]
    );

    const maxAgeMs = lifetimeSeconds * 1000;
    const expiresAt = new Date(Date.now() + maxAgeMs);

    return {
      rawToken,
      tokenHash,
      familyId,
      portalType,
      userId: Number(userId),
      schoolId: normalizedSchoolId,
      activeStudentId: normalizedActiveStudentId,
      rememberMe: normalizedRemember,
      lifetimeSeconds,
      maxAgeMs,
      expiresAt,
    };
  }

  /**
   * Validate and atomically rotate a refresh token while preserving its original
   * `family_id`, `remember_me` flag, and absolute `expires_at` ceiling.
   *
   * Reuse detection:
   * - If a token was explicitly revoked (`replaced_by_hash IS NULL`), reject immediately.
   * - If a token was already rotated (`replaced_by_hash IS NOT NULL`):
   *   - Within CONCURRENT_ROTATION_GRACE_SEC (15s), reject as `concurrent_rotation`
   *     without revoking the family so sibling browser tabs do not lose their new session.
   *   - Beyond the grace window, treat as token theft/replay and revoke the entire family.
   */
  static async rotateToken(rawToken, expectedPortalType, { req = null, userAgent = null, ipAddress = null } = {}) {
    if (!rawToken || typeof rawToken !== 'string' || !rawToken.trim()) {
      return { valid: false, reason: 'missing' };
    }

    await RefreshTokenModel.initTable();

    const tokenHash = RefreshTokenModel.hashToken(rawToken.trim());
    const resolvedUa = userAgent || extractUserAgent(req);
    const resolvedIp = ipAddress || extractClientIp(req);

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      const [rows] = await connection.query(
        `SELECT id, token_hash, family_id, portal_type, user_id, school_id, active_student_id,
                remember_me, expires_at, revoked_at, replaced_by_hash,
                TIMESTAMPDIFF(SECOND, NOW(), expires_at) AS remaining_sec,
                CASE
                  WHEN revoked_at IS NULL THEN NULL
                  ELSE TIMESTAMPDIFF(SECOND, revoked_at, NOW())
                END AS revoked_age_sec
         FROM auth_refresh_tokens
         WHERE token_hash = ? AND portal_type = ?
         LIMIT 1
         FOR UPDATE`,
        [tokenHash, expectedPortalType]
      );

      if (!rows || rows.length === 0) {
        await connection.commit();
        return { valid: false, reason: 'not_found' };
      }

      const row = rows[0];

      // 1. Already revoked (logout, security revocation, or prior rotation)
      if (row.revoked_at !== null) {
        const wasRotated = Boolean(row.replaced_by_hash);
        const revokedAgeSec = Number(row.revoked_age_sec ?? 999999);

        if (wasRotated && revokedAgeSec >= 0 && revokedAgeSec <= CONCURRENT_ROTATION_GRACE_SEC) {
          await connection.commit();
          return {
            valid: false,
            reason: 'concurrent_rotation',
            familyId: row.family_id,
          };
        }

        // Definite replay of a rotated/revoked token -> revoke the entire session family
        await connection.query(
          `UPDATE auth_refresh_tokens
           SET revoked_at = COALESCE(revoked_at, NOW())
           WHERE family_id = ?`,
          [row.family_id]
        );
        await connection.commit();
        return {
          valid: false,
          reason: wasRotated ? 'reuse_detected' : 'revoked',
          familyId: row.family_id,
          userId: Number(row.user_id),
        };
      }

      // 2. Expired past absolute ceiling (1d or 30d)
      const remainingSec = Number(row.remaining_sec ?? 0);
      if (!Number.isFinite(remainingSec) || remainingSec <= 0) {
        await connection.query(
          `UPDATE auth_refresh_tokens
           SET revoked_at = NOW()
           WHERE id = ?`,
          [row.id]
        );
        await connection.commit();
        return {
          valid: false,
          reason: 'expired',
          familyId: row.family_id,
          userId: Number(row.user_id),
        };
      }

      // 3. Atomic rotation preserving original family_id, remember_me, and absolute expires_at
      const newRawToken = RefreshTokenModel.generateRawToken();
      const newTokenHash = RefreshTokenModel.hashToken(newRawToken);

      await connection.query(
        `UPDATE auth_refresh_tokens
         SET revoked_at = NOW(),
             replaced_by_hash = ?,
             last_used_at = NOW()
         WHERE id = ?`,
        [newTokenHash, row.id]
      );

      await connection.query(
        `INSERT INTO auth_refresh_tokens
           (token_hash, family_id, portal_type, user_id, school_id, active_student_id, remember_me, expires_at, user_agent, ip_address, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
        [
          newTokenHash,
          row.family_id,
          row.portal_type,
          Number(row.user_id),
          row.school_id ? Number(row.school_id) : null,
          row.active_student_id ? Number(row.active_student_id) : null,
          Number(row.remember_me) === 1 ? 1 : 0,
          row.expires_at,
          resolvedUa,
          resolvedIp,
        ]
      );

      await connection.commit();

      const remainingMs = remainingSec * 1000;
      const expiresAt = new Date(Date.now() + remainingMs);

      return {
        valid: true,
        rawToken: newRawToken,
        tokenHash: newTokenHash,
        familyId: row.family_id,
        portalType: row.portal_type,
        userId: Number(row.user_id),
        schoolId: row.school_id ? Number(row.school_id) : null,
        activeStudentId: row.active_student_id ? Number(row.active_student_id) : null,
        rememberMe: Number(row.remember_me) === 1,
        remainingSeconds: remainingSec,
        remainingMs,
        expiresAt,
      };
    } catch (error) {
      try {
        await connection.rollback();
      } catch (_) {}
      throw error;
    } finally {
      connection.release();
    }
  }

  /**
   * Revoke the entire session family associated with a raw refresh token (called on Logout).
   * Returns { revoked, familyId, userId } so callers can also immediately invalidate
   * the corresponding active access token `sid`.
   */
  static async revokeByRawToken(rawToken, expectedPortalType = null) {
    if (!rawToken || typeof rawToken !== 'string' || !rawToken.trim()) {
      return { revoked: false, familyId: null, userId: null };
    }

    await RefreshTokenModel.initTable();

    const tokenHash = RefreshTokenModel.hashToken(rawToken.trim());
    const params = [tokenHash];
    let sql = 'SELECT family_id, user_id, portal_type FROM auth_refresh_tokens WHERE token_hash = ?';
    if (expectedPortalType) {
      sql += ' AND portal_type = ?';
      params.push(expectedPortalType);
    }
    sql += ' LIMIT 1';

    const [rows] = await pool.query(sql, params);
    if (!rows || rows.length === 0) {
      return { revoked: false, familyId: null, userId: null };
    }

    const { family_id: familyId, user_id: userId } = rows[0];
    await pool.query(
      `UPDATE auth_refresh_tokens
       SET revoked_at = COALESCE(revoked_at, NOW())
       WHERE family_id = ?`,
      [familyId]
    );

    return { revoked: true, familyId, userId: Number(userId) };
  }

  /**
   * Update active school/student context on the live refresh token(s) of a session family.
   * Used when a Parent switches children (potentially across schools) so subsequent silent
   * refreshes preserve the chosen child & school context.
   */
  static async updateFamilyContext(familyId, { schoolId = undefined, activeStudentId = undefined } = {}) {
    const cleanFamilyId = String(familyId || '').trim();
    if (!cleanFamilyId) return { affectedRows: 0 };

    const sets = [];
    const params = [];
    if (schoolId !== undefined) {
      sets.push('school_id = ?');
      params.push(schoolId ? Number(schoolId) : null);
    }
    if (activeStudentId !== undefined) {
      sets.push('active_student_id = ?');
      params.push(activeStudentId ? Number(activeStudentId) : null);
    }
    if (sets.length === 0) return { affectedRows: 0 };

    await RefreshTokenModel.initTable();
    params.push(cleanFamilyId);
    const [result] = await pool.query(
      `UPDATE auth_refresh_tokens
       SET ${sets.join(', ')}
       WHERE family_id = ? AND revoked_at IS NULL`,
      params
    );
    return { affectedRows: result.affectedRows || 0 };
  }

  /**
   * Revoke all tokens belonging to a specific session family ID.
   */
  static async revokeFamily(familyId) {
    const cleanFamilyId = String(familyId || '').trim();
    if (!cleanFamilyId) return { affectedRows: 0 };

    await RefreshTokenModel.initTable();
    const [result] = await pool.query(
      `UPDATE auth_refresh_tokens
       SET revoked_at = COALESCE(revoked_at, NOW())
       WHERE family_id = ? AND revoked_at IS NULL`,
      [cleanFamilyId]
    );
    return { affectedRows: result.affectedRows || 0 };
  }

  /**
   * Revoke all active refresh tokens for a user (optionally keeping one active family).
   * Called on password reset, password change, or account deactivation.
   */
  static async revokeAllForUser(portalType, userId, { exceptFamilyId = null } = {}) {
    const cleanId = Number(userId);
    if (!portalType || !cleanId) return { affectedRows: 0 };

    await RefreshTokenModel.initTable();
    if (exceptFamilyId) {
      const [result] = await pool.query(
        `UPDATE auth_refresh_tokens
         SET revoked_at = NOW()
         WHERE portal_type = ? AND user_id = ? AND revoked_at IS NULL AND family_id != ?`,
        [portalType, cleanId, String(exceptFamilyId)]
      );
      return { affectedRows: result.affectedRows || 0 };
    }

    const [result] = await pool.query(
      `UPDATE auth_refresh_tokens
       SET revoked_at = NOW()
       WHERE portal_type = ? AND user_id = ? AND revoked_at IS NULL`,
      [portalType, cleanId]
    );
    return { affectedRows: result.affectedRows || 0 };
  }

  /**
   * Prune expired or long-revoked rows to keep the table compact.
   */
  static async pruneExpired(olderThanDays = 7) {
    const days = Math.max(1, Number(olderThanDays) || 7);
    await RefreshTokenModel.initTable();
    const [result] = await pool.query(
      `DELETE FROM auth_refresh_tokens
       WHERE expires_at < DATE_SUB(NOW(), INTERVAL ? DAY)
          OR (revoked_at IS NOT NULL AND revoked_at < DATE_SUB(NOW(), INTERVAL ? DAY))`,
      [days, days]
    );
    return { deletedRows: result.affectedRows || 0 };
  }
}

module.exports = RefreshTokenModel;
