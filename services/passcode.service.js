const crypto = require('crypto');
const { pool } = require('../config/db.config');
const { generateScopedToken, verifyScopedToken } = require('../utils/jwt.util');
const EmailService = require('./email.service');

// Allowed tables that store OTP codes (prevents dynamic SQL injection if misused)
const ALLOWED_OTP_TABLES = new Set([
  'user_master',
  'teacher_master',
  'parent_master',
  'student_master',
]);

// Compact 1-character purpose prefixes so purpose-bound OTPs ("L:123456" = 8 chars)
// fit cleanly inside existing VARCHAR(10) otp columns without requiring schema ALTERs.
const PURPOSE_PREFIX_MAP = {
  login: 'L',
  forgot_password: 'R',
  change_password: 'C',
  change_email: 'E',
  branch_delete: 'D',
};

const MAX_OTP_ATTEMPTS = 5;

// In-memory failed OTP attempt tracker: `${tableName}:${recordId}` -> failed count
const otpAttemptMap = new Map();

// In-memory pending email change OTP store: `${tableName}:${recordId}` -> { newEmail, otpHash, expiresAt, attempts }
const pendingEmailChangeOtpMap = new Map();

// Consumed single-use password reset, initial password setup & email change token IDs (`jti` -> expiry ms)
const consumedResetTokens = new Map();
const consumedInitialPasswordTokens = new Map();
const consumedEmailChangeTokens = new Map();

function pruneConsumedInitialPasswordTokens() {
  const now = Date.now();
  for (const [jti, expMs] of consumedInitialPasswordTokens.entries()) {
    if (expMs <= now) consumedInitialPasswordTokens.delete(jti);
  }
}

function pruneConsumedEmailChangeTokens() {
  const now = Date.now();
  for (const [jti, expMs] of consumedEmailChangeTokens.entries()) {
    if (expMs <= now) consumedEmailChangeTokens.delete(jti);
  }
}

function hashOtpCode(otpCode) {
  return crypto.createHash('sha256').update(String(otpCode).trim()).digest('hex');
}

function pruneConsumedResetTokens() {
  const now = Date.now();
  for (const [jti, expMs] of consumedResetTokens.entries()) {
    if (expMs <= now) consumedResetTokens.delete(jti);
  }
}

function constantTimeEquals(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

class PasscodeService {
  /**
   * Generates a secure random 6-digit numeric OTP
   */
  static generatePasscode() {
    return String(crypto.randomInt(100000, 1000000));
  }

  /**
   * Mask an identifier for display
   */
  static maskIdentifier(identifier) {
    if (!identifier) return '';
    const clean = String(identifier).trim();
    if (clean.includes('@')) {
      const [user, domain] = clean.split('@');
      if (user.length <= 2) return `${user[0]}***@${domain}`;
      return `${user[0]}***${user[user.length - 1]}@${domain}`;
    }
    if (/^\d+$/.test(clean) && clean.length >= 10) {
      return `${clean.slice(0, 2)}******${clean.slice(-2)}`;
    }
    if (clean.length > 4) {
      return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
    }
    return clean;
  }

  /**
   * Mask an email address for display (alias for maskIdentifier)
   */
  static maskEmail(email) {
    return PasscodeService.maskIdentifier(email);
  }

  /**
   * Store the generated 6-digit OTP bound to a specific purpose (e.g. 'login', 'forgot_password',
   * 'change_password', 'branch_delete') and reset any prior failed-attempt counter.
   */
  static async storePasscode(tableName, recordId, otpCode, expiresInMinutes = 10, purpose = 'login') {
    if (!ALLOWED_OTP_TABLES.has(tableName)) {
      throw new Error(`Unsupported OTP table: ${tableName}`);
    }
    const prefix = PURPOSE_PREFIX_MAP[purpose] || 'L';
    const storedValue = `${prefix}:${String(otpCode).trim()}`;
    otpAttemptMap.delete(`${tableName}:${recordId}`);

    await pool.query(
      `UPDATE ${tableName}
       SET otp = ?, otp_expires_at = DATE_ADD(NOW(), INTERVAL ? MINUTE)
       WHERE id = ?`,
      [storedValue, expiresInMinutes, recordId]
    );
    return true;
  }

  /**
   * Clear stored OTP and expiry timestamp (e.g., if email dispatch fails or attempts exceeded)
   */
  static async clearPasscode(tableName, recordId) {
    if (!ALLOWED_OTP_TABLES.has(tableName)) {
      throw new Error(`Unsupported OTP table: ${tableName}`);
    }
    otpAttemptMap.delete(`${tableName}:${recordId}`);
    await pool.query(
      `UPDATE ${tableName}
       SET otp = NULL, otp_expires_at = NULL
       WHERE id = ?`,
      [recordId]
    );
    return true;
  }

  /**
   * Send the 6-digit Sign-In OTP email using the active Email Provider (Mailjet, Zoho Mail, or SMTP)
   */
  static async sendOtpEmail({ toEmail, toName, otpCode, portalName, expiresInMinutes = 10 }) {
    const cleanEmail = String(toEmail || '').trim();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      const err = new Error('No valid email address is registered for this account to receive the OTP.');
      err.statusCode = 400;
      throw err;
    }

    const subject = `${portalName ? `${portalName} — ` : ''}Your 6-Digit Sign-In OTP`;
    const text = `Hello ${toName || ''},\n\nYour 6-digit sign-in OTP is: ${otpCode}\n\nThis OTP is valid for ${expiresInMinutes} minutes. Do not share this code with anyone.\n\nDisclaimer: Please do not reply back to this mail.`;
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 540px; margin: 0 auto; padding: 28px; border: 1px solid #e5e7eb; border-radius: 12px;">
        <div style="text-align: center; margin-bottom: 22px;">
          <img
            src="https://growvidya.in/vidya_assets/images/logo.png"
            alt="Growvidya"
            width="180"
            style="max-width: 180px; width: 180px; height: auto; display: inline-block; border: 0; outline: none; text-decoration: none;"
          />
        </div>
        <h2 style="margin-top: 0; color: #111827; font-size: 24px;">Sign-In Verification Code</h2>
        <p style="color: #374151; font-size: 16px; line-height: 1.6;">
          Hello${toName ? ` <strong>${toName}</strong>` : ''}, use the following 6-digit OTP to complete your sign-in${portalName ? ` to <strong>${portalName}</strong>` : ''}:
        </p>
        <div style="background: #f3f4f6; padding: 18px; border-radius: 8px; text-align: center; margin: 22px 0;">
          <span style="font-size: 34px; font-weight: bold; letter-spacing: 6px; color: #111827; font-family: monospace;">${otpCode}</span>
        </div>
        <p style="color: #6b7280; font-size: 14px; line-height: 1.5; margin-bottom: 16px;">
          This code is valid for ${expiresInMinutes} minutes. If you did not request this code, you can safely ignore this email.
        </p>
        <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 16px 0;" />
        <p style="color: #6b7280; font-size: 13px; margin-bottom: 0;">
          <strong>Disclaimer:</strong> This is an automated email. Please do not reply back to this mail.
        </p>
      </div>
    `;

    return await EmailService.sendEmail({
      to: cleanEmail,
      toName: toName || cleanEmail,
      subject,
      text,
      html,
    });
  }

  /**
   * Send the 6-digit Forgot Password OTP email using the active Email Provider (Mailjet, Zoho Mail, or SMTP)
   */
  static async sendForgotPasswordOtpEmail({ toEmail, toName, otpCode, portalName, expiresInMinutes = 10 }) {
    const cleanEmail = String(toEmail || '').trim();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      const err = new Error('No valid email address is registered for this account to receive the password reset OTP.');
      err.statusCode = 400;
      throw err;
    }

    const subject = `${portalName ? `${portalName} — ` : ''}Your 6-Digit Password Reset OTP`;
    const text = `Hello ${toName || ''},\n\nWe received a request to reset your password${portalName ? ` for ${portalName}` : ''}.\n\nYour 6-digit password reset OTP is: ${otpCode}\n\nThis OTP is valid for ${expiresInMinutes} minutes. Do not share this code with anyone.\n\nIf you did not request a password reset, please ignore this email.\n\nDisclaimer: Please do not reply back to this mail.`;
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 540px; margin: 0 auto; padding: 28px; border: 1px solid #e5e7eb; border-radius: 12px;">
        <div style="text-align: center; margin-bottom: 22px;">
          <img
            src="https://growvidya.in/vidya_assets/images/logo.png"
            alt="Growvidya"
            width="180"
            style="max-width: 180px; width: 180px; height: auto; display: inline-block; border: 0; outline: none; text-decoration: none;"
          />
        </div>
        <h2 style="margin-top: 0; color: #111827; font-size: 24px;">Password Reset Verification Code</h2>
        <p style="color: #374151; font-size: 16px; line-height: 1.6;">
          Hello${toName ? ` <strong>${toName}</strong>` : ''}, use the following 6-digit OTP to verify your identity and reset your password${portalName ? ` for <strong>${portalName}</strong>` : ''}:
        </p>
        <div style="background: #eff6ff; border: 1px solid #bfdbfe; padding: 18px; border-radius: 8px; text-align: center; margin: 22px 0;">
          <span style="font-size: 34px; font-weight: bold; letter-spacing: 6px; color: #1e3a8a; font-family: monospace;">${otpCode}</span>
        </div>
        <p style="color: #6b7280; font-size: 14px; line-height: 1.5; margin-bottom: 16px;">
          This code is valid for ${expiresInMinutes} minutes. If you did not request a password reset, your account remains secure and you can safely ignore this email.
        </p>
        <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 16px 0;" />
        <p style="color: #6b7280; font-size: 13px; margin-bottom: 0;">
          <strong>Disclaimer:</strong> This is an automated email. Please do not reply back to this mail.
        </p>
      </div>
    `;

    return await EmailService.sendEmail({
      to: cleanEmail,
      toName: toName || cleanEmail,
      subject,
      text,
      html,
    });
  }

  /**
   * Send a 6-digit OTP email for sensitive administrative actions (e.g. Permanent Branch Deletion)
   */
  static async sendActionOtpEmail({ toEmail, toName, otpCode, actionTitle, actionWarning, expiresInMinutes = 10 }) {
    const cleanEmail = String(toEmail || '').trim();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      const err = new Error('No valid email address is registered for this account to receive the OTP.');
      err.statusCode = 400;
      throw err;
    }

    const title = actionTitle || 'Security Verification Code';
    const subject = `Growvidya — ${title} (6-Digit OTP)`;
    const text = `Hello ${toName || ''},\n\n${actionWarning || 'Please use the verification code below to confirm your action.'}\n\nYour 6-digit confirmation OTP is: ${otpCode}\n\nThis OTP is valid for ${expiresInMinutes} minutes. Do not share this code with anyone.`;
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 540px; margin: 0 auto; padding: 28px; border: 1px solid #fecaca; border-radius: 12px;">
        <div style="text-align: center; margin-bottom: 22px;">
          <img
            src="https://growvidya.in/vidya_assets/images/logo.png"
            alt="Growvidya"
            width="180"
            style="max-width: 180px; width: 180px; height: auto; display: inline-block; border: 0; outline: none; text-decoration: none;"
          />
        </div>
        <h2 style="margin-top: 0; color: #b91c1c; font-size: 22px;">${title}</h2>
        <p style="color: #374151; font-size: 15px; line-height: 1.6;">
          Hello${toName ? ` <strong>${toName}</strong>` : ''},<br/>
          ${actionWarning || 'Use the following 6-digit OTP to confirm your action:'}
        </p>
        <div style="background: #fef2f2; border: 1px solid #fecaca; padding: 18px; border-radius: 8px; text-align: center; margin: 22px 0;">
          <span style="font-size: 34px; font-weight: bold; letter-spacing: 6px; color: #991b1b; font-family: monospace;">${otpCode}</span>
        </div>
        <p style="color: #6b7280; font-size: 13px; line-height: 1.5; margin-bottom: 16px;">
          This code is valid for ${expiresInMinutes} minutes. If you did not initiate this request, please change your account password immediately.
        </p>
      </div>
    `;

    return await EmailService.sendEmail({
      to: cleanEmail,
      toName: toName || cleanEmail,
      subject,
      text,
      html,
    });
  }

  /**
   * Verify the 6-digit OTP against the otp column, validating:
   * 1. Expiry timestamp
   * 2. Matching purpose prefix (prevents cross-flow OTP reuse)
   * 3. Constant-time comparison + max 5 failed-attempt lockout
   */
  static async verifyPasscode(tableName, recordId, inputOtp, expectedPurpose = 'login') {
    if (!ALLOWED_OTP_TABLES.has(tableName)) {
      throw new Error(`Unsupported OTP table: ${tableName}`);
    }

    const [rows] = await pool.query(
      `SELECT id, otp, otp_expires_at,
              (otp_expires_at IS NOT NULL AND otp_expires_at >= NOW()) AS is_valid_time
       FROM ${tableName}
       WHERE id = ?`,
      [recordId]
    );

    const record = rows && rows.length > 0 ? rows[0] : null;
    if (!record) {
      const msg = 'Account not found or inactive.';
      return { valid: false, message: msg, reason: msg };
    }

    if (!record.otp) {
      const msg = 'No active OTP request found. Please request a new code.';
      return { valid: false, message: msg, reason: msg };
    }

    if (!record.is_valid_time) {
      await this.clearPasscode(tableName, recordId).catch(() => {});
      const msg = 'OTP has expired. Please request a new 6-digit code.';
      return { valid: false, message: msg, reason: msg };
    }

    const storedRaw = String(record.otp).trim();
    const expectedPrefix = PURPOSE_PREFIX_MAP[expectedPurpose] || 'L';
    const cleanInput = String(inputOtp || '').trim();

    let isMatch = false;
    if (storedRaw.includes(':')) {
      const [storedPrefix, storedCode] = storedRaw.split(':');
      isMatch = storedPrefix === expectedPrefix && constantTimeEquals(storedCode, cleanInput);
    } else {
      // Backward compatibility for any OTP issued right before deployment
      isMatch = constantTimeEquals(storedRaw, cleanInput);
    }

    const attemptKey = `${tableName}:${recordId}`;
    if (!isMatch) {
      const nextAttempts = (otpAttemptMap.get(attemptKey) || 0) + 1;
      if (nextAttempts >= MAX_OTP_ATTEMPTS) {
        await this.clearPasscode(tableName, recordId).catch(() => {});
        const msg = 'Too many invalid OTP attempts. This code has been invalidated — please request a new one.';
        return { valid: false, message: msg, reason: msg, locked: true };
      }
      otpAttemptMap.set(attemptKey, nextAttempts);
      const remaining = MAX_OTP_ATTEMPTS - nextAttempts;
      const msg = `Invalid 6-digit OTP. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`;
      return { valid: false, message: msg, reason: msg };
    }

    await this.clearPasscode(tableName, recordId);
    return { valid: true };
  }

  /**
   * Issue a single-use, short-lived (10-minute) scoped JWT after verifying a Forgot Password OTP.
   * Signed with a purpose-derived secret so it can NEVER be used on normal auth routes.
   */
  static issuePasswordResetToken({ userId, portalType, identifier }) {
    const jti = crypto.randomBytes(16).toString('hex');
    return generateScopedToken(
      {
        jti,
        userId: Number(userId),
        portalType,
        identifier: String(identifier || '').trim(),
      },
      'password_reset',
      '10m'
    );
  }

  /**
   * Verify a Forgot Password resetToken for a specific portalType and ensure it has not been consumed.
   */
  static verifyPasswordResetToken(resetToken, expectedPortalType) {
    if (!resetToken || typeof resetToken !== 'string') {
      return { valid: false, message: 'Password reset session token is missing. Please verify your OTP again.' };
    }
    pruneConsumedResetTokens();
    const decoded = verifyScopedToken(resetToken.trim(), 'password_reset');
    if (!decoded || decoded.portalType !== expectedPortalType || !decoded.userId) {
      return {
        valid: false,
        message: 'Your password reset session has expired or is invalid. Please request a new OTP.',
      };
    }
    if (decoded.jti && consumedResetTokens.has(decoded.jti)) {
      return {
        valid: false,
        message: 'This password reset link/token has already been used. Please request a new OTP.',
      };
    }
    return { valid: true, payload: decoded };
  }

  /**
   * Mark a verified password reset token as single-use consumed after updating the password.
   */
  static consumePasswordResetToken(decodedPayload) {
    if (decodedPayload?.jti) {
      const expMs = decodedPayload.exp ? Number(decodedPayload.exp) * 1000 : Date.now() + 10 * 60 * 1000;
      consumedResetTokens.set(decodedPayload.jti, expMs);
    }
  }

  /**
   * Issue a single-use, short-lived (15-minute) scoped JWT after first-time OTP verification
   * when the parent has not yet set a password (parent_master.password IS NULL).
   */
  static issueInitialPasswordToken({ userId, portalType, identifier }) {
    const jti = crypto.randomBytes(16).toString('hex');
    return generateScopedToken(
      {
        jti,
        userId: Number(userId),
        portalType,
        identifier: String(identifier || '').trim().toLowerCase(),
      },
      'initial_password_setup',
      '15m'
    );
  }

  /**
   * Verify a first-time password setup token and ensure it has not already been consumed.
   */
  static verifyInitialPasswordToken(setupToken, expectedPortalType) {
    if (!setupToken || typeof setupToken !== 'string') {
      return { valid: false, message: 'Password setup session token is missing. Please verify your OTP again.' };
    }
    pruneConsumedInitialPasswordTokens();
    const decoded = verifyScopedToken(setupToken.trim(), 'initial_password_setup');
    if (!decoded || decoded.portalType !== expectedPortalType || !decoded.userId) {
      return {
        valid: false,
        message: 'Your password setup session has expired or is invalid. Please request a new OTP.',
      };
    }
    if (decoded.jti && consumedInitialPasswordTokens.has(decoded.jti)) {
      return {
        valid: false,
        message: 'This password setup token has already been used. Please sign in with your password.',
      };
    }
    return { valid: true, payload: decoded };
  }

  /**
   * Mark a verified first-time password setup token as single-use consumed.
   */
  static consumeInitialPasswordToken(decodedPayload) {
    if (decodedPayload?.jti) {
      const expMs = decodedPayload.exp ? Number(decodedPayload.exp) * 1000 : Date.now() + 15 * 60 * 1000;
      consumedInitialPasswordTokens.set(decodedPayload.jti, expMs);
    }
  }

  /**
   * Store a pending 6-digit email-change OTP bound strictly to (tableName, recordId, newEmail)
   * so it cannot be reused for a different email address and does not collide with password OTPs.
   */
  static storeEmailChangeOtp(tableName, recordId, newEmail, otpCode, expiresInMinutes = 10) {
    if (!ALLOWED_OTP_TABLES.has(tableName)) {
      throw new Error(`Unsupported OTP table: ${tableName}`);
    }
    const cleanEmail = String(newEmail || '').trim().toLowerCase();
    const key = `${tableName}:${recordId}`;
    pendingEmailChangeOtpMap.set(key, {
      newEmail: cleanEmail,
      otpHash: hashOtpCode(otpCode),
      expiresAt: Date.now() + Number(expiresInMinutes) * 60 * 1000,
      attempts: 0,
    });
    return true;
  }

  /**
   * Clear any pending email-change OTP for the given user.
   */
  static clearEmailChangeOtp(tableName, recordId) {
    pendingEmailChangeOtpMap.delete(`${tableName}:${recordId}`);
    return true;
  }

  /**
   * Verify a 6-digit email-change OTP strictly matching (tableName, recordId, newEmail).
   */
  static verifyEmailChangeOtp(tableName, recordId, newEmail, inputOtp) {
    if (!ALLOWED_OTP_TABLES.has(tableName)) {
      throw new Error(`Unsupported OTP table: ${tableName}`);
    }
    const key = `${tableName}:${recordId}`;
    const entry = pendingEmailChangeOtpMap.get(key);
    if (!entry) {
      const msg = 'No active email verification OTP found. Please request a new code.';
      return { valid: false, message: msg };
    }
    if (Date.now() > entry.expiresAt) {
      pendingEmailChangeOtpMap.delete(key);
      const msg = 'Verification OTP has expired. Please request a new 6-digit code.';
      return { valid: false, message: msg };
    }
    const cleanEmail = String(newEmail || '').trim().toLowerCase();
    if (!cleanEmail || entry.newEmail !== cleanEmail) {
      const msg = 'This OTP was requested for a different email address. Please request a new code for your updated email.';
      return { valid: false, message: msg };
    }
    const cleanInput = String(inputOtp || '').trim();
    const isMatch = constantTimeEquals(entry.otpHash, hashOtpCode(cleanInput));
    if (!isMatch) {
      entry.attempts += 1;
      if (entry.attempts >= MAX_OTP_ATTEMPTS) {
        pendingEmailChangeOtpMap.delete(key);
        const msg = 'Too many invalid OTP attempts. This code has been invalidated — please request a new one.';
        return { valid: false, message: msg, locked: true };
      }
      const remaining = MAX_OTP_ATTEMPTS - entry.attempts;
      const msg = `Invalid 6-digit OTP. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`;
      return { valid: false, message: msg };
    }

    pendingEmailChangeOtpMap.delete(key);
    return { valid: true, verifiedEmail: cleanEmail };
  }

  /**
   * Issue a single-use, short-lived (15-minute) scoped token proving ownership of newEmail.
   */
  static issueEmailChangeToken({ userId, portalType, oldEmail, newEmail }) {
    const jti = crypto.randomBytes(16).toString('hex');
    return generateScopedToken(
      {
        jti,
        userId: Number(userId),
        portalType,
        oldEmail: String(oldEmail || '').trim().toLowerCase(),
        newEmail: String(newEmail || '').trim().toLowerCase(),
      },
      'email_change_verified',
      '15m'
    );
  }

  /**
   * Verify a single-use emailChangeToken against expected userId, portalType, and newEmail.
   */
  static verifyEmailChangeToken(token, { expectedPortalType, expectedUserId, expectedNewEmail }) {
    if (!token || typeof token !== 'string') {
      return {
        valid: false,
        message: 'Email verification is required before updating your email address.',
      };
    }
    pruneConsumedEmailChangeTokens();
    const decoded = verifyScopedToken(token.trim(), 'email_change_verified');
    if (
      !decoded ||
      decoded.portalType !== expectedPortalType ||
      Number(decoded.userId) !== Number(expectedUserId)
    ) {
      return {
        valid: false,
        message: 'Your email verification session has expired or is invalid. Please verify your new email again.',
      };
    }
    if (decoded.jti && consumedEmailChangeTokens.has(decoded.jti)) {
      return {
        valid: false,
        message: 'This email verification token has already been used. Please request a new OTP.',
      };
    }
    const cleanExpected = String(expectedNewEmail || '').trim().toLowerCase();
    if (!cleanExpected || String(decoded.newEmail || '').toLowerCase() !== cleanExpected) {
      return {
        valid: false,
        message: 'The verified email does not match the email address being saved. Please verify the new email address.',
      };
    }
    return { valid: true, payload: decoded };
  }

  /**
   * Mark a verified emailChangeToken as single-use consumed after updating the email in DB.
   */
  static consumeEmailChangeToken(decodedPayload) {
    if (decodedPayload?.jti) {
      const expMs = decodedPayload.exp ? Number(decodedPayload.exp) * 1000 : Date.now() + 15 * 60 * 1000;
      consumedEmailChangeTokens.set(decodedPayload.jti, expMs);
    }
  }
}

module.exports = PasscodeService;
