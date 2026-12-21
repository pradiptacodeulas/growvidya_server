const multer = require('multer');
const path = require('path');
const ApiResponse = require('../utils/api.response');
const CloudStorageService = require('../services/cloudStorage.service');
const { isUnsafeExecutable } = require('../utils/imageCompression.util');

// Memory storage so files never touch local disk and stream directly to Backblaze B2
const memoryStorage = multer.memoryStorage();

/**
 * General safe document/file filter:
 * Allows any document or media format (PDF, images, Word, Excel, PowerPoint, CSV, TXT, archives, etc.)
 * with no per-file size limit (school Cloud Storage Plan Quota still applies),
 * while blocking unsafe executable/script files (.exe, .sh, .bat, .php, etc.).
 */
const safeDocumentFilter = (req, file, cb) => {
  if (isUnsafeExecutable({ originalName: file.originalname, mimeType: file.mimetype })) {
    return cb(new Error('Unsafe executable or script files are not allowed.'));
  }
  return cb(null, true);
};

// Image-only filter (JPG, JPEG, PNG, WEBP, SVG, GIF) for pure photo/logo/catalog fields
const imageOnlyFilter = (req, file, cb) => {
  const allowedExtensions = /^\.(jpeg|jpg|png|webp|svg|gif)$/i;
  const allowedMimes = /^image\/(jpeg|jpg|png|webp|svg\+xml|gif)$/i;

  const isExtValid = allowedExtensions.test(path.extname(file.originalname).toLowerCase());
  const isMimeValid = allowedMimes.test(file.mimetype);

  if (isExtValid && isMimeValid) {
    return cb(null, true);
  }
  cb(new Error('Invalid image format! Only JPG, JPEG, PNG, WEBP, SVG, and GIF images are allowed.'));
};

const baseUpload = multer({
  storage: memoryStorage,
  fileFilter: safeDocumentFilter,
});

/**
 * Wrap a multer middleware so that once memory parsing succeeds,
 * files are compressed (if raster images) and uploaded to Backblaze B2 via CloudStorageService
 * (with per-school Cloud Storage Quota enforcement & ledger tracking).
 */
function wrapWithB2Upload(multerHandler, options = {}) {
  return (req, res, next) => {
    multerHandler(req, res, async (err) => {
      if (err) {
        if (err instanceof multer.MulterError) {
          return ApiResponse.badRequest(res, `Upload error: ${err.message}`);
        }
        return ApiResponse.badRequest(res, err.message || 'Invalid file upload.');
      }

      const uploadedPaths = [];
      try {
        const allowPlatformScope = Boolean(
          options.allowPlatformScope || req?.user?.portalType === 'SaaSAdminPortal' || req?.saasAdmin
        );

        // Multer populates req.body AFTER authMiddleware; re-enforce branch pinning for non-SuperAdmins
        if (req.user && !allowPlatformScope && !req.isSuperAdmin) {
          const pinnedBranchId = req.branchId || req.user.branch_id || req.user.branchId || null;
          if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
            if (pinnedBranchId) {
              req.body.branch_id = Number(pinnedBranchId);
              req.body.branchId = Number(pinnedBranchId);
            } else {
              delete req.body.branch_id;
              delete req.body.branchId;
            }
          }
        }
        const allowSupportTicketScope = Boolean(options.allowSupportTicketScope);

        // When SaaS SuperAdmin replies to a school's support ticket, resolve the ticket's school_id so the school can view the attachment
        let ticketSchoolIdOverride = undefined;
        if (allowSupportTicketScope) {
          const ctx = CloudStorageService.extractRequestContext(req);
          if (!ctx.schoolId && req?.params?.id && Number(req.params.id) > 0) {
            try {
              const { pool } = require('../config/db.config');
              const [tRows] = await pool.query(
                'SELECT school_id FROM support_tickets WHERE id = ? LIMIT 1',
                [Number(req.params.id)]
              );
              if (tRows && tRows[0]?.school_id) {
                ticketSchoolIdOverride = Number(tRows[0].school_id);
              }
            } catch (_) {}
          }
        }

        // 1. Single file in req.file
        if (req.file && req.file.buffer) {
          const folder =
            typeof options.resolveFolder === 'function'
              ? options.resolveFolder(req, req.file)
              : (options.folder || req.query?.folder || req.body?.folder || 'general');
          const prefix =
            typeof options.resolvePrefix === 'function'
              ? options.resolvePrefix(req, req.file)
              : (options.prefix || '');

          if (!options.deferB2Upload) {
            const uploaded = await CloudStorageService.uploadMulterFile(req, req.file, {
              folder,
              prefix,
              skipQuotaCheck: Boolean(options.skipQuotaCheck),
              allowPlatformScope,
              allowSupportTicketScope,
              ...(ticketSchoolIdOverride !== undefined ? { schoolId: ticketSchoolIdOverride } : {}),
            });
            uploadedPaths.push(uploaded.file_path);
          }
        }

        // 2. Array of files in req.files (quota is checked per-file AFTER image compression; rolls back on failure)
        if (Array.isArray(req.files) && req.files.length > 0 && !options.deferB2Upload) {
          const folder =
            typeof options.resolveFolder === 'function'
              ? options.resolveFolder(req)
              : (options.folder || req.query?.folder || req.body?.folder || 'general');

          for (const file of req.files) {
            const uploaded = await CloudStorageService.uploadMulterFile(req, file, {
              folder,
              prefix: options.prefix || '',
              skipQuotaCheck: Boolean(options.skipQuotaCheck),
              allowPlatformScope,
              allowSupportTicketScope,
              ...(ticketSchoolIdOverride !== undefined ? { schoolId: ticketSchoolIdOverride } : {}),
            });
            uploadedPaths.push(uploaded.file_path);
          }
        }

        // 3. Object map of field arrays in req.files (multer.fields)
        if (req.files && !Array.isArray(req.files) && typeof req.files === 'object') {
          const allFieldFiles = Object.values(req.files).flat();
          if (allFieldFiles.length > 0 && !options.deferB2Upload) {
            for (const file of allFieldFiles) {
              const folder =
                typeof options.resolveFolder === 'function'
                  ? options.resolveFolder(req, file)
                  : (options.folder || req.query?.folder || req.body?.folder || 'general');
              const prefix =
                typeof options.resolvePrefix === 'function'
                  ? options.resolvePrefix(req, file)
                  : (options.prefix || '');

              const uploaded = await CloudStorageService.uploadMulterFile(req, file, {
                folder,
                prefix,
                skipQuotaCheck: Boolean(options.skipQuotaCheck),
                allowPlatformScope,
                allowSupportTicketScope,
                ...(ticketSchoolIdOverride !== undefined ? { schoolId: ticketSchoolIdOverride } : {}),
              });
              uploadedPaths.push(uploaded.file_path);
            }

            if (options.exposeSingleOnReqFile && !req.file) {
              req.file = allFieldFiles[0] || null;
            }
          }
        }

        return next();
      } catch (uploadErr) {
        // Roll back any files uploaded in this request if a multi-file upload failed midway
        for (const p of uploadedPaths) {
          await CloudStorageService.deleteFile(p);
        }
        const statusCode = uploadErr.statusCode || 500;
        return ApiResponse.error(
          res,
          uploadErr.message || 'Failed to upload file to cloud storage.',
          uploadErr.quota ? { quota: uploadErr.quota } : null,
          statusCode
        );
      }
    });
  };
}

const upload = {
  single: (fieldName) => wrapWithB2Upload(baseUpload.single(fieldName)),
  array: (fieldName, maxCount = 10) => wrapWithB2Upload(baseUpload.array(fieldName, maxCount)),
  fields: (fieldsConfig) => wrapWithB2Upload(baseUpload.fields(fieldsConfig)),
};

// Strict JPG-only upload for Certificate Borders (defers B2 upload until controller validates A4 portrait dimensions)
const jpgOnlyMulter = multer({
  storage: memoryStorage,
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const mime = (file.mimetype || '').toLowerCase();
    const isJpg = (ext === '.jpg' || ext === '.jpeg') && (mime === 'image/jpeg' || mime === 'image/jpg');
    if (isJpg) {
      return cb(null, true);
    }
    cb(new Error('Only .jpg / .jpeg image files are allowed for Certificate Borders!'));
  },
});

const uploadJpgOnly = {
  single: (fieldName) =>
    wrapWithB2Upload(jpgOnlyMulter.single(fieldName), {
      deferB2Upload: true,
    }),
};

// Dedicated Attendance Machine Image Upload Middleware (SaaS Platform, images compressed on server)
const uploadMachineImageMulter = multer({
  storage: memoryStorage,
  fileFilter: imageOnlyFilter,
});

const machineImageMiddleware = wrapWithB2Upload(
  uploadMachineImageMulter.fields([
    { name: 'machine_image', maxCount: 1 },
    { name: 'image', maxCount: 1 },
    { name: 'file', maxCount: 1 },
  ]),
  {
    folder: 'attendance_machines',
    prefix: 'machine',
    skipQuotaCheck: true,
    allowPlatformScope: true,
    exposeSingleOnReqFile: true,
  }
);

// Dedicated RFID Card Image Upload Middleware (SaaS Platform, images compressed on server)
const uploadRfidImageMulter = multer({
  storage: memoryStorage,
  fileFilter: imageOnlyFilter,
});

const rfidImageMiddleware = wrapWithB2Upload(
  uploadRfidImageMulter.fields([
    { name: 'card_image', maxCount: 1 },
    { name: 'image', maxCount: 1 },
    { name: 'file', maxCount: 1 },
  ]),
  {
    folder: 'rfid_cards',
    prefix: 'rfid',
    skipQuotaCheck: true,
    allowPlatformScope: true,
    exposeSingleOnReqFile: true,
  }
);

// Dedicated Bank Account / QR Code Image Upload Middleware (SaaS Platform, images compressed on server)
const uploadBankImageMulter = multer({
  storage: memoryStorage,
  fileFilter: imageOnlyFilter,
});

const bankImageMiddleware = wrapWithB2Upload(
  uploadBankImageMulter.fields([
    { name: 'qr_code_image', maxCount: 1 },
    { name: 'qr_image', maxCount: 1 },
    { name: 'image', maxCount: 1 },
    { name: 'file', maxCount: 1 },
  ]),
  {
    folder: 'bank_accounts',
    prefix: 'bank_qr',
    skipQuotaCheck: true,
    allowPlatformScope: true,
    exposeSingleOnReqFile: true,
  }
);

// Dedicated Bus Image Upload Middleware (School Quota Tracked, images compressed on server)
const uploadBusImageMulter = multer({
  storage: memoryStorage,
  fileFilter: imageOnlyFilter,
});

const busImageMiddleware = wrapWithB2Upload(
  uploadBusImageMulter.fields([
    { name: 'bus_image', maxCount: 1 },
    { name: 'image', maxCount: 1 },
    { name: 'file', maxCount: 1 },
  ]),
  {
    folder: 'buses',
    prefix: 'bus',
    exposeSingleOnReqFile: true,
  }
);

// Dedicated Driver & Helper Document Upload Middleware (any safe document/image, no per-file size limit)
const uploadDriverDocsMulter = multer({
  storage: memoryStorage,
  fileFilter: safeDocumentFilter,
});

const driverDocsMiddleware = wrapWithB2Upload(
  uploadDriverDocsMulter.fields([
    { name: 'license_doc', maxCount: 1 },
    { name: 'id_proof_doc', maxCount: 1 },
  ]),
  {
    folder: 'drivers/documents',
    resolvePrefix: (req, file) => (file.fieldname === 'license_doc' ? 'license' : 'idproof'),
  }
);

// Dedicated Support Ticket Attachment Upload Middleware (any safe document/image, no per-file size limit)
const uploadSupportTicketAttachmentMulter = multer({
  storage: memoryStorage,
  fileFilter: safeDocumentFilter,
});

const supportTicketAttachmentMiddleware = wrapWithB2Upload(
  uploadSupportTicketAttachmentMulter.fields([
    { name: 'attachment', maxCount: 1 },
    { name: 'file', maxCount: 1 },
  ]),
  {
    folder: 'support_tickets',
    prefix: 'ticket',
    skipQuotaCheck: true,
    allowSupportTicketScope: true,
    exposeSingleOnReqFile: true,
  }
);

module.exports = {
  upload,
  uploadJpgOnly,
  safeDocumentFilter,
  imageOnlyFilter,
  machineImageMiddleware,
  rfidImageMiddleware,
  bankImageMiddleware,
  busImageMiddleware,
  driverDocsMiddleware,
  supportTicketAttachmentMiddleware,
};
