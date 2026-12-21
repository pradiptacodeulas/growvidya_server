const HostelModel = require('../models/hostel.model');
const DataScope = require('../utils/dataScope.util');

// --- Hostel Master Controller ---
exports.getAllHostels = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const hostels = await HostelModel.getAllHostels(schoolId, branchId);
    return res.status(200).json({
      success: true,
      data: hostels,
    });
  } catch (err) {
    console.error('Error in getAllHostels:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.getHostelById = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { id } = req.params;
    const hostel = await HostelModel.getHostelById(id, schoolId, branchId);
    if (!hostel) {
      return res.status(404).json({ success: false, message: 'Hostel not found' });
    }
    return res.status(200).json({ success: true, data: hostel });
  } catch (err) {
    console.error('Error in getHostelById:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.createHostel = async (req, res) => {
  try {
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const rawBodyBranch = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
    const branchId = await scope.resolveBranchForCreate(scope.isSuperAdmin ? rawBodyBranch : null);
    const { hostel_name, hostel_fee, sort_order, status } = req.body;

    if (!hostel_name || !hostel_name.trim()) {
      return res.status(400).json({ success: false, message: 'Hostel name is required' });
    }

    const insertId = await HostelModel.createHostel({
      school_id: schoolId,
      branch_id: branchId,
      hostel_name: hostel_name.trim(),
      hostel_fee: hostel_fee || 0,
      sort_order: sort_order || 0,
      status: status !== undefined ? status : 1,
    });

    return res.status(201).json({
      success: true,
      message: 'Hostel added successfully',
      id: insertId,
    });
  } catch (err) {
    console.error('Error in createHostel:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.updateHostel = async (req, res) => {
  try {
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const callerBranchId = scope.isSuperAdmin ? null : scope.branchId;
    const { id } = req.params;
    const { hostel_name, hostel_fee, sort_order, status } = req.body;

    if (!hostel_name || !hostel_name.trim()) {
      return res.status(400).json({ success: false, message: 'Hostel name is required' });
    }

    let targetBranchId = undefined;
    if (scope.isSuperAdmin) {
      const rawBodyBranch = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
      const parsed = DataScope.parseBranchId(rawBodyBranch);
      if (parsed) {
        targetBranchId = await scope.resolveBranchForCreate(parsed);
      }
    }

    const updated = await HostelModel.updateHostel(id, schoolId, {
      hostel_name: hostel_name.trim(),
      hostel_fee: hostel_fee || 0,
      sort_order: sort_order || 0,
      status: status !== undefined ? status : 1,
      branch_id: targetBranchId,
    }, callerBranchId);

    if (!updated) {
      return res.status(404).json({ success: false, message: 'Hostel not found' });
    }

    return res.status(200).json({
      success: true,
      message: 'Hostel updated successfully',
    });
  } catch (err) {
    console.error('Error in updateHostel:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.deleteHostel = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { id } = req.params;
    const deleted = await HostelModel.deleteHostel(id, schoolId, branchId);
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Hostel not found' });
    }
    return res.status(200).json({
      success: true,
      message: 'Hostel deleted successfully',
    });
  } catch (err) {
    console.error('Error in deleteHostel:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

// --- Hostel Rooms Controller ---
exports.getAllHostelRooms = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const rooms = await HostelModel.getAllHostelRooms(schoolId, branchId);
    return res.status(200).json({
      success: true,
      data: rooms,
    });
  } catch (err) {
    console.error('Error in getAllHostelRooms:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.getHostelRoomById = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { id } = req.params;
    const room = await HostelModel.getHostelRoomById(id, schoolId, branchId);
    if (!room) {
      return res.status(404).json({ success: false, message: 'Hostel room not found' });
    }
    return res.status(200).json({ success: true, data: room });
  } catch (err) {
    console.error('Error in getHostelRoomById:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.createHostelRoom = async (req, res) => {
  try {
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    let branchId;
    if (scope.isSuperAdmin) {
      const rawBodyBranch = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
      const parsed = DataScope.parseBranchId(rawBodyBranch);
      branchId = parsed ? await scope.resolveBranchForCreate(parsed) : scope.branchId;
    } else {
      branchId = await scope.resolveBranchForCreate();
    }
    const { hostel_id, room_number, sort_order, status } = req.body;

    if (!hostel_id) {
      return res.status(400).json({ success: false, message: 'Hostel selection is required' });
    }
    if (!room_number || !room_number.trim()) {
      return res.status(400).json({ success: false, message: 'Room number is required' });
    }

    const insertId = await HostelModel.createHostelRoom({
      school_id: schoolId,
      branch_id: branchId,
      hostel_id,
      room_number: room_number.trim(),
      sort_order: sort_order || 0,
      status: status !== undefined ? status : 1,
    });

    return res.status(201).json({
      success: true,
      message: 'Hostel room added successfully',
      id: insertId,
    });
  } catch (err) {
    console.error('Error in createHostelRoom:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.updateHostelRoom = async (req, res) => {
  try {
    const scope = DataScope.getDataScope(req);
    const schoolId = scope.schoolId;
    const callerBranchId = scope.isSuperAdmin ? null : scope.branchId;
    const { id } = req.params;
    const { hostel_id, room_number, sort_order, status } = req.body;

    if (!hostel_id) {
      return res.status(400).json({ success: false, message: 'Hostel selection is required' });
    }
    if (!room_number || !room_number.trim()) {
      return res.status(400).json({ success: false, message: 'Room number is required' });
    }

    let targetBranchId = undefined;
    if (scope.isSuperAdmin) {
      const rawBodyBranch = req.body?.branch_id !== undefined ? req.body.branch_id : req.body?.branchId;
      const parsed = DataScope.parseBranchId(rawBodyBranch);
      if (parsed) {
        targetBranchId = await scope.resolveBranchForCreate(parsed);
      }
    }

    const updated = await HostelModel.updateHostelRoom(id, schoolId, {
      hostel_id,
      room_number: room_number.trim(),
      sort_order: sort_order || 0,
      status: status !== undefined ? status : 1,
      branch_id: targetBranchId,
    }, callerBranchId);

    if (!updated) {
      return res.status(404).json({ success: false, message: 'Hostel room not found' });
    }

    return res.status(200).json({
      success: true,
      message: 'Hostel room updated successfully',
    });
  } catch (err) {
    console.error('Error in updateHostelRoom:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};

exports.deleteHostelRoom = async (req, res) => {
  try {
    const { schoolId, branchId } = DataScope.getDataScope(req);
    const { id } = req.params;
    const deleted = await HostelModel.deleteHostelRoom(id, schoolId, branchId);
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Hostel room not found' });
    }
    return res.status(200).json({
      success: true,
      message: 'Hostel room deleted successfully',
    });
  } catch (err) {
    console.error('Error in deleteHostelRoom:', err);
    return res.status(err.statusCode || 500).json({ success: false, message: err.message || 'Internal server error' });
  }
};
