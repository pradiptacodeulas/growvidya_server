-- Idempotent MariaDB 10.4+ migration & backfill for globally unique 8-char entity codes:
--   student_master.student_code  (S + YY + 5 digits from admission_number)
--   teacher_master.teacher_code  (T + YY + 5 digits from teacher_id)
--   user_master.staff_code       (N + YY + 5 digits from user_master.id)

ALTER TABLE `student_master`
  ADD COLUMN IF NOT EXISTS `student_code` VARCHAR(16) NULL DEFAULT NULL AFTER `admission_number`,
  ADD UNIQUE INDEX IF NOT EXISTS `uq_student_code_year` (`school_id`, `academic_year`, `student_code`),
  ADD INDEX IF NOT EXISTS `idx_student_code` (`student_code`);

ALTER TABLE `teacher_master`
  ADD COLUMN IF NOT EXISTS `teacher_code` VARCHAR(16) NULL DEFAULT NULL AFTER `teacher_id`,
  ADD UNIQUE INDEX IF NOT EXISTS `uq_teacher_code` (`teacher_code`);

ALTER TABLE `user_master`
  ADD COLUMN IF NOT EXISTS `staff_code` VARCHAR(16) NULL DEFAULT NULL AFTER `id`,
  ADD UNIQUE INDEX IF NOT EXISTS `uq_staff_code` (`staff_code`);

UPDATE `student_master`
SET `student_code` = CONCAT(
  'S',
  RIGHT(YEAR(CURDATE()), 2),
  LPAD(
    RIGHT(
      IF(
        REGEXP_REPLACE(COALESCE(`admission_number`, ''), '[^0-9]', '') != '',
        REGEXP_REPLACE(`admission_number`, '[^0-9]', ''),
        CAST(`id` AS CHAR)
      ),
      5
    ),
    5,
    '0'
  )
)
WHERE `student_code` IS NULL OR TRIM(`student_code`) = '';

UPDATE `teacher_master`
SET `teacher_code` = CONCAT(
  'T',
  RIGHT(YEAR(CURDATE()), 2),
  LPAD(
    RIGHT(
      IF(
        REGEXP_REPLACE(COALESCE(`teacher_id`, ''), '[^0-9]', '') != '',
        REGEXP_REPLACE(`teacher_id`, '[^0-9]', ''),
        CAST(`id` AS CHAR)
      ),
      5
    ),
    5,
    '0'
  )
)
WHERE `teacher_code` IS NULL OR TRIM(`teacher_code`) = '';

UPDATE `user_master`
SET `staff_code` = CONCAT(
  'N',
  RIGHT(YEAR(CURDATE()), 2),
  LPAD(RIGHT(CAST(`id` AS CHAR), 5), 5, '0')
)
WHERE `staff_code` IS NULL OR TRIM(`staff_code`) = '';
