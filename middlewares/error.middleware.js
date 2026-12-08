const ApiResponse = require('../utils/api.response');

function errorMiddleware(err, req, res, next) {
  let statusCode = err.statusCode || err.status || 500;
  let message = err.message || 'Internal Server Error';
  const errors = err.errors || null;

  // Handle MySQL ER_DUP_ENTRY duplicate key error
  if (err.code === 'ER_DUP_ENTRY') {
    statusCode = 400;
    const msg = String(err.message || '').toLowerCase();
    // Check explicit Library unique constraint names first so values containing 'email'/'phone' are never misclassified
    if (msg.includes('uq_lib_copy_accession') || msg.includes('accession_no')) {
      message = 'A physical book copy with this Accession Number already exists.';
    } else if (msg.includes('uq_lib_copy_barcode') || msg.includes('barcode_code')) {
      message = 'A physical book copy with this Barcode already exists.';
    } else if (msg.includes('uq_lib_copy_rfid') || msg.includes('rfid_epc')) {
      message = 'A physical book copy with this RFID EPC already exists.';
    } else if (msg.includes('lib_active_loans') || msg.includes('uq_lib_active_circ')) {
      message = 'This book copy is already issued on an active loan and cannot be issued again until it is returned.';
    } else if (msg.includes('uq_lib_member_card')) {
      message = 'A library member with this Library Card No. already exists.';
    } else if (
      msg.includes('uq_lib_member_student') ||
      msg.includes('uq_lib_member_teacher') ||
      msg.includes('uq_lib_member_user')
    ) {
      message = 'This user is already enrolled as a library member.';
    } else if (msg.includes('uq_lib_library_code')) {
      message = 'A campus library with this library code already exists.';
    } else if (msg.includes('uq_lib_rack_shelf')) {
      message = 'A rack and shelf location with this code already exists in this library.';
    } else if (msg.includes('uq_lib_cat_code')) {
      message = 'A book category with this category code already exists.';
    } else if (msg.includes('uq_lib_tag_name')) {
      message = 'A library tag with this name already exists.';
    } else if (msg.includes('uq_lib_loan_no')) {
      message = 'A loan voucher with this number already exists. Please retry.';
    } else if (msg.includes('uq_lib_res_no')) {
      message = 'A reservation with this number already exists. Please retry.';
    } else if (msg.includes('uq_lib_fine_no')) {
      message = 'A fine voucher with this number already exists. Please retry.';
    } else if (msg.includes('uq_lib_audit_no')) {
      message = 'A stock audit with this number already exists. Please retry.';
    } else if (msg.includes('uq_lib_svi_ver_copy')) {
      message = 'This book copy has already been scanned in the stock verification audit.';
    } else if (msg.includes('uq_lib_vendor_code')) {
      message = 'A library vendor/donor with this vendor code already exists.';
    } else if (msg.includes('uq_lib_acq_no')) {
      message = 'An acquisition batch with this batch number already exists.';
    } else if (msg.includes('uq_inv_store_type_code')) {
      message = 'A campus store type with this code already exists.';
    } else if (msg.includes('uq_inv_store_code')) {
      message = 'A campus store with this store code already exists in this branch.';
    } else if (msg.includes('email')) {
      message = 'An account with this email address already exists. Please use a different email.';
    } else if (msg.includes('phone') || msg.includes('primary_contact_number') || msg.includes('mobile')) {
      message = 'An account with this mobile/phone number already exists.';
    } else if (msg.includes('admission') || msg.includes('admission_no')) {
      message = 'A student with this admission number already exists. Please assign a unique admission number.';
    } else if (msg.includes('roll_no') || msg.includes('roll_number')) {
      message = 'A student with this roll number already exists in this class/section.';
    } else if (msg.includes('branch_code')) {
      message = 'A branch with this campus code already exists.';
    } else if (msg.includes('room_no') || msg.includes('room_number')) {
      message = 'A hostel room with this room number already exists.';
    } else if (msg.includes('route_name') || msg.includes('vehicle_number')) {
      message = 'A transport vehicle or route with this name/number already exists.';
    } else {
      message = 'A record with this duplicate information already exists. Please check your entries.';
    }
  } else if (err.code === 'ER_LOCK_DEADLOCK' || err.code === 'ER_LOCK_WAIT_TIMEOUT') {
    statusCode = 409;
    message = 'Another request updated this record at the same time. Please try again.';
  } else if (err.code === 'ER_WARN_DATA_OUT_OF_RANGE' || err.code === 'ER_CHECK_CONSTRAINT_VIOLATED') {
    statusCode = 400;
    message = 'One or more numeric values are outside the allowed range. Please check your inputs.';
  } else if (
    err.code === 'ER_ROW_IS_REFERENCED' ||
    err.code === 'ER_ROW_IS_REFERENCED_2' ||
    String(err.message || '').includes('a foreign key constraint fails')
  ) {
    statusCode = 400;
    message = 'This item cannot be deleted or modified because other active records (such as students, classes, or fee records) are linked to it. Please reassign or delete the dependent records first.';
  } else if (
    err.code === 'ER_NO_REFERENCED_ROW' ||
    err.code === 'ER_NO_REFERENCED_ROW_2'
  ) {
    statusCode = 400;
    message = 'One or more referenced items (such as academic year, class, or section) could not be found.';
  } else if (
    err.code === 'ER_CANT_AGGREGATE_2COLLATIONS' ||
    String(err.message || '').includes('Illegal mix of collations')
  ) {
    statusCode = 400;
    message = 'One or more fields contain unsupported characters or symbols. Please check your text and try again.';
  } else if (
    err.code === 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD' ||
    err.code === 'ER_TRUNCATED_WRONG_VALUE' ||
    String(err.message || '').includes('Incorrect string value')
  ) {
    console.error('[Error Middleware] Truncated/Wrong value:', err.message);
    statusCode = 400;
    message = 'One or more fields contain an invalid format, date, or character value.';
  } else if (err.code === 'ER_DATA_TOO_LONG') {
    statusCode = 400;
    message = 'The entered text is too long for one or more fields. Please shorten your input and try again.';
  } else if (err.name === 'TokenExpiredError') {
    statusCode = 401;
    message = 'Your session has expired. Please log in again to continue.';
  } else if (err.name === 'JsonWebTokenError') {
    statusCode = 401;
    message = 'Invalid authentication session. Please log in again.';
  } else if (err.code === 'LIMIT_FILE_SIZE') {
    statusCode = 400;
    message = 'The uploaded file exceeds the allowed file size limit. Please upload a smaller file.';
  } else if (err.code === 'LIMIT_UNEXPECTED_FILE') {
    statusCode = 400;
    message = 'Unexpected file uploaded. Please check the file attachment and try again.';
  } else if (statusCode >= 500) {
    // Always sanitize internal server / runtime / SQL errors so raw technical messages never reach the client UI
    message = 'Something went wrong while processing your request. Please try again.';
  }

  if (statusCode >= 500) {
    console.error('[Unhandled Server Error]', err);
  } else {
    console.warn(`[Client/Operational Error ${statusCode}]`, message);
  }

  return ApiResponse.error(res, message, statusCode >= 500 ? null : errors, statusCode);
}

module.exports = errorMiddleware;
