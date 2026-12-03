-- Idempotent MariaDB 10.4+ migration to align student_attendance and user_master_attendance
-- with teacher_attendance machine/audit columns and daily unique constraints.

-- 1A. Convert student_attendance.date from TIMESTAMP (ON UPDATE CURRENT_TIMESTAMP) to DATETIME
--     and add machine/audit columns
ALTER TABLE `student_attendance`
  MODIFY COLUMN `date` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN IF NOT EXISTS `source` VARCHAR(10) NOT NULL DEFAULT 'admin' COMMENT 'admin | app | machine | qr' AFTER `status`,
  ADD COLUMN IF NOT EXISTS `check_in_time` DATETIME NULL DEFAULT NULL AFTER `source`,
  ADD COLUMN IF NOT EXISTS `device_info` VARCHAR(255) NULL DEFAULT NULL AFTER `check_in_time`,
  ADD COLUMN IF NOT EXISTS `marked_by` INT(11) NULL DEFAULT NULL AFTER `device_info`;

-- 1B. Add stored date column & one-record-per-student-per-day unique key
ALTER TABLE `student_attendance`
  ADD COLUMN IF NOT EXISTS `att_date` DATE GENERATED ALWAYS AS (CAST(`date` AS DATE)) STORED AFTER `marked_by`,
  ADD UNIQUE INDEX IF NOT EXISTS `uq_student_day` (`school_id`, `student_id`, `att_date`);

-- 2A. Allow NULL notes on user_master_attendance and add machine/audit columns
ALTER TABLE `user_master_attendance`
  MODIFY COLUMN `notes` MEDIUMTEXT NULL DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS `source` VARCHAR(10) NOT NULL DEFAULT 'admin' COMMENT 'admin | app | machine' AFTER `status`,
  ADD COLUMN IF NOT EXISTS `check_in_time` DATETIME NULL DEFAULT NULL AFTER `source`,
  ADD COLUMN IF NOT EXISTS `device_info` VARCHAR(255) NULL DEFAULT NULL AFTER `check_in_time`,
  ADD COLUMN IF NOT EXISTS `marked_by` INT(11) NULL DEFAULT NULL AFTER `device_info`;

-- 2B. Add stored date column & one-record-per-staff-per-day unique key
ALTER TABLE `user_master_attendance`
  ADD COLUMN IF NOT EXISTS `att_date` DATE GENERATED ALWAYS AS (CAST(`date` AS DATE)) STORED AFTER `marked_by`,
  ADD UNIQUE INDEX IF NOT EXISTS `uq_staff_day` (`school_id`, `user_master_id`, `att_date`);
