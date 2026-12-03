-- Align user_master.gender with teacher_master, student_master, and parent_master
-- Safe, zero data loss: preserves all existing gender values; removes NOT NULL and DEFAULT 1
ALTER TABLE `user_master`
  MODIFY COLUMN `gender` INT(11) NULL DEFAULT NULL;

-- Verify the updated column definition (should show Null = YES, Default = NULL)
SHOW COLUMNS FROM `user_master` LIKE 'gender';
