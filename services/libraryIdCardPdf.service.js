const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');
const CloudStorageService = require('./cloudStorage.service');

const TEMPLATE_PATH = path.join(__dirname, '../templates/idcards/library-idcard.html');

const escapeHtml = (val) =>
  String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const toBase64DataUri = async (imgUrlOrPath) => {
  if (!imgUrlOrPath || typeof imgUrlOrPath !== 'string') return '';
  if (imgUrlOrPath.startsWith('data:')) return imgUrlOrPath;

  try {
    const cleanPath = imgUrlOrPath
      .replace(/^https?:\/\/[^/]+/i, '')
      .split('?')[0]
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');

    if (!cleanPath || cleanPath.includes('..')) return '';

    try {
      const { buffer, mimeType } = await CloudStorageService.getFileBuffer(cleanPath);
      if (buffer && buffer.length > 0) {
        return `data:${mimeType || 'image/jpeg'};base64,${buffer.toString('base64')}`;
      }
    } catch (_) {
      // Fall through to local public/ directory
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
      const data = fs.readFileSync(fullPath).toString('base64');
      return `data:${mime};base64,${data}`;
    }
  } catch (err) {
    console.warn('[libraryIdCardPdf.service] Failed to convert image to base64:', err.message);
  }

  return '';
};

class LibraryIdCardPdfService {
  /**
   * Generates a 3" x 5" (5in width x 3in height) Library ID Card PDF buffer
   * @param {Object} member - library member record from LibraryCirculationModel.getMembers
   * @returns {Promise<Buffer>}
   */
  static async generateLibraryIdCardPdfBuffer(member) {
    const rawTemplate = fs.readFileSync(TEMPLATE_PATH, 'utf8');

    const [rawSchoolLogo, rawMemberPhoto] = await Promise.all([
      toBase64DataUri(member.school_logo),
      toBase64DataUri(member.member_picture),
    ]);

    const schoolLogoHtml = rawSchoolLogo
      ? `<img src="${rawSchoolLogo}" alt="" class="school-logo" />`
      : '';
    const photoHtml = rawMemberPhoto
      ? `<img src="${rawMemberPhoto}" alt="" class="passport-photo-img" />`
      : '';

    const schoolName = escapeHtml(String(member.school_name || '').trim());
    const libraryCardNo = escapeHtml(String(member.library_card_no || '').trim());
    const memberName = escapeHtml(String(member.member_name || '').trim().toUpperCase());
    const memberAddress = escapeHtml(String(member.member_address || '').trim());
    const memberPhone = escapeHtml(String(member.member_phone || '').trim());
    const guardianPhone = escapeHtml(String(member.guardian_phone || '').trim());

    const fullHtml = rawTemplate
      .replace(/\{\{school_logo_html\}\}/g, schoolLogoHtml)
      .replace(/\{\{school_name\}\}/g, schoolName)
      .replace(/\{\{library_card_no\}\}/g, libraryCardNo)
      .replace(/\{\{member_name\}\}/g, memberName)
      .replace(/\{\{member_address\}\}/g, memberAddress)
      .replace(/\{\{member_phone\}\}/g, memberPhone)
      .replace(/\{\{guardian_phone\}\}/g, guardianPhone)
      .replace(/\{\{photo_html\}\}/g, photoHtml);

    const browser = await puppeteer.launch({
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--font-render-hinting=none',
      ],
    });

    try {
      const page = await browser.newPage();
      await page.setContent(fullHtml, {
        waitUntil: ['domcontentloaded'],
        timeout: 10000,
      });

      const pdfBuffer = await page.pdf({
        width: '5in',
        height: '3in',
        printBackground: true,
        preferCSSPageSize: true,
        margin: { top: '0in', right: '0in', bottom: '0in', left: '0in' },
      });

      return Buffer.from(pdfBuffer);
    } finally {
      await browser.close();
    }
  }
}

module.exports = LibraryIdCardPdfService;
