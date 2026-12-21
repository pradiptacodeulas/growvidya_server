const { pool } = require('../config/db.config');
const DataScope = require('../utils/dataScope.util');

class GeneralSettingModel {
  /**
   * Fetches lightweight non-sensitive school branding configuration (active schools only)
   */
  static async getSchoolConfig(schoolId) {
    if (!schoolId) return {};
    const targetId = Number(schoolId);
    const [schools] = await pool.query(
      `SELECT 
        id, 
        school_name AS school_title, 
        school_code, 
        school_logo
       FROM school_master 
       WHERE id = ? AND status = 1
       LIMIT 1`,
      [targetId]
    );

    const school = schools[0];
    if (!school) return {};

    return {
      id: school.id,
      school_title: school.school_title || '',
      school_name: school.school_title || '',
      school_code: school.school_code || '',
      school_logo: school.school_logo || '',
    };
  }

  /**
   * Fetches the general settings / school configuration for the logged in school
   */
  static async getSchoolSettings(schoolId, branchId = null) {
    if (!schoolId) return {};
    const targetId = schoolId;
    const cleanBranchId = DataScope.parseBranchId(branchId);
    const [schools] = await pool.query(
      `SELECT 
        id, 
        school_name AS school_title, 
        school_code, 
        school_logo, 
        qr_code, 
        address, 
        city, 
        state, 
        country, 
        postal_code, 
        phone_number AS phone, 
        email, 
        website, 
        established_year, 
        school_type, 
        affiliation_board, 
        status,
        bank_name,
        account_holder_name,
        account_number,
        ifsc_code,
        branch_name,
        upi_id
       FROM school_master 
       WHERE id = ?`,
      [targetId]
    );

    const school = schools[0] || {};

    // Fetch weekends strictly per-branch when branchId is provided; distinct school-wide for consolidated SuperAdmin view
    let weekendRows = [];
    if (cleanBranchId) {
      const [rows] = await pool.query(
        `SELECT DISTINCT weekends FROM weekends WHERE school_id = ? AND branch_id = ?`,
        [schoolId, cleanBranchId]
      );
      weekendRows = rows;
    } else {
      const [rows] = await pool.query(
        `SELECT DISTINCT weekends FROM weekends WHERE school_id = ?`,
        [schoolId]
      );
      weekendRows = rows;
    }
    const weekends = weekendRows.map((w) => Number(w.weekends));

    // Fetch countries
    const [countries] = await pool.query(
      `SELECT id, name, name AS country, name AS country_name, shortname, phonecode FROM countries WHERE status = 1 OR status IS NULL ORDER BY name ASC`
    );

    // Fetch states if country is set
    let states = [];
    if (school.country) {
      const [stateRows] = await pool.query(
        `SELECT id_state AS id, state AS name FROM states WHERE country_id = ? AND is_active = 1 ORDER BY state ASC`,
        [school.country]
      );
      states = stateRows;
    }

    // Fetch cities if state is set
    let cities = [];
    if (school.state) {
      const [cityRows] = await pool.query(
        `SELECT id, name FROM cities WHERE state_id = ? ORDER BY name ASC`,
        [school.state]
      );
      cities = cityRows;
    }

    return {
      school,
      weekends,
      countries,
      states,
      cities,
    };
  }

  /**
   * Get states by country ID
   */
  static async getStatesByCountry(countryId) {
    const [states] = await pool.query(
      `SELECT id_state AS id, state AS name FROM states WHERE country_id = ? AND is_active = 1 ORDER BY state ASC`,
      [countryId]
    );
    return states;
  }

  /**
   * Get cities by state ID
   */
  static async getCitiesByState(stateId) {
    const [cities] = await pool.query(
      `SELECT id, name FROM cities WHERE state_id = ? ORDER BY name ASC`,
      [stateId]
    );
    return cities;
  }

  /**
   * Updates the school configuration and weekends
   */
  static async updateSchoolSettings(schoolId, data) {
    const {
      school_title,
      school_logo,
      phone,
      address,
      country,
      state,
      city,
      postal_code,
      established_year,
      website,
      affiliation_board,
      weekends = [],
      qr_code,
      bank_name,
      account_holder_name,
      account_number,
      ifsc_code,
      branch_name,
      upi_id,
    } = data;

    const [oldRows] = await pool.query(
      `SELECT school_logo, qr_code FROM school_master WHERE id = ? LIMIT 1`,
      [schoolId]
    );
    const oldSchool = oldRows?.[0] || {};

    // Update school_master
    await pool.query(
      `UPDATE school_master SET 
        school_name = COALESCE(?, school_name),
        school_logo = CASE WHEN ? IS NOT NULL THEN ? ELSE school_logo END,
        qr_code = CASE WHEN ? = 1 THEN ? ELSE qr_code END,
        phone_number = COALESCE(?, phone_number),
        address = COALESCE(?, address),
        country = COALESCE(?, country),
        state = COALESCE(?, state),
        city = COALESCE(?, city),
        postal_code = COALESCE(?, postal_code),
        established_year = COALESCE(?, established_year),
        website = COALESCE(?, website),
        affiliation_board = COALESCE(?, affiliation_board),
        bank_name = CASE WHEN ? = 1 THEN ? ELSE bank_name END,
        account_holder_name = CASE WHEN ? = 1 THEN ? ELSE account_holder_name END,
        account_number = CASE WHEN ? = 1 THEN ? ELSE account_number END,
        ifsc_code = CASE WHEN ? = 1 THEN ? ELSE ifsc_code END,
        branch_name = CASE WHEN ? = 1 THEN ? ELSE branch_name END,
        upi_id = CASE WHEN ? = 1 THEN ? ELSE upi_id END,
        updated_at = NOW()
       WHERE id = ?`,
      [
        school_title,
        school_logo !== undefined ? school_logo : null,
        school_logo !== undefined ? school_logo : null,
        qr_code !== undefined ? 1 : 0,
        qr_code !== undefined ? (qr_code ? String(qr_code).trim() : null) : null,
        phone,
        address,
        country ? Number(country) : null,
        state ? Number(state) : null,
        city ? Number(city) : null,
        postal_code,
        established_year,
        website,
        affiliation_board,
        bank_name !== undefined ? 1 : 0,
        bank_name !== undefined ? (bank_name ? String(bank_name).trim() : null) : null,
        account_holder_name !== undefined ? 1 : 0,
        account_holder_name !== undefined ? (account_holder_name ? String(account_holder_name).trim() : null) : null,
        account_number !== undefined ? 1 : 0,
        account_number !== undefined ? (account_number ? String(account_number).trim() : null) : null,
        ifsc_code !== undefined ? 1 : 0,
        ifsc_code !== undefined ? (ifsc_code ? String(ifsc_code).trim().toUpperCase() : null) : null,
        branch_name !== undefined ? 1 : 0,
        branch_name !== undefined ? (branch_name ? String(branch_name).trim() : null) : null,
        upi_id !== undefined ? 1 : 0,
        upi_id !== undefined ? (upi_id ? String(upi_id).trim() : null) : null,
        schoolId,
      ]
    );

    const { hardDeleteFile } = require('../utils/file.util');
    if (school_logo !== undefined && school_logo !== null && oldSchool.school_logo && oldSchool.school_logo !== school_logo) {
      await hardDeleteFile(oldSchool.school_logo, { schoolId });
    }
    if (qr_code !== undefined) {
      const nextQr = qr_code ? String(qr_code).trim() : null;
      if (oldSchool.qr_code && oldSchool.qr_code !== nextQr) {
        await hardDeleteFile(oldSchool.qr_code, { schoolId });
      }
    }

    // Update weekends strictly per-branch (or strictly school-wide NULL when consolidated SuperAdmin)
    if (Array.isArray(weekends)) {
      const branchVal = DataScope.parseBranchId(
        data.branch_id !== undefined ? data.branch_id : data.branchId
      );
      if (branchVal) {
        await pool.query(`DELETE FROM weekends WHERE school_id = ? AND branch_id = ?`, [schoolId, branchVal]);
      } else {
        await pool.query(`DELETE FROM weekends WHERE school_id = ? AND branch_id IS NULL`, [schoolId]);
      }
      if (weekends.length > 0) {
        const uniqueWeekends = Array.from(new Set(weekends.map((w) => Number(w)).filter((w) => !isNaN(w))));
        if (uniqueWeekends.length > 0) {
          const weekendValues = uniqueWeekends.map((w) => [schoolId, branchVal, w]);
          await pool.query(
            `INSERT INTO weekends (school_id, branch_id, weekends) VALUES ?`,
            [weekendValues]
          );
        }
      }
    }

    const [updatedRows] = await pool.query(
      `SELECT id, school_name, school_code, school_logo, qr_code, email, phone_number, website, bank_name, account_holder_name, account_number, ifsc_code, branch_name, upi_id FROM school_master WHERE id = ?`,
      [schoolId]
    );

    return updatedRows[0] || null;
  }

  /**
   * Updates ONLY branch-specific weekends (used by non-SuperAdmin Branch Admins)
   */
  static async updateBranchWeekends(schoolId, branchId, weekends = []) {
    const branchVal = DataScope.parseBranchId(branchId);
    if (!branchVal) {
      const err = new Error('Branch context is required to update branch weekends.');
      err.statusCode = 403;
      throw err;
    }

    await pool.query(`DELETE FROM weekends WHERE school_id = ? AND branch_id = ?`, [schoolId, branchVal]);
    const uniqueWeekends = Array.isArray(weekends)
      ? Array.from(new Set(weekends.map((w) => Number(w)).filter((w) => !isNaN(w))))
      : [];
    if (uniqueWeekends.length > 0) {
      const weekendValues = uniqueWeekends.map((w) => [schoolId, branchVal, w]);
      await pool.query(
        `INSERT INTO weekends (school_id, branch_id, weekends) VALUES ?`,
        [weekendValues]
      );
    }

    return { weekends: uniqueWeekends };
  }
}

module.exports = GeneralSettingModel;
