const ParentModel = require('../models/parent.model');
const ParentAuthController = require('./parentAuth.controller');
const AnnouncementModel = require('../models/announcement.model');
const ApiResponse = require('../utils/api.response');
const { pool } = require('../config/db.config');
const { isNoticeVisibleToParent } = require('../utils/noticeAudience.util');

class ParentDashboardController {
  static async getDashboardData(req, res, next) {
    try {
      const parentAccountId = Number(req.user.parentAccountId) || null;
      const parentId = Number(req.user.parentId || req.user.userId);
      const tokenPrimaryProfileId = Number(req.user.primaryProfileId) || null;
      const schoolId = Number(req.user?.schoolId);

      // 1. Resolve canonical primary parent identity + accessible cross-school context
      let resolvedAccountId = parentAccountId;
      let fallbackProfile = null;
      if (!resolvedAccountId && parentId) {
        fallbackProfile = await ParentModel.findAuthProfileById(parentId, null);
        resolvedAccountId = Number(fallbackProfile?.parent_account_id || fallbackProfile?.parent_id) || null;
      }

      const accessibleContext = resolvedAccountId
        ? await ParentAuthController._loadAccessibleContext(resolvedAccountId)
        : { accessibleProfiles: [], schools: [], children: fallbackProfile?.children || [] };
      const accessibleProfiles = accessibleContext.accessibleProfiles || [];
      const primarySummary = ParentAuthController._resolvePrimaryProfile(
        accessibleProfiles,
        tokenPrimaryProfileId
      );
      const parent = primarySummary
        ? await ParentModel.findAuthProfileById(primarySummary.id, resolvedAccountId)
        : fallbackProfile || (await ParentModel.findAuthProfileById(parentId, resolvedAccountId));
      if (!parent) {
        return ApiResponse.error(res, 'Parent profile not found.', null, 404);
      }

      const allChildren = accessibleContext.children || parent.children || [];
      const schools = accessibleContext.schools || [];
      const schoolProfile = ParentAuthController._resolveSchoolProfile(
        accessibleProfiles,
        schoolId,
        parent
      );
      const activeSchool = ParentAuthController._resolveActiveSchool(
        schools,
        schoolId,
        schoolProfile
      );
      const parentIdsInSchool = accessibleProfiles
        .filter((p) => Number(p.school_id) === schoolId)
        .map((p) => Number(p.id));
      if (parentIdsInSchool.length === 0 && parentId) {
        parentIdsInSchool.push(parentId);
      }

      // 2. Determine Active Student strictly within the current JWT's schoolId
      const currentSchoolChildren = allChildren.filter((c) => Number(c.school_id) === schoolId);
      const requestedStudentId = req.query.student_id ? Number(req.query.student_id) : Number(req.user.studentId || 0);
      const activeChild =
        currentSchoolChildren.find((c) => Number(c.id) === requestedStudentId) ||
        currentSchoolChildren.find(
          (c) => Number(c.parent_profile_id) === Number(parent.id) && Number(c.status) === 1
        ) ||
        currentSchoolChildren.find((c) => Number(c.status) === 1) ||
        (currentSchoolChildren.length > 0 ? currentSchoolChildren[0] : null);

      if (!activeChild) {
        const parentSummary = ParentAuthController._buildProfileSummary(parent, parent.email, {
          schoolProfile,
          activeSchool,
        });
        return ApiResponse.success(res, 'Parent dashboard loaded with no linked students.', {
          parent: parentSummary,
          schools,
          activeSchool,
          children: allChildren,
          activeChild: null,
          attendance: { total: 0, present: 0, absent: 0, percentage: 0 },
          fees: { totalDue: 0, totalPaid: 0, totalAmount: 0 },
          todayClasses: [],
          notices: [],
          events: [],
          holidays: [],
        });
      }

      // 3. Child's Full Profile
      const fullChild = await ParentModel.getChildFullProfile(activeChild.id, schoolId);
      const childBranchId = fullChild?.branch_id || activeChild?.branch_id || req.branchId || req.user?.branch_id || null;
      const studentClass = Number(activeChild.class_id || fullChild?.class || 0) || null;
      const studentSection = Number(activeChild.section_id || fullChild?.section || 0) || null;

      // 4. Attendance Summary
      const attendanceData = await ParentModel.getChildAttendance(activeChild.id, schoolId);

      // 5. Fee Summary
      const feesData = await ParentModel.getChildFees(activeChild.id, schoolId);

      // 6. Today's Timetable / Classes
      let todayClasses = [];
      try {
        const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        const now = new Date();
        const todayDayName = days[now.getDay()];
        const dayNum = now.getDay() === 0 ? 7 : now.getDay();

        let routineSql = `SELECT 
            r.id,
            r.period_id,
            pm.period_name,
            pm.start_time,
            pm.end_time,
            sub.subject_name,
            CONCAT(t.first_name, ' ', IFNULL(t.last_name, '')) AS teacher_name
          FROM routine r
          LEFT JOIN period_master pm ON r.period_id = pm.id
          LEFT JOIN days_master d ON r.day = d.id
          LEFT JOIN subject_master sub ON r.subject_id = sub.id
          LEFT JOIN teacher_master t ON r.teacher_id = t.id
          WHERE r.class_id = ? AND (r.section_id = ? OR ? IS NULL)
            AND (r.school_id = ? OR ? IS NULL)
            AND (LOWER(d.day_name) = LOWER(?) OR d.id = ? OR r.day = ?)
            AND (r.status != 4 OR r.status IS NULL)`;
        const routineParams = [
          studentClass,
          studentSection,
          studentSection,
          schoolId,
          schoolId,
          todayDayName,
          dayNum,
          dayNum,
        ];
        if (childBranchId) {
          routineSql += ` AND r.branch_id = ?`;
          routineParams.push(Number(childBranchId));
        }
        routineSql += ` ORDER BY pm.start_time ASC, r.id ASC`;

        const [periods] = await pool.query(routineSql, routineParams);
        todayClasses = periods || [];
      } catch (err) {
        console.error('Error fetching child todayClasses:', err.message);
      }

      // 7. Recent Notices & Announcements (Filtered for Parent & Active Child; guarded when childBranchId is missing)
      let notices = [];
      let events = [];
      let holidays = [];
      if (childBranchId) {
        try {
          const allNotices = await AnnouncementModel.getAllNotices(schoolId, childBranchId, true);
          notices = (allNotices || []).filter((n) =>
            isNoticeVisibleToParent(n, {
              parentId,
              parentIds: parentIdsInSchool,
              classId: studentClass,
              sectionId: studentSection,
            })
          );
          const allEvents = await AnnouncementModel.getAllEvents(schoolId, childBranchId);
          events = (allEvents || []).filter((e) => Number(e.status ?? 1) === 1);
          const allHolidays = await AnnouncementModel.getAllHolidays(schoolId, childBranchId);
          holidays = (allHolidays || []).filter((h) => Number(h.status ?? 1) === 1);
        } catch (err) {
          console.error('Error fetching announcements:', err.message);
        }
      }

      const parentSummary = ParentAuthController._buildProfileSummary(parent, parent.email, {
        schoolProfile,
        activeSchool,
        activeChild,
      });

      return ApiResponse.success(res, 'Parent dashboard data loaded successfully.', {
        parent: {
          ...parentSummary,
          branchId: childBranchId || parentSummary.branchId || null,
          branchName: activeChild.branch_name || parentSummary.branchName || null,
        },
        schools,
        activeSchool,
        children: allChildren,
        activeChild: fullChild
          ? {
              ...fullChild,
              school_code: activeChild.school_code || activeSchool.schoolCode || null,
              branch_name: activeChild.branch_name || schoolProfile?.branch_name || null,
              parent_profile_id: activeChild.parent_profile_id || schoolProfile?.id || parent.id,
            }
          : activeChild,
        attendance: attendanceData.summary,
        fees: {
          ...feesData.summary,
          dueFees: feesData.dueFees || [],
          due_this_month: feesData.dueFees || [],
        },
        dueFees: feesData.dueFees || [],
        due_this_month: feesData.dueFees || [],
        student_due_fees: feesData.dueFees || [],
        invoices: feesData.invoices || [],
        paidFees: feesData.paidFees || [],
        bank_details: feesData.bank_details || null,
        todayClasses,
        notices: notices.slice(0, 5),
        events: events.slice(0, 5),
        holidays: holidays.slice(0, 5),
      });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = ParentDashboardController;
