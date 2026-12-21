const path = require('path');
const fs = require('fs');
const CertificateModel = require('../models/certificate.model');
const { pool } = require('../config/db.config');
const ApiResponse = require('../utils/api.response');
const { toBase64DataUri } = require('../utils/pdfAsset.util');
const DataScope = require('../utils/dataScope.util');

// Helper to parse JPEG image dimensions
function getJpegDimensions(buffer) {
  let offset = 2;
  while (offset < buffer.length - 8) {
    if (buffer[offset] !== 0xFF) { offset++; continue; }
    const marker = buffer[offset + 1];
    if (
      (marker >= 0xC0 && marker <= 0xC3) ||
      (marker >= 0xC5 && marker <= 0xC7) ||
      (marker >= 0xC9 && marker <= 0xCB) ||
      (marker >= 0xCD && marker <= 0xCF)
    ) {
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      return { width, height };
    }
    if (offset + 4 > buffer.length) break;
    const length = buffer.readUInt16BE(offset + 2);
    offset += 2 + length;
  }
  return null;
}

const getSchoolId = (req) => {
  const schoolId = req.user?.schoolId || req.user?.school_id;
  if (!schoolId) {
    const err = new Error('School context required. Please log in again.');
    err.statusCode = 401;
    throw err;
  }
  return Number(schoolId);
};

const getUserId = (req) => {
  return Number(req.user?.id || req.user?.userId || req.user?.staff_id) || null;
};

// ================= CATEGORIES =================
exports.getAllCategories = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { search, status } = req.query;
    const categories = await CertificateModel.getAllCategories(schoolId, { search, status, branchId });
    return ApiResponse.success(res, 'Certificate categories retrieved successfully', categories);
  } catch (err) {
    console.error('Error in getAllCategories:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.getCategoryById = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { id } = req.params;
    const category = await CertificateModel.getCategoryById(id, schoolId, branchId);
    if (!category) {
      return ApiResponse.error(res, 'Category not found', null, 404);
    }
    return ApiResponse.success(res, 'Category retrieved successfully', category);
  } catch (err) {
    console.error('Error in getCategoryById:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.createCategory = async (req, res) => {
  try {
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const userId = getUserId(req);
    let branchId;
    if (scope.isSuperAdmin) {
      const rawBodyBranch = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
      if (rawBodyBranch !== undefined) {
        const parsed = DataScope.parseBranchId(rawBodyBranch);
        branchId = parsed ? await scope.resolveBranchForCreate(parsed) : null;
      } else {
        branchId = scope.branchId;
      }
    } else {
      branchId = await scope.resolveBranchForCreate();
    }
    const { category_name, sort_order, status } = req.body;

    const errors = {};

    // Validate category_name
    if (!category_name || typeof category_name !== 'string' || !category_name.trim()) {
      errors.category_name = 'Category name is required.';
    } else if (category_name.trim().length < 2) {
      errors.category_name = 'Category name must be at least 2 characters long.';
    } else if (category_name.trim().length > 100) {
      errors.category_name = 'Category name cannot exceed 100 characters.';
    }

    // Validate sort_order
    let parsedSortOrder = 0;
    if (sort_order !== undefined && sort_order !== null && sort_order !== '') {
      parsedSortOrder = Number(sort_order);
      if (isNaN(parsedSortOrder) || !Number.isInteger(parsedSortOrder) || parsedSortOrder < 0) {
        errors.sort_order = 'Sort order must be a valid non-negative whole number.';
      }
    }

    // Validate status
    let parsedStatus = 1;
    if (status !== undefined && status !== null && status !== '') {
      parsedStatus = Number(status);
      if (![1, 2].includes(parsedStatus)) {
        errors.status = 'Status must be either 1 (Active) or 2 (Inactive).';
      }
    }

    if (Object.keys(errors).length > 0) {
      return ApiResponse.error(res, 'Validation failed. Please check the fields.', errors, 400);
    }

    // Check for duplicate category name within this branch/school
    const existing = await CertificateModel.getCategoryByName(category_name.trim(), schoolId, null, branchId);
    if (existing) {
      return ApiResponse.error(res, 'A certificate category with this name already exists in this branch.', {
        category_name: 'A category with this name already exists in this branch.',
      }, 409);
    }

    const insertId = await CertificateModel.createCategory({
      school_id: schoolId,
      branch_id: branchId,
      category_name: category_name.trim(),
      sort_order: parsedSortOrder,
      status: parsedStatus,
      created_by: userId,
    });

    return ApiResponse.success(res, 'Certificate category created successfully.', { id: insertId }, 201);
  } catch (err) {
    console.error('Error in createCategory:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.updateCategory = async (req, res) => {
  try {
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const callerBranchId = scope.isSuperAdmin ? null : scope.branchId;
    const userId = getUserId(req);
    const { id } = req.params;
    const { category_name, sort_order, status } = req.body;

    const existingCategory = await CertificateModel.getCategoryById(id, schoolId, null);
    if (!existingCategory) {
      return ApiResponse.error(res, 'Certificate category not found.', null, 404);
    }
    if (!scope.isSuperAdmin && (!existingCategory.branch_id || Number(existingCategory.branch_id) !== Number(scope.branchId))) {
      return ApiResponse.error(
        res,
        !existingCategory.branch_id
          ? 'Only Super Admins can modify school-wide certificate categories.'
          : 'You do not have permission to modify a certificate category from another branch.',
        null,
        403
      );
    }

    let targetBranchId = undefined;
    if (scope.isSuperAdmin) {
      const rawBodyBranch = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
      if (rawBodyBranch !== undefined) {
        const parsed = DataScope.parseBranchId(rawBodyBranch);
        targetBranchId = parsed ? await scope.resolveBranchForCreate(parsed) : null;
      }
    }

    const errors = {};

    let cleanName = undefined;
    if (category_name !== undefined) {
      if (!category_name || typeof category_name !== 'string' || !category_name.trim()) {
        errors.category_name = 'Category name cannot be empty.';
      } else if (category_name.trim().length < 2) {
        errors.category_name = 'Category name must be at least 2 characters long.';
      } else if (category_name.trim().length > 100) {
        errors.category_name = 'Category name cannot exceed 100 characters.';
      } else {
        cleanName = category_name.trim();
        const effectiveBranchId = targetBranchId !== undefined ? targetBranchId : existingCategory.branch_id;
        const duplicate = await CertificateModel.getCategoryByName(cleanName, schoolId, id, effectiveBranchId);
        if (duplicate) {
          errors.category_name = 'A category with this name already exists in this branch.';
        }
      }
    }

    let parsedSortOrder = undefined;
    if (sort_order !== undefined && sort_order !== null && sort_order !== '') {
      parsedSortOrder = Number(sort_order);
      if (isNaN(parsedSortOrder) || !Number.isInteger(parsedSortOrder) || parsedSortOrder < 0) {
        errors.sort_order = 'Sort order must be a valid non-negative whole number.';
      }
    }

    let parsedStatus = undefined;
    if (status !== undefined && status !== null && status !== '') {
      parsedStatus = Number(status);
      if (![1, 2].includes(parsedStatus)) {
        errors.status = 'Status must be either 1 (Active) or 2 (Inactive).';
      }
    }

    if (Object.keys(errors).length > 0) {
      return ApiResponse.error(res, 'Validation failed. Please check the fields.', errors, 400);
    }

    const success = await CertificateModel.updateCategory(id, schoolId, {
      category_name: cleanName,
      sort_order: parsedSortOrder,
      status: parsedStatus,
      branch_id: targetBranchId,
      modify_by: userId,
    }, callerBranchId);

    if (!success) {
      return ApiResponse.error(res, 'Category not found or no changes made.', null, 404);
    }

    return ApiResponse.success(res, 'Certificate category updated successfully.');
  } catch (err) {
    console.error('Error in updateCategory:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.deleteCategory = async (req, res) => {
  try {
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const callerBranchId = scope.isSuperAdmin ? null : scope.branchId;
    const { id } = req.params;

    const existing = await CertificateModel.getCategoryById(id, schoolId, null);
    if (!existing) {
      return ApiResponse.error(res, 'Category not found', null, 404);
    }
    if (!scope.isSuperAdmin && (!existing.branch_id || Number(existing.branch_id) !== Number(scope.branchId))) {
      return ApiResponse.error(
        res,
        !existing.branch_id
          ? 'Only Super Admins can delete school-wide certificate categories.'
          : 'You do not have permission to delete a certificate category from another branch.',
        null,
        403
      );
    }

    const success = await CertificateModel.deleteCategory(id, schoolId, callerBranchId);
    if (!success) {
      return ApiResponse.error(res, 'Category not found', null, 404);
    }
    return ApiResponse.success(res, 'Certificate category deleted successfully');
  } catch (err) {
    console.error('Error in deleteCategory:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

// ================= TEMPLATES =================
exports.getAllTemplates = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { categoryId, search, status } = req.query;
    const templates = await CertificateModel.getAllTemplates(schoolId, { categoryId, search, status, branchId });
    return ApiResponse.success(res, 'Certificate templates retrieved successfully', templates);
  } catch (err) {
    console.error('Error in getAllTemplates:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.getTemplateById = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { id } = req.params;
    const template = await CertificateModel.getTemplateById(id, schoolId, branchId);
    if (!template) {
      return ApiResponse.error(res, 'Template not found', null, 404);
    }
    return ApiResponse.success(res, 'Template retrieved successfully', template);
  } catch (err) {
    console.error('Error in getTemplateById:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.createTemplate = async (req, res) => {
  try {
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const userId = getUserId(req);
    let branchId;
    if (scope.isSuperAdmin) {
      const rawBodyBranch = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
      if (rawBodyBranch !== undefined) {
        const parsed = DataScope.parseBranchId(rawBodyBranch);
        branchId = parsed ? await scope.resolveBranchForCreate(parsed) : null;
      } else {
        branchId = scope.branchId;
      }
    } else {
      branchId = await scope.resolveBranchForCreate();
    }
    const {
      certificate_category,
      template_name,
      certificate_heading,
      short_description,
      description,
      border,
      certified_by,
      status,
    } = req.body;

    if (!template_name || !template_name.trim()) {
      return ApiResponse.error(res, 'Template name is required', null, 400);
    }
    if (!certificate_category) {
      return ApiResponse.error(res, 'Certificate category is required', null, 400);
    }
    if (!description || !description.trim()) {
      return ApiResponse.error(res, 'Certificate content/description is required', null, 400);
    }

    // Verify category belongs to school (and branch when scoped)
    const cat = await CertificateModel.getCategoryById(certificate_category, schoolId, scope.isSuperAdmin ? null : scope.branchId);
    if (!cat) {
      return ApiResponse.error(res, 'Selected certificate category not found in your branch or school.', null, 404);
    }

    const insertId = await CertificateModel.createTemplate({
      school_id: schoolId,
      branch_id: branchId,
      certificate_category: Number(certificate_category),
      template_name: template_name.trim(),
      certificate_heading: certificate_heading ? certificate_heading.trim() : '',
      short_description: short_description || '',
      description: description.trim(),
      border: border !== undefined ? String(border) : '1',
      certified_by: certified_by ? certified_by.trim() : 'Principal',
      status: status !== undefined ? Number(status) : 1,
      created_by: userId,
    });

    return ApiResponse.success(res, 'Certificate template created successfully', { id: insertId }, 201);
  } catch (err) {
    console.error('Error in createTemplate:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.updateTemplate = async (req, res) => {
  try {
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const callerBranchId = scope.isSuperAdmin ? null : scope.branchId;
    const userId = getUserId(req);
    const { id } = req.params;
    const {
      certificate_category,
      template_name,
      certificate_heading,
      short_description,
      description,
      border,
      certified_by,
      status,
    } = req.body;

    const existing = await CertificateModel.getTemplateById(id, schoolId, null);
    if (!existing) {
      return ApiResponse.error(res, 'Template not found', null, 404);
    }
    if (!scope.isSuperAdmin && (!existing.branch_id || Number(existing.branch_id) !== Number(scope.branchId))) {
      return ApiResponse.error(
        res,
        !existing.branch_id
          ? 'Only Super Admins can modify school-wide certificate templates.'
          : 'You do not have permission to modify a certificate template from another branch.',
        null,
        403
      );
    }

    let targetBranchId = undefined;
    if (scope.isSuperAdmin) {
      const rawBodyBranch = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
      if (rawBodyBranch !== undefined) {
        const parsed = DataScope.parseBranchId(rawBodyBranch);
        targetBranchId = parsed ? await scope.resolveBranchForCreate(parsed) : null;
      }
    }

    if (certificate_category !== undefined) {
      const cat = await CertificateModel.getCategoryById(certificate_category, schoolId, scope.isSuperAdmin ? null : scope.branchId);
      if (!cat) {
        return ApiResponse.error(res, 'Selected certificate category not found in your branch or school.', null, 404);
      }
    }

    const success = await CertificateModel.updateTemplate(id, schoolId, {
      certificate_category: certificate_category !== undefined ? Number(certificate_category) : undefined,
      template_name: template_name ? template_name.trim() : undefined,
      certificate_heading: certificate_heading !== undefined ? certificate_heading.trim() : undefined,
      short_description: short_description !== undefined ? short_description : undefined,
      description: description !== undefined ? description.trim() : undefined,
      border: border !== undefined ? String(border) : undefined,
      certified_by: certified_by !== undefined ? certified_by.trim() : undefined,
      status: status !== undefined ? Number(status) : undefined,
      branch_id: targetBranchId,
      modify_by: userId,
    }, callerBranchId);

    if (!success) {
      return ApiResponse.error(res, 'Template not found or not modified', null, 404);
    }

    return ApiResponse.success(res, 'Certificate template updated successfully');
  } catch (err) {
    console.error('Error in updateTemplate:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.deleteTemplate = async (req, res) => {
  try {
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const callerBranchId = scope.isSuperAdmin ? null : scope.branchId;
    const { id } = req.params;

    const existing = await CertificateModel.getTemplateById(id, schoolId, null);
    if (!existing) {
      return ApiResponse.error(res, 'Template not found', null, 404);
    }
    if (!scope.isSuperAdmin && (!existing.branch_id || Number(existing.branch_id) !== Number(scope.branchId))) {
      return ApiResponse.error(
        res,
        !existing.branch_id
          ? 'Only Super Admins can delete school-wide certificate templates.'
          : 'You do not have permission to delete a certificate template from another branch.',
        null,
        403
      );
    }

    const success = await CertificateModel.deleteTemplate(id, schoolId, callerBranchId);
    if (!success) {
      return ApiResponse.error(res, 'Template not found', null, 404);
    }
    return ApiResponse.success(res, 'Certificate template deleted successfully');
  } catch (err) {
    console.error('Error in deleteTemplate:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

// Helper to sanitize border object so internal server disk paths are NEVER exposed to clients
const formatBorderResponse = (border) => {
  if (!border) return null;
  return {
    id: border.id,
    school_id: border.school_id,
    branch_id: border.branch_id,
    title: `Border #${border.id}`,
    image_url: `/api/v1/admin/certificates/borders/${border.id}/preview`,
    image: `/api/v1/admin/certificates/borders/${border.id}/preview`,
    status: border.status,
    created_on: border.created_on,
  };
};

const isSafeDefaultBorderPath = (rawPath) => {
  if (!rawPath || typeof rawPath !== 'string') return false;
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('..')) return false;
  return /^(?:upload\/)?template\/(?:certificate_0[1-9]|default[-_a-z0-9]*)\.(?:jpe?g|png|webp)$/i.test(normalized);
};

// ================= BORDERS =================
exports.getBorderPreview = async (req, res) => {
  try {
    const CloudStorageService = require('../services/cloudStorage.service');
    const rawSchoolId = req.user?.schoolId || req.user?.school_id;
    const isPlatformAdmin = Boolean(
      req.user?.portalType === 'SaaSAdminPortal' || Number(rawSchoolId) === 0
    );
    const scope = isPlatformAdmin ? { schoolId: 0, branchId: null } : DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const { id } = req.params;

    const border = await CertificateModel.getBorderById(id, schoolId, isPlatformAdmin, scope.branchId);
    if (!border || !border.image) {
      return ApiResponse.error(res, 'Certificate border not found.', null, 404);
    }

    const cleanPath = String(border.image).trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanPath || cleanPath.includes('..')) {
      return ApiResponse.error(res, 'Invalid border image path.', null, 400);
    }

    if (!isPlatformAdmin && Number(schoolId) > 0) {
      const schoolMatch = cleanPath.match(/^upload\/schools\/(\d+)\//i);
      if (schoolMatch && Number(schoolMatch[1]) !== Number(schoolId)) {
        return ApiResponse.error(res, 'Access denied to this certificate border.', null, 403);
      }
    }

    // 1. Stream directly from Backblaze B2 Cloud Storage
    try {
      const { stream, contentType, contentLength, etag, lastModified, ledgerRecord } =
        await CloudStorageService.getObjectStream(cleanPath);

      if (
        !isPlatformAdmin &&
        Number(schoolId) > 0 &&
        ledgerRecord?.school_id &&
        Number(ledgerRecord.school_id) !== Number(schoolId)
      ) {
        if (stream && typeof stream.destroy === 'function') stream.destroy();
        return ApiResponse.error(res, 'Access denied to this certificate border.', null, 403);
      }

      res.setHeader('Content-Type', contentType || 'image/jpeg');
      if (contentLength !== undefined && contentLength !== null) {
        res.setHeader('Content-Length', String(contentLength));
      }
      if (etag) res.setHeader('ETag', etag);
      if (lastModified instanceof Date) {
        res.setHeader('Last-Modified', lastModified.toUTCString());
      }
      res.setHeader('Cache-Control', 'private, no-transform, max-age=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      stream.on('error', () => {
        if (!res.headersSent) {
          ApiResponse.error(res, 'Error streaming border preview.', null, 500);
        } else {
          res.end();
        }
      });

      return stream.pipe(res);
    } catch (_) {
      // 2. Containment-checked local fallback strictly inside ../public for built-in default templates
      const publicRoot = path.resolve(__dirname, '../public');
      const filePath = path.resolve(publicRoot, cleanPath);
      if (!filePath.startsWith(publicRoot + path.sep) || !fs.existsSync(filePath)) {
        return ApiResponse.error(res, 'Border image file not found in cloud storage.', null, 404);
      }

      res.setHeader('Cache-Control', 'private, no-transform, max-age=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.sendFile(filePath);
    }
  } catch (err) {
    console.error('Error in getBorderPreview:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.getAllBorders = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { search, status, page, limit } = req.query;
    const result = await CertificateModel.getAllBorders(schoolId, { search, status, page, limit, branchId });

    if (result && Array.isArray(result.borders)) {
      return ApiResponse.success(res, 'Certificate borders retrieved successfully', {
        ...result,
        borders: result.borders.map(formatBorderResponse),
      });
    }

    if (Array.isArray(result)) {
      return ApiResponse.success(res, 'Certificate borders retrieved successfully', result.map(formatBorderResponse));
    }

    return ApiResponse.success(res, 'Certificate borders retrieved successfully', result);
  } catch (err) {
    console.error('Error in getAllBorders:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.getBorderById = async (req, res) => {
  try {
    const rawSchoolId = req.user?.schoolId || req.user?.school_id;
    const isPlatformAdmin = Boolean(
      req.user?.portalType === 'SaaSAdminPortal' || Number(rawSchoolId) === 0
    );
    const scope = isPlatformAdmin ? { schoolId: 0, branchId: null } : DataScope.getDataScope(req);
    const { id } = req.params;

    const border = await CertificateModel.getBorderById(id, scope.schoolId, isPlatformAdmin, scope.branchId);
    if (!border) {
      return ApiResponse.error(res, 'Certificate border not found', null, 404);
    }
    return ApiResponse.success(res, 'Certificate border retrieved successfully', formatBorderResponse(border));
  } catch (err) {
    console.error('Error in getBorderById:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.createBorder = async (req, res) => {
  try {
    const CloudStorageService = require('../services/cloudStorage.service');
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    // Multer runs after authMiddleware: lock branchId strictly for non-SuperAdmins
    let targetBranchId;
    if (scope.isSuperAdmin) {
      const rawBodyBranch = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
      if (rawBodyBranch !== undefined) {
        const parsed = DataScope.parseBranchId(rawBodyBranch);
        targetBranchId = parsed ? await scope.resolveBranchForCreate(parsed) : null;
      } else {
        targetBranchId = scope.branchId;
      }
    } else {
      targetBranchId = await scope.resolveBranchForCreate();
    }

    let imagePath = '';
    const status = req.body.status !== undefined && req.body.status !== null ? Number(req.body.status) : 1;

    if (req.file && req.file.buffer) {
      // Strict A4 Portrait Dimension Validation on Server
      const buffer = req.file.buffer;
      const dims = getJpegDimensions(buffer);

      if (!dims || !dims.width || !dims.height) {
        return ApiResponse.error(res, 'Invalid JPEG image or corrupted header.', null, 400);
      }

      const { width, height } = dims;
      const ratio = width / height;

      // 1. Must be Portrait orientation (Height > Width)
      if (height <= width) {
        return ApiResponse.error(
          res,
          `Strict A4 Portrait requirement: Image must be in Portrait orientation (Height > Width). Uploaded image is ${width} × ${height} px.`,
          null,
          400
        );
      }

      // 2. Minimum resolution check for clear printing
      if (height < 1000 || width < 700) {
        return ApiResponse.error(
          res,
          `Image resolution too low (${width} × ${height} px)! Minimum required is 794 × 1123 px (Standard A4 Portrait is 2480 × 3508 px or 1240 × 1754 px).`,
          null,
          400
        );
      }

      // 3. Strict A4 Portrait Aspect Ratio (210/297 ≈ 0.70707)
      if (Math.abs(ratio - (210 / 297)) > 0.05) {
        return ApiResponse.error(
          res,
          `Dimension mismatch! Image must strictly follow A4 Portrait proportions (Aspect ratio 0.707 : 1, e.g. 2480 × 3508 px, 1240 × 1754 px, or 794 × 1123 px). Uploaded image is ${width} × ${height} px (Ratio: ${ratio.toFixed(2)} : 1).`,
          null,
          400
        );
      }

      const uploaded = await CloudStorageService.uploadMulterFile(req, req.file, {
        folder: 'template',
        prefix: 'border',
        schoolId,
        branchId: targetBranchId,
      });
      imagePath = uploaded.file_path;
    } else if (req.body.image && isSafeDefaultBorderPath(req.body.image)) {
      imagePath = req.body.image.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    } else {
      return ApiResponse.error(res, 'Valid A4 Portrait border image file (.jpg/.jpeg) is required.', null, 400);
    }

    const insertId = await CertificateModel.createBorder({
      school_id: schoolId,
      branch_id: targetBranchId,
      image: imagePath,
      status: status,
    });

    const newBorder = await CertificateModel.getBorderById(insertId, schoolId, false, scope.branchId);

    return ApiResponse.success(res, 'A4 Portrait Certificate border uploaded successfully', formatBorderResponse(newBorder), 201);
  } catch (err) {
    console.error('Error in createBorder:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.updateBorder = async (req, res) => {
  try {
    const CloudStorageService = require('../services/cloudStorage.service');
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const callerBranchId = scope.isSuperAdmin ? null : scope.branchId;
    const { id } = req.params;
    let imagePath = undefined;
    let uploadedNewPath = null;
    let status = req.body.status !== undefined && req.body.status !== null ? Number(req.body.status) : undefined;

    const existing = await CertificateModel.getBorderById(id, schoolId, false, null);
    if (!existing) {
      return ApiResponse.error(res, 'Border not found', null, 404);
    }
    if (!scope.isSuperAdmin && (!existing.branch_id || Number(existing.branch_id) !== Number(scope.branchId))) {
      return ApiResponse.error(
        res,
        !existing.branch_id
          ? 'Only Super Admins can modify school-wide certificate borders.'
          : 'You do not have permission to modify a certificate border from another branch.',
        null,
        403
      );
    }

    if (req.file && req.file.buffer) {
      // Strict A4 Portrait Dimension Validation on Server
      const buffer = req.file.buffer;
      const dims = getJpegDimensions(buffer);

      if (!dims || !dims.width || !dims.height) {
        return ApiResponse.error(res, 'Invalid JPEG image or corrupted header.', null, 400);
      }

      const { width, height } = dims;
      const ratio = width / height;

      if (height <= width) {
        return ApiResponse.error(
          res,
          `Strict A4 Portrait requirement: Image must be in Portrait orientation (Height > Width). Uploaded image is ${width} × ${height} px.`,
          null,
          400
        );
      }

      if (height < 1000 || width < 700) {
        return ApiResponse.error(
          res,
          `Image resolution too low (${width} × ${height} px)! Minimum required is 794 × 1123 px (Standard A4 Portrait is 2480 × 3508 px or 1240 × 1754 px).`,
          null,
          400
        );
      }

      if (Math.abs(ratio - (210 / 297)) > 0.05) {
        return ApiResponse.error(
          res,
          `Dimension mismatch! Image must strictly follow A4 Portrait proportions (Aspect ratio 0.707 : 1, e.g. 2480 × 3508 px, 1240 × 1754 px, or 794 × 1123 px). Uploaded image is ${width} × ${height} px (Ratio: ${ratio.toFixed(2)} : 1).`,
          null,
          400
        );
      }

      const uploaded = await CloudStorageService.uploadMulterFile(req, req.file, {
        folder: 'template',
        prefix: 'border',
        schoolId,
        branchId: existing.branch_id || scope.branchId,
      });
      imagePath = uploaded.file_path;
      uploadedNewPath = uploaded.file_path;
    } else if (req.body.image) {
      const candidateImg = String(req.body.image).trim();
      if (candidateImg === existing.image) {
        imagePath = existing.image;
      } else if (isSafeDefaultBorderPath(candidateImg)) {
        imagePath = candidateImg.replace(/\\/g, '/').replace(/^\/+/, '');
      } else {
        return ApiResponse.error(res, 'Invalid border image reference. Please upload a valid JPEG border file.', null, 400);
      }
    }

    const success = await CertificateModel.updateBorder(id, schoolId, { image: imagePath, status }, callerBranchId);
    if (!success) {
      if (uploadedNewPath) {
        await CloudStorageService.deleteFile(uploadedNewPath, { schoolId, branchId: existing.branch_id || scope.branchId }).catch(() => {});
      }
      return ApiResponse.error(res, 'Border not found or no changes made', null, 404);
    }

    // Hard delete replaced old file ONLY AFTER verified DB update succeeds
    if (uploadedNewPath && existing.image && existing.image !== uploadedNewPath) {
      await CloudStorageService.deleteFile(existing.image, { schoolId, branchId: existing.branch_id || scope.branchId }).catch(() => {});
    }

    const updated = await CertificateModel.getBorderById(id, schoolId, false, scope.branchId);
    return ApiResponse.success(res, 'Certificate border updated successfully', formatBorderResponse(updated));
  } catch (err) {
    console.error('Error in updateBorder:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.deleteBorder = async (req, res) => {
  try {
    const CloudStorageService = require('../services/cloudStorage.service');
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const callerBranchId = scope.isSuperAdmin ? null : scope.branchId;
    const { id } = req.params;

    // 1. Fetch border details first and enforce strict branch ownership before deleting
    const border = await CertificateModel.getBorderById(id, schoolId, false, null);
    if (!border) {
      return ApiResponse.error(res, 'Border not found', null, 404);
    }
    if (!scope.isSuperAdmin && (!border.branch_id || Number(border.branch_id) !== Number(scope.branchId))) {
      return ApiResponse.error(
        res,
        !border.branch_id
          ? 'Only Super Admins can delete school-wide certificate borders.'
          : 'You do not have permission to delete a certificate border from another branch.',
        null,
        403
      );
    }

    // 2. Hard delete database record with strict branch enforcement
    const success = await CertificateModel.deleteBorder(id, schoolId, callerBranchId);
    if (!success) {
      return ApiResponse.error(res, 'Border not found or delete failed', null, 404);
    }

    // 3. Delete image file from Backblaze B2 & ledger ONLY AFTER DB delete succeeds
    if (border.image) {
      await CloudStorageService.deleteFile(border.image, { schoolId, branchId: border.branch_id || scope.branchId }).catch(() => {});
    }

    return ApiResponse.success(res, 'Certificate border deleted successfully');
  } catch (err) {
    console.error('Error in deleteBorder:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

// ================= ISSUED CERTIFICATES (CERTIFICATE CREATE) =================
exports.getAllIssuedCertificates = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { classId, sectionId, academicYear, studentId, categoryId, templateId, search, page, limit } = req.query;

    const list = await CertificateModel.getAllIssuedCertificates(schoolId, {
      classId,
      sectionId,
      academicYear,
      studentId,
      categoryId,
      templateId,
      search,
      page: page ? parseInt(page, 10) : null,
      limit: limit ? parseInt(limit, 10) : null,
      branchId,
    });

    return ApiResponse.success(res, 'Issued certificates retrieved successfully', list);
  } catch (err) {
    console.error('Error in getAllIssuedCertificates:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.getIssuedCertificateById = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { id } = req.params;
    const cert = await CertificateModel.getIssuedCertificateById(id, schoolId, branchId);
    if (!cert) {
      return ApiResponse.error(res, 'Certificate not found', null, 404);
    }
    return ApiResponse.success(res, 'Certificate retrieved successfully', cert);
  } catch (err) {
    console.error('Error in getIssuedCertificateById:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

// Helper to format date string to DD/MM/YYYY
const formatCertificateDate = (dateVal) => {
  if (!dateVal) return '';
  const d = new Date(dateVal);
  if (isNaN(d.getTime())) return String(dateVal);
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = d.getFullYear();
  return `${day}/${month}/${year}`;
};

// Helper to fetch full student details for certificate placeholder binding (branch-scoped)
const fetchStudentForCertificateBinding = async (studentId, schoolId, branchId = null) => {
  const cleanBranchId = DataScope.parseBranchId(branchId);
  let sql = `SELECT s.*,
            COALESCE(scl.roll_number, s.roll_number) AS roll_number,
            COALESCE(scl.class_id, s.class) AS class_id,
            COALESCE(scl.section_id, s.section) AS section_id,
            COALESCE(scl.academic_year, s.academic_year) AS academic_year,
            cm.class_name,
            sec.section_name,
            ay.academic_year AS academic_year_name,
            TRIM(CONCAT(COALESCE(p.first_name, ''), ' ', COALESCE(p.last_name, ''))) AS guardian_name,
            stu_city.name AS city,
            stu_state.state AS state,
            stu_country.name AS country,
            sch_city.name AS school_city
     FROM student_master s
     LEFT JOIN student_class scl ON s.id = scl.student_id AND scl.status = 1
     LEFT JOIN class_master cm ON COALESCE(scl.class_id, s.class) = cm.id
     LEFT JOIN section_master sec ON COALESCE(scl.section_id, s.section) = sec.id
     LEFT JOIN academic_year_master ay ON COALESCE(scl.academic_year, s.academic_year) = ay.id
     LEFT JOIN student_to_parent stp ON s.id = stp.student_id
     LEFT JOIN parent_info p ON p.id = COALESCE(stp.father_id, stp.guardian_id)
     LEFT JOIN student_address sa ON sa.id = (
       SELECT sa2.id
       FROM student_address sa2
       WHERE sa2.student_id = s.id
       ORDER BY (sa2.address_type = 1) DESC, sa2.id DESC
       LIMIT 1
     )
     LEFT JOIN cities stu_city ON sa.city = stu_city.id
     LEFT JOIN states stu_state ON sa.state = stu_state.id_state
     LEFT JOIN countries stu_country ON sa.country = stu_country.id
     LEFT JOIN school_master sch ON s.school_id = sch.id
     LEFT JOIN cities sch_city ON sch.city = sch_city.id
     WHERE s.id = ? AND s.school_id = ? AND s.status != 4`;
  const params = [studentId, schoolId];
  if (cleanBranchId) {
    sql += ` AND s.branch_id = ?`;
    params.push(cleanBranchId);
  }
  sql += ` LIMIT 1`;
  const [studentRows] = await pool.query(sql, params);
  return studentRows[0] || null;
};

// Helper to replace template placeholder tags while preserving HTML & formatting
const replaceCertificatePlaceholders = (templateText, student, extra = {}) => {
  if (!templateText) return '';
  const fullName = `${student.first_name || ''} ${student.last_name || ''}`.trim();
  const dob = formatCertificateDate(student.date_of_birth);
  const guardian = (student.guardian_name || student.father_name || '').trim();
  const className = student.class_name || extra.className || '';
  const sectionName = student.section_name || extra.sectionName || '';
  const rollNo =
    student.roll_number !== undefined && student.roll_number !== null
      ? String(student.roll_number)
      : extra.rollNumber || '';
  const admissionNo = student.admission_number || '';
  const admissionDate = formatCertificateDate(student.admission_date);
  const academicYear = student.academic_year_name || extra.academicYear || '';
  const currentDate = formatCertificateDate(extra.date || '');
  const leavingDate = formatCertificateDate(student.leaving_date || extra.leavingDate || extra.date || '');
  const city = student.city || '';
  const state = student.state || '';
  const country = student.country || '';
  const place = student.school_city || student.city || '';

  return String(templateText)
    .replace(/\r\n/g, '\n')
    .replace(/\{\{\s*(?:student_)?name\s*\}\}/gi, fullName)
    .replace(/\{\{\s*(?:guardian|father)_name\s*\}\}/gi, guardian)
    .replace(/\{\{\s*(?:date_of_birth|dob)\s*\}\}/gi, dob)
    .replace(/\{\{\s*class(?:_name)?\s*\}\}/gi, className)
    .replace(/\{\{\s*section(?:_name)?\s*\}\}/gi, sectionName)
    .replace(/\{\{\s*roll_(?:number|no)\s*\}\}/gi, rollNo)
    .replace(/\{\{\s*admission_(?:number|no)\s*\}\}/gi, admissionNo)
    .replace(/\{\{\s*admission_date\s*\}\}/gi, admissionDate)
    .replace(/\{\{\s*leaving_date\s*\}\}/gi, leavingDate)
    .replace(/\{\{\s*academic_year\s*\}\}/gi, academicYear)
    .replace(/\{\{\s*(?:issue_)?date\s*\}\}/gi, currentDate)
    .replace(/\{\{\s*city\s*\}\}/gi, city)
    .replace(/\{\{\s*state\s*\}\}/gi, state)
    .replace(/\{\{\s*country\s*\}\}/gi, country)
    .replace(/\{\{\s*place\s*\}\}/gi, place);
};

exports.populateTemplate = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { templateId, studentId, date } = req.body;

    if (!templateId || !studentId) {
      return ApiResponse.error(res, 'templateId and studentId are required', null, 400);
    }

    const template = await CertificateModel.getTemplateById(templateId, schoolId, branchId);
    if (!template) {
      return ApiResponse.error(res, 'Template not found', null, 404);
    }

    const student = await fetchStudentForCertificateBinding(studentId, schoolId, branchId);
    if (!student) {
      return ApiResponse.error(res, 'Student not found in your branch or school', null, 404);
    }

    const populated = replaceCertificatePlaceholders(template.description, student, { date });

    return ApiResponse.success(res, 'Template populated successfully', {
      template,
      student,
      populatedDescription: populated,
    });
  } catch (err) {
    console.error('Error in populateTemplate:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.createIssuedCertificate = async (req, res) => {
  try {
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const branchId = scope.branchId;
    const userId = getUserId(req);
    const {
      certificate_category_id,
      certificate_template_id,
      student_id,
      certificate_date,
      certificate_description,
      status,
    } = req.body;

    if (!certificate_category_id || !certificate_template_id || !student_id) {
      return ApiResponse.error(
        res,
        'certificate_category_id, certificate_template_id, and student_id are required',
        null,
        400
      );
    }

    // Strictly verify category, template, and student belong to caller's school & branch
    const category = await CertificateModel.getCategoryById(certificate_category_id, schoolId, branchId);
    if (!category) {
      return ApiResponse.error(res, 'Certificate category not found in your branch or school.', null, 404);
    }

    const template = await CertificateModel.getTemplateById(certificate_template_id, schoolId, branchId);
    if (!template) {
      return ApiResponse.error(res, 'Certificate template not found in your branch or school.', null, 404);
    }

    const student = await fetchStudentForCertificateBinding(student_id, schoolId, branchId);
    if (!student) {
      return ApiResponse.error(res, 'Student not found in your branch or school.', null, 404);
    }

    // Inventory & Library No-Dues Clearance check when issuing a Transfer Certificate (TC)
    const catName = String(category.category_name || '').trim().toLowerCase();
    const isTransferCertificate = /\btc\b|t\.c\.|transfer|leaving/i.test(catName);

    if (isTransferCertificate) {
      try {
        const InventoryIssueModel = require('../models/inventoryIssue.model');
        const noDues = await InventoryIssueModel.checkNoDues(
          schoolId,
          {
            recipientType: 'STUDENT',
            recipientId: student_id,
          },
          studentData.branch_id || scope.branchId
        );
        if (noDues?.blockCertificateGeneration) {
          return ApiResponse.error(
            res,
            `Transfer Certificate blocked by Inventory No-Dues Policy: Student has ${noDues.unreturnedAssetsCount} unreturned asset(s) and ${noDues.unpaidInventoryInvoicesCount} unpaid inventory invoice(s). Please clear inventory dues first.`,
            noDues,
            400
          );
        }
      } catch (invNdErr) {
        console.warn('[Certificate Inventory No-Dues Check]:', invNdErr.message);
      }

      // Library No-Dues check fails CLOSED so unreturned books / unpaid fines cannot bypass TC clearance on DB errors
      let libNoDues;
      try {
        const LibraryFineAuditReportModel = require('../models/libraryFineAuditReport.model');
        libNoDues = await LibraryFineAuditReportModel.checkLibraryNoDues(schoolId, {
          memberType: 'STUDENT',
          memberRefId: student_id,
        });
      } catch (libNdErr) {
        console.error('[Certificate Library No-Dues Check Failed]:', libNdErr.message);
        return ApiResponse.error(
          res,
          'Unable to verify Library No-Dues clearance right now. Please try again.',
          null,
          503
        );
      }
      if (libNoDues?.blockCertificateGeneration) {
        return ApiResponse.error(
          res,
          `Transfer Certificate blocked by Library No-Dues Policy: Student has ${libNoDues.unreturnedBooksCount} unreturned library book(s) and ${libNoDues.unpaidFinesCount} unpaid library fine(s) totaling ₹${libNoDues.unpaidFinesTotal}. Please clear library dues first.`,
          libNoDues,
          400
        );
      }
    }

    // Check if certificate in same category is already issued to this student
    const [existingRows] = await pool.query(
      `SELECT id FROM student_certificate 
       WHERE school_id = ? AND student_id = ? AND certificate_category_id = ? AND status != 4`,
      [schoolId, student_id, certificate_category_id]
    );

    if (existingRows && existingRows.length > 0) {
      return ApiResponse.error(
        res,
        'A certificate for this category has already been issued to the student.',
        null,
        400
      );
    }

    let finalDesc = certificate_description;
    if (!finalDesc || !finalDesc.trim()) {
      // Auto populate from template if description not passed
      finalDesc = replaceCertificatePlaceholders(template?.description || '', student, {
        date: certificate_date,
      });
    }

    const resolvedBranchId = DataScope.parseBranchId(student.branch_id) || branchId;

    const insertId = await CertificateModel.createIssuedCertificate({
      school_id: schoolId,
      branch_id: resolvedBranchId,
      certificate_category_id: Number(certificate_category_id),
      certificate_template_id: Number(certificate_template_id),
      student_id: Number(student_id),
      certificate_date: certificate_date || new Date().toISOString().split('T')[0],
      certificate_description: finalDesc,
      status: status !== undefined ? Number(status) : 1,
      created_by: userId,
    });

    return ApiResponse.success(res, 'Certificate issued successfully', { id: insertId }, 201);
  } catch (err) {
    console.error('Error in createIssuedCertificate:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.deleteIssuedCertificate = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { id } = req.params;
    const success = await CertificateModel.deleteIssuedCertificate(id, schoolId, branchId);
    if (!success) {
      return ApiResponse.error(res, 'Issued certificate not found', null, 404);
    }
    return ApiResponse.success(res, 'Certificate deleted successfully');
  } catch (err) {
    console.error('Error in deleteIssuedCertificate:', err);
    return ApiResponse.error(res, err.message || 'Internal server error', null, err.statusCode || 500);
  }
};

exports.downloadIssuedCertificate = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { id } = req.params;

    const cert = await CertificateModel.getIssuedCertificateById(id, schoolId, branchId);
    if (!cert) {
      return ApiResponse.error(res, 'Certificate not found', null, 404);
    }

    const allBorders = await CertificateModel.getAllBorders(schoolId, { branchId });
    const borderMap = {};
    if (Array.isArray(allBorders)) {
      for (const b of allBorders) {
        borderMap[String(b.id)] = b.image;
      }
    }

    const borderImg = borderMap[String(cert.certificate_border_id)] || borderMap[String(cert.border)] || null;
    const certWithBorder = {
      ...cert,
      borderImg,
    };

    const [schoolLogoUri, borderImageUri] = await Promise.all([
      toBase64DataUri(certWithBorder.school_logo, schoolId),
      toBase64DataUri(certWithBorder.borderImg || certWithBorder.border, schoolId),
    ]);
    return ApiResponse.success(res, 'Certificate data retrieved successfully', {
      ...certWithBorder,
      school_logo_data_uri: schoolLogoUri,
      border_image_data_uri: borderImageUri,
    });
  } catch (err) {
    console.error('Error in downloadIssuedCertificate:', err);
    return ApiResponse.error(res, 'Failed to generate certificate PDF', null, 500);
  }
};

exports.downloadBulkIssuedCertificates = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { ids, categoryId, classId, sectionId } = req.body || {};

    let certList = [];
    if (Array.isArray(ids) && ids.length > 0) {
      const certPromises = ids.map((id) => CertificateModel.getIssuedCertificateById(id, schoolId, branchId));
      const results = await Promise.all(certPromises);
      certList = results.filter(Boolean);
    } else {
      const rawList = await CertificateModel.getAllIssuedCertificates(schoolId, {
        categoryId,
        classId,
        sectionId,
        branchId,
      });
      certList = Array.isArray(rawList?.data) ? rawList.data : Array.isArray(rawList) ? rawList : [];
    }

    if (!certList || certList.length === 0) {
      return ApiResponse.error(res, 'No certificates found for export', null, 404);
    }

    // Fetch school information if not already joined
    const [schoolRows] = await pool.query(
      `SELECT sch.school_name, sch.school_code, sch.address as school_address, sch.email as school_email, 
              sch.phone_number as school_phone, sch.school_logo, sch.affiliation_board,
              sch_city.name AS school_city
       FROM school_master sch
       LEFT JOIN cities sch_city ON sch.city = sch_city.id
       WHERE sch.id = ?`,
      [schoolId]
    );
    const schoolInfo = schoolRows[0] || {};

    const allBorders = await CertificateModel.getAllBorders(schoolId, { branchId });
    const borderMap = {};
    if (Array.isArray(allBorders)) {
      for (const b of allBorders) {
        borderMap[String(b.id)] = b.image;
      }
    }

    const certsWithBorders = certList.map((cert) => ({
      ...schoolInfo,
      ...cert,
      borderImg: borderMap[String(cert.certificate_border_id)] || borderMap[String(cert.border)] || null,
    }));

    const enriched = await Promise.all(
      certsWithBorders.map(async (c) => {
        const [schoolLogoUri, borderImageUri] = await Promise.all([
          toBase64DataUri(c.school_logo, schoolId),
          toBase64DataUri(c.borderImg || c.border, schoolId),
        ]);
        return {
          ...c,
          school_logo_data_uri: schoolLogoUri,
          border_image_data_uri: borderImageUri,
        };
      })
    );
    return ApiResponse.success(res, 'Bulk certificates data retrieved successfully', enriched);
  } catch (err) {
    console.error('Error in downloadBulkIssuedCertificates:', err);
    return ApiResponse.error(res, 'Failed to generate bulk certificate PDF', null, 500);
  }
};

