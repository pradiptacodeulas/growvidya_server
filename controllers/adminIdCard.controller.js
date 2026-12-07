const AdminIdCardModel = require('../models/adminIdCard.model');
const ApiResponse = require('../utils/api.response');
const { toBase64DataUri, generateQrDataUri } = require('../utils/pdfAsset.util');

class AdminIdCardController {
  /**
   * Generates and streams ID card PDF (Single or Batch)
   */
  static async downloadIdCardPdf(req, res, next) {
    try {
      const schoolId = req.user?.schoolId || req.user?.school_id;
      const params = { ...req.query, ...req.body, ...req.params };

      let type = String(params.type || 'student').toLowerCase().trim();
      if (type.includes('teacher') || type === '2') {
        type = 'teacher';
      } else if (type.includes('staff') || type === '3') {
        type = 'staff';
      } else {
        type = 'student';
      }

      // Parse candidate IDs
      let parsedIds = [];
      const singleId = params.candidateId || params.id || params.studentId || params.teacherId || params.staffId;
      const arrayIds = params.candidateIds || params.studentIds || params.teacherIds || params.staffIds;

      if (singleId) {
        parsedIds = [parseInt(singleId, 10)];
      } else if (Array.isArray(arrayIds)) {
        parsedIds = arrayIds.map((id) => parseInt(id, 10)).filter(Boolean);
      } else if (typeof arrayIds === 'string' && arrayIds.trim()) {
        parsedIds = arrayIds.split(',').map((id) => parseInt(id.trim(), 10)).filter(Boolean);
      }

      let cardData = [];

      const branchId = req.branchId || params.branch_id || params.branchId || null;

      if (type === 'student') {
        const classId = params.classId || params.class_id ? parseInt(params.classId || params.class_id, 10) : null;
        const sectionId = params.sectionId || params.section_id ? parseInt(params.sectionId || params.section_id, 10) : null;
        const academicYearId = params.academicYearId || params.academic_year_id ? parseInt(params.academicYearId || params.academic_year_id, 10) : null;

        cardData = await AdminIdCardModel.getStudentIdCardData({
          schoolId,
          studentIds: parsedIds,
          classId,
          sectionId,
          academicYearId,
          branchId,
        });
      } else if (type === 'teacher') {
        cardData = await AdminIdCardModel.getTeacherIdCardData({
          schoolId,
          teacherIds: parsedIds,
          branchId,
        });
      } else {
        // Staff
        const roleId = params.roleId || params.role ? parseInt(params.roleId || params.role, 10) : null;
        cardData = await AdminIdCardModel.getStaffIdCardData({
          schoolId,
          staffIds: parsedIds,
          roleId,
          branchId,
        });
      }

      if (!cardData || cardData.length === 0) {
        return ApiResponse.error(
          res,
          `No active ${type} records found to generate ID cards.`,
          null,
          404
        );
      }

      const bgMap = await AdminIdCardModel.getBloodGroupMap().catch(() => ({}));
      const enriched = await Promise.all(
        cardData.map(async (item) => {
          const school = item.school || {};
          const person = item.candidate || item.student || item.teacher || item.staff || {};
          const [schoolLogoUri, photoUri, qrCodeUri] = await Promise.all([
            toBase64DataUri(school.school_logo, schoolId),
            toBase64DataUri(person.picture || person.photo || person.image, schoolId),
            type === 'student'
              ? generateQrDataUri(person.admission_number || person.admission_no)
              : Promise.resolve(''),
          ]);
          const rawBg = person.blood_group ? String(person.blood_group).trim() : '';
          const resolvedBg = rawBg && bgMap[rawBg] ? bgMap[rawBg] : /^\d+$/.test(rawBg) ? '' : rawBg;
          return {
            ...item,
            type,
            school_logo_data_uri: schoolLogoUri,
            photo_data_uri: photoUri,
            qr_code_data_uri: qrCodeUri,
            blood_group_label: resolvedBg || '—',
          };
        })
      );
      return ApiResponse.success(res, 'ID card data retrieved successfully', {
        type,
        items: enriched,
      });
    } catch (error) {
      console.error('ID Card PDF generation error:', error);
      next(error);
    }
  }
}

module.exports = AdminIdCardController;
