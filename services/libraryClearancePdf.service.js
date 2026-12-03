const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');
const CloudStorageService = require('./cloudStorage.service');

const TEMPLATE_PATH = path.join(
  __dirname,
  '../templates/certificates/library-clearance-certificate.html'
);

const COPY_META = {
  OFFICE: {
    badgeClass: 'office',
    badgeLabel: 'OFFICE COPY',
    footerNote: 'OFFICE COPY — For School Administration / TC & Exit File',
    showReceivedAck: true,
  },
  LIBRARY: {
    badgeClass: 'library',
    badgeLabel: 'LIBRARY COPY',
    footerNote: 'LIBRARY COPY — For Library Archive & Member Record',
    showReceivedAck: true,
  },
  MEMBER: {
    badgeClass: 'member',
    badgeLabel: 'MEMBER COPY',
    footerNote: 'MEMBER COPY — Issued to Student / Staff for Personal Record',
    showReceivedAck: false,
  },
};

const escapeHtml = (val) =>
  String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const formatDateLong = (val) => {
  if (!val) return '-';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
};

const formatRoleLabel = (role) => {
  const r = String(role || '').trim().toUpperCase();
  if (r === 'STUDENT') return 'Student';
  if (r === 'TEACHER') return 'Teacher';
  if (r === 'STAFF') return 'Non-Teaching Staff';
  return r || '-';
};

const SAFE_DATA_URI_RE = /^data:image\/(png|jpe?g|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i;

const toBase64DataUri = async (imgUrlOrPath) => {
  if (!imgUrlOrPath || typeof imgUrlOrPath !== 'string') return '';
  const trimmed = imgUrlOrPath.trim();
  if (trimmed.startsWith('data:')) {
    return SAFE_DATA_URI_RE.test(trimmed) ? trimmed.replace(/\s+/g, '') : '';
  }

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
    console.warn('[libraryClearancePdf.service] Failed to convert logo to base64:', err.message);
  }

  return '';
};

const buildCopyPageHtml = (cert, copyKey, schoolLogoHtml) => {
  const meta = COPY_META[copyKey] || COPY_META.OFFICE;
  const schoolName = escapeHtml(cert.school_name || 'School Library');
  const branchName = escapeHtml(cert.branch_name || '');

  const addressParts = [
    cert.branch_address || cert.school_address,
    cert.resolved_city || cert.school_city,
    cert.resolved_state || cert.school_state,
    cert.resolved_postal_code || cert.school_postal_code,
  ]
    .map((x) => String(x || '').trim())
    .filter(Boolean);
  const fullAddress = escapeHtml(addressParts.join(', '));

  const contactParts = [
    cert.branch_phone || cert.school_phone
      ? `Phone: ${cert.branch_phone || cert.school_phone}`
      : '',
    cert.branch_email || cert.school_email
      ? `Email: ${cert.branch_email || cert.school_email}`
      : '',
  ].filter(Boolean);
  const contactLine = escapeHtml(contactParts.join(' | '));

  const certNo = escapeHtml(cert.certificate_no || '-');
  const issuedDate = escapeHtml(formatDateLong(cert.cleared_at || cert.created_at));
  const academicYear = escapeHtml(cert.academic_year || '-');
  const memberName = escapeHtml(String(cert.person_name || '-').toUpperCase());
  const roleLabel = escapeHtml(formatRoleLabel(cert.member_type));
  const idLabel =
    String(cert.member_type || '').toUpperCase() === 'STUDENT'
      ? 'Admission No.'
      : String(cert.member_type || '').toUpperCase() === 'TEACHER'
      ? 'Teacher ID / Email'
      : 'Staff Email / ID';
  const idValue = escapeHtml(cert.person_identifier || '-');
  const classSecValue =
    String(cert.member_type || '').toUpperCase() === 'STUDENT'
      ? escapeHtml(
          cert.class_name
            ? `${cert.class_name}${cert.section_name ? ` - ${cert.section_name}` : ''}`
            : '-'
        )
      : escapeHtml(cert.branch_name || '-');
  const classSecLabel =
    String(cert.member_type || '').toUpperCase() === 'STUDENT' ? 'Class & Section' : 'Campus Branch';
  const libraryCardNo = escapeHtml(cert.library_card_no || 'Not Enrolled');
  const reasonText = escapeHtml(cert.clearance_reason || '-');
  const clearedByName = escapeHtml(cert.cleared_by_name || 'Librarian');
  const principalName = escapeHtml(cert.principal_name || '');
  const remarksHtml = cert.remarks
    ? `<div class="remarks-box"><span class="remarks-label">Remarks:</span>${escapeHtml(
        cert.remarks
      )}</div>`
    : '';

  const receivedAckHtml = meta.showReceivedAck
    ? `<div class="receipt-ack">
         <div>Received By (${
           String(cert.member_type || '').toUpperCase() === 'STUDENT'
             ? 'Student / Guardian'
             : 'Member'
         }):<span class="ack-line"></span></div>
         <div>Date:<span class="ack-date"></span></div>
       </div>`
    : '';

  return `
    <div class="cert-page">
      <div class="cert-inner">
        <div>
          <div class="header-row">
            <div class="header-left">
              ${schoolLogoHtml}
              <div>
                <div class="school-name">${schoolName}</div>
                <div class="school-meta">
                  ${branchName ? `<strong>${branchName}</strong>${fullAddress ? ' &bull; ' : ''}` : ''}${fullAddress}
                  ${contactLine ? `<br/>${contactLine}` : ''}
                </div>
              </div>
            </div>
            <div>
              <span class="copy-badge ${meta.badgeClass}">${meta.badgeLabel}</span>
            </div>
          </div>

          <div class="cert-title-wrap">
            <div class="cert-title">Library No-Dues Clearance Certificate</div>
          </div>

          <div class="meta-bar">
            <div class="meta-item">
              <span class="meta-label">Certificate No:</span>
              <span class="meta-value">${certNo}</span>
            </div>
            <div class="meta-item">
              <span class="meta-label">Date of Issue:</span>
              <span class="meta-value">${issuedDate}</span>
            </div>
            <div class="meta-item">
              <span class="meta-label">Academic Year:</span>
              <span class="meta-value">${academicYear}</span>
            </div>
            ${
              branchName
                ? `<div class="meta-item">
                     <span class="meta-label">Branch:</span>
                     <span class="meta-value">${branchName}</span>
                   </div>`
                : ''
            }
          </div>

          <div class="section-heading">Member Particulars</div>
          <table class="details-table">
            <tr>
              <td class="field-label">Member Name</td>
              <td class="field-value">${memberName}</td>
              <td class="field-label">Member Role</td>
              <td class="field-value">${roleLabel}</td>
            </tr>
            <tr>
              <td class="field-label">${idLabel}</td>
              <td class="field-value">${idValue}</td>
              <td class="field-label">${classSecLabel}</td>
              <td class="field-value">${classSecValue}</td>
            </tr>
            <tr>
              <td class="field-label">Library Card No.</td>
              <td class="field-value">${libraryCardNo}</td>
              <td class="field-label">Clearance Reason</td>
              <td class="field-value">${reasonText}</td>
            </tr>
          </table>

          <div class="section-heading">Clearance Declaration</div>
          <div class="declaration-box">
            This is to certify that <strong>${memberName}</strong> (${roleLabel}${
              cert.person_identifier ? `, ${idValue}` : ''
            }) has returned all library books / materials issued in their name and has cleared all
            applicable library dues and fines as of <strong>${issuedDate}</strong>. No library
            books, materials, or financial dues remain pending against this member.
          </div>

          <div class="status-strip">
            <span class="status-text">STATUS: CLEARED &mdash; NO LIBRARY DUES</span>
            <span class="status-sub">Verified By: ${clearedByName}</span>
          </div>

          ${remarksHtml}
        </div>

        <div>
          <div class="signatures-grid">
            <div class="sig-box">
              <div class="sig-line"></div>
              <div class="sig-title">Librarian</div>
              <div class="sig-sub">Verified &amp; Issued (${clearedByName})</div>
            </div>
            <div class="sig-box">
              <div class="sig-line"></div>
              <div class="sig-title">Office / Accounts</div>
              <div class="sig-sub">For Administration / TC &amp; Exit</div>
            </div>
            <div class="sig-box">
              <div class="sig-line"></div>
              <div class="sig-title">Principal / Head</div>
              <div class="sig-sub">${principalName || 'Authorized Signatory'}</div>
            </div>
          </div>

          ${receivedAckHtml}

          <div class="cert-footer">
            <span class="footer-copy-note">${meta.footerNote}</span>
            <span>Ref: ${certNo} &bull; Generated on ${issuedDate}</span>
          </div>
        </div>
      </div>
    </div>
  `;
};

class LibraryClearancePdfService {
  /**
   * Generates an A4 Library Clearance Certificate PDF buffer for:
   * - 'OFFICE' (1 page)
   * - 'LIBRARY' (1 page)
   * - 'MEMBER' (1 page)
   * - 'ALL' (3 pages: Office Copy, Library Copy, Member Copy)
   */
  static async generateClearanceCertificatePdfBuffer(certificate, copyType = 'ALL') {
    const normalizedCopy = String(copyType || 'ALL').trim().toUpperCase();
    const copyList =
      normalizedCopy === 'ALL'
        ? ['OFFICE', 'LIBRARY', 'MEMBER']
        : COPY_META[normalizedCopy]
        ? [normalizedCopy]
        : ['OFFICE', 'LIBRARY', 'MEMBER'];

    const rawTemplate = fs.readFileSync(TEMPLATE_PATH, 'utf8');
    const rawSchoolLogo = await toBase64DataUri(certificate.school_logo);
    const schoolLogoHtml = rawSchoolLogo
      ? `<img src="${escapeHtml(rawSchoolLogo)}" alt="" class="school-logo" />`
      : '';

    const pagesHtml = copyList
      .map((ck) => buildCopyPageHtml(certificate, ck, schoolLogoHtml))
      .join('\n');

    const fullHtml = rawTemplate.replace('{{pages_html}}', () => pagesHtml);

    let browser;
    try {
      browser = await puppeteer.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
      });
      const page = await browser.newPage();
      await page.setContent(fullHtml, { waitUntil: 'networkidle0' });
      const pdfUint8 = await page.pdf({
        format: 'A4',
        printBackground: true,
        preferCSSPageSize: true,
      });
      return Buffer.from(pdfUint8);
    } finally {
      if (browser) {
        await browser.close().catch(() => {});
      }
    }
  }
}

module.exports = LibraryClearancePdfService;
