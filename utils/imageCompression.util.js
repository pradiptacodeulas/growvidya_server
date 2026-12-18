const path = require('path');
const sharp = require('sharp');

/**
 * Dangerous executable / script extensions that must always be rejected for security,
 * even when general document uploads have no size or document-format restrictions.
 */
const DANGEROUS_EXTENSIONS = /^\.(exe|msi|bat|cmd|com|scr|pif|vbs|vbe|js|mjs|cjs|jse|wsf|wsh|ps1|psm1|sh|bash|zsh|csh|php|phtml|phar|asp|aspx|jsp|jspx|cgi|pl|py|rb|dll|so|dylib|jar|war|apk|ipa|dmg|iso|lnk|reg|hta|cpl|msc)$/i;

const DANGEROUS_MIME_TYPES = new Set([
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/x-executable',
  'application/x-dosexec',
  'application/x-sh',
  'application/x-shellscript',
  'application/x-bat',
  'application/x-msi',
  'application/x-php',
  'text/x-php',
  'application/x-httpd-php',
  'application/vnd.android.package-archive',
  'application/java-archive',
  'application/x-ms-shortcut',
]);

/**
 * Check if a file upload is an unsafe executable or server-side script.
 */
function isUnsafeExecutable({ originalName = '', mimeType = '' } = {}) {
  const ext = path.extname(String(originalName || '').trim()).toLowerCase();
  if (ext && DANGEROUS_EXTENSIONS.test(ext)) {
    return true;
  }
  const mime = String(mimeType || '').trim().toLowerCase().split(';')[0];
  if (mime && DANGEROUS_MIME_TYPES.has(mime)) {
    return true;
  }
  return false;
}

/**
 * Determine whether a file is a compressible raster image (JPEG, PNG, WebP).
 * Explicitly skips SVG, GIF (may be animated), PDF, and non-image documents.
 */
function resolveRasterFormat(mimeType = '', originalName = '') {
  const mime = String(mimeType || '').trim().toLowerCase().split(';')[0];
  const ext = path.extname(String(originalName || '').trim()).toLowerCase();

  if (mime === 'image/svg+xml' || ext === '.svg') return null;
  if (mime === 'image/gif' || ext === '.gif') return null;

  if (mime === 'image/jpeg' || mime === 'image/jpg' || ext === '.jpg' || ext === '.jpeg') {
    return 'jpeg';
  }
  if (mime === 'image/png' || ext === '.png') {
    return 'png';
  }
  if (mime === 'image/webp' || ext === '.webp') {
    return 'webp';
  }
  return null;
}

/**
 * Category-aware compression presets preserving the original safe format (JPEG / PNG / WebP)
 * so PDF generators (@react-pdf/renderer, PDFKit, ID cards, Certificates) and mobile apps
 * remain 100% compatible.
 */
function getCompressionProfile(category = 'general') {
  const cat = String(category || 'general').toLowerCase();

  if (cat === 'profile_pic') {
    return { maxWidth: 800, maxHeight: 800, jpegQuality: 78, pngQuality: 80, webpQuality: 78 };
  }
  if (cat === 'school_branding' || cat === 'platform_asset') {
    return { maxWidth: 1200, maxHeight: 1200, jpegQuality: 82, pngQuality: 85, webpQuality: 82 };
  }
  if (cat === 'certificate_border') {
    // Preserve high-resolution A4 print quality (300 DPI)
    return { maxWidth: 2480, maxHeight: 3508, jpegQuality: 85, pngQuality: 90, webpQuality: 85 };
  }
  // General photos, bus images, receipts, documents, chat images, study material images
  return { maxWidth: 1920, maxHeight: 1920, jpegQuality: 80, pngQuality: 82, webpQuality: 80 };
}

/**
 * Compress a raster image Buffer using sharp before storing in Backblaze B2.
 * - Auto-orients using EXIF orientation and strips EXIF/GPS metadata bloat.
 * - Resizes oversized dimensions inside category bounds without upscaling.
 * - Keeps original safe format (JPEG -> mozjpeg, PNG -> compressed palette/zlib, WebP -> compressed WebP).
 * - Never inflates an already-tiny optimized image (unless orientation/resize was required).
 * - Leaves PDFs, Office docs, SVGs, GIFs, and non-image files untouched.
 */
async function compressImageBuffer({
  buffer,
  mimeType = 'application/octet-stream',
  originalName = 'file',
  category = 'general',
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { buffer, mimeType, sizeBytes: buffer?.length || 0, compressed: false };
  }

  const format = resolveRasterFormat(mimeType, originalName);
  if (!format) {
    return { buffer, mimeType, sizeBytes: buffer.length, compressed: false };
  }

  try {
    const profile = getCompressionProfile(category);
    const meta = await sharp(buffer, { failOn: 'none' }).metadata();

    // Skip animated multi-page WebP/images
    if (meta.pages && meta.pages > 1) {
      return { buffer, mimeType, sizeBytes: buffer.length, compressed: false };
    }

    const needsResize =
      (meta.width && meta.width > profile.maxWidth) ||
      (meta.height && meta.height > profile.maxHeight);
    const needsOrient = Boolean(meta.orientation && meta.orientation !== 1);

    let pipeline = sharp(buffer, { failOn: 'none' }).rotate();

    if (needsResize) {
      pipeline = pipeline.resize({
        width: profile.maxWidth,
        height: profile.maxHeight,
        fit: 'inside',
        withoutEnlargement: true,
      });
    }

    if (format === 'jpeg') {
      pipeline = pipeline.jpeg({
        quality: profile.jpegQuality,
        mozjpeg: true,
        progressive: true,
      });
    } else if (format === 'png') {
      pipeline = pipeline.png({
        compressionLevel: 9,
        adaptiveFiltering: true,
        palette: true,
        quality: profile.pngQuality,
      });
    } else if (format === 'webp') {
      pipeline = pipeline.webp({
        quality: profile.webpQuality,
        effort: 4,
      });
    }

    const outputBuffer = await pipeline.toBuffer();

    // Adopt compressed buffer if it actually reduced bytes OR if orientation/resize was needed
    if (outputBuffer.length < buffer.length || needsResize || needsOrient) {
      const normalizedMime =
        format === 'jpeg' ? 'image/jpeg' : format === 'png' ? 'image/png' : 'image/webp';
      return {
        buffer: outputBuffer,
        mimeType: normalizedMime,
        sizeBytes: outputBuffer.length,
        compressed: true,
        originalSizeBytes: buffer.length,
      };
    }

    return { buffer, mimeType, sizeBytes: buffer.length, compressed: false };
  } catch (err) {
    // Graceful fallback: never block an upload if sharp encounters an exotic image encoding
    console.warn('[imageCompression] Skipped compression due to decode warning:', err?.message);
    return { buffer, mimeType, sizeBytes: buffer.length, compressed: false };
  }
}

module.exports = {
  DANGEROUS_EXTENSIONS,
  DANGEROUS_MIME_TYPES,
  isUnsafeExecutable,
  resolveRasterFormat,
  getCompressionProfile,
  compressImageBuffer,
};
