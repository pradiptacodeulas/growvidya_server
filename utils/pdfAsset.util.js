const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');
const CloudStorageService = require('../services/cloudStorage.service');
const GstSettingModel = require('../models/gstSetting.model');
const FooterSettingModel = require('../models/footerSetting.model');
const config = require('../config/app.config');

const LOCAL_LOGO_CANDIDATES = [
  path.resolve(__dirname, '../public/assets/logo_dark.png'),
  path.resolve(__dirname, '../../growvidya_client/src/assets/logo_dark.png'),
  path.resolve(__dirname, '../../growvidya_onboarding/public/logo_dark.png'),
  path.resolve(__dirname, '../../growvidya_admin/src/assets/logo_dark.png'),
];

const DATA_URI_CACHE_LIMIT = 200;
const dataUriCache = new Map();
let cachedGrowvidyaLogoUri = null;

function setCachedDataUri(key, value) {
  if (dataUriCache.size >= DATA_URI_CACHE_LIMIT) {
    const oldestKey = dataUriCache.keys().next().value;
    if (oldestKey !== undefined) {
      dataUriCache.delete(oldestKey);
    }
  }
  dataUriCache.set(key, value);
}

/**
 * Converts a Backblaze B2 upload path (or local public asset) to a Base64 Data URI
 * while enforcing optional school tenant isolation.
 */
async function toBase64DataUri(imgUrlOrPath, schoolId = null) {
  if (!imgUrlOrPath || typeof imgUrlOrPath !== 'string') return '';
  if (imgUrlOrPath.startsWith('data:')) return imgUrlOrPath;

  try {
    const cleanPath = imgUrlOrPath
      .replace(/^https?:\/\/[^/]+/i, '')
      .split('?')[0]
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');

    if (!cleanPath || cleanPath.includes('..')) return '';

    const parsedSchoolId = Number(schoolId) || 0;
    if (parsedSchoolId > 0) {
      const schoolMatch = cleanPath.match(/^upload\/schools\/(\d+)\//i);
      if (schoolMatch && Number(schoolMatch[1]) !== parsedSchoolId) {
        return '';
      }
    }

    const cacheKey = `${parsedSchoolId}:${cleanPath}`;
    if (dataUriCache.has(cacheKey)) {
      return dataUriCache.get(cacheKey);
    }

    try {
      const { buffer, mimeType, ledgerRecord } = await CloudStorageService.getFileBuffer(cleanPath);
      if (
        parsedSchoolId > 0 &&
        ledgerRecord?.school_id &&
        Number(ledgerRecord.school_id) !== parsedSchoolId
      ) {
        return '';
      }
      if (buffer && buffer.length > 0) {
        const uri = `data:${mimeType || 'image/jpeg'};base64,${buffer.toString('base64')}`;
        setCachedDataUri(cacheKey, uri);
        return uri;
      }
    } catch (_) {
      // Fall through to local public/ static asset check
    }

    const publicRoot = path.resolve(__dirname, '../public');
    const fullPath = path.resolve(publicRoot, cleanPath);
    if (fullPath.startsWith(publicRoot + path.sep) && fs.existsSync(fullPath)) {
      const ext = path.extname(fullPath).toLowerCase().replace('.', '') || 'jpeg';
      const mime =
        ext === 'png'
          ? 'image/png'
          : ext === 'svg'
          ? 'image/svg+xml'
          : ext === 'webp'
          ? 'image/webp'
          : 'image/jpeg';
      const uri = `data:${mime};base64,${fs.readFileSync(fullPath).toString('base64')}`;
      setCachedDataUri(cacheKey, uri);
      return uri;
    }
  } catch (err) {
    console.warn('[pdfAsset.util] Failed to convert image to base64:', err.message);
  }

  return '';
}

/**
 * Loads the Growvidya company logo from local disk and caches it in memory.
 */
function getLocalGrowvidyaLogoUri() {
  if (cachedGrowvidyaLogoUri !== null) {
    return cachedGrowvidyaLogoUri;
  }

  for (const candidatePath of LOCAL_LOGO_CANDIDATES) {
    try {
      if (fs.existsSync(candidatePath)) {
        const buffer = fs.readFileSync(candidatePath);
        if (buffer && buffer.length > 0) {
          cachedGrowvidyaLogoUri = `data:image/png;base64,${buffer.toString('base64')}`;
          return cachedGrowvidyaLogoUri;
        }
      }
    } catch (_) {}
  }

  cachedGrowvidyaLogoUri = '';
  return cachedGrowvidyaLogoUri;
}

/**
 * Generates a high-resolution PNG QR code Data URI (natively supported by @react-pdf/renderer <Image>).
 */
async function generateQrDataUri(value) {
  const clean = String(value || '').trim();
  if (!clean || clean === '—' || clean === '-') return '';
  try {
    return await QRCode.toDataURL(clean, {
      width: 160,
      margin: 1,
      color: {
        dark: '#0c2340',
        light: '#ffffff',
      },
    });
  } catch (err) {
    console.warn('[pdfAsset.util] Failed to generate QR code:', err.message);
    return '';
  }
}

/**
 * Builds the complete JSON payload for client-side Subscription Tax Invoice PDF rendering.
 */
async function buildSubscriptionInvoicePayload(order) {
  const [gstSettings, footerSetting] = await Promise.all([
    GstSettingModel.getCurrent().catch(() => null),
    FooterSettingModel.getCurrent().catch(() => null),
  ]);

  return {
    order,
    gstSettings: gstSettings || null,
    footerSetting: footerSetting || null,
    companyLogoDataUri: getLocalGrowvidyaLogoUri(),
  };
}

/**
 * Signs and verifies an order reference for link-based Tax Invoice email CTAs (Choice 1).
 */
function signOrderInvoiceToken(orderNo) {
  const clean = String(orderNo || '').trim();
  if (!clean) return '';
  return crypto
    .createHmac('sha256', config.jwt.secret)
    .update(`invoice:${clean}`)
    .digest('hex')
    .slice(0, 24);
}

function verifyOrderInvoiceToken(orderNo, sig) {
  if (!orderNo || !sig) return false;
  const expected = signOrderInvoiceToken(orderNo);
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(sig)));
  } catch {
    return false;
  }
}

module.exports = {
  toBase64DataUri,
  getLocalGrowvidyaLogoUri,
  generateQrDataUri,
  buildSubscriptionInvoicePayload,
  signOrderInvoiceToken,
  verifyOrderInvoiceToken,
};
