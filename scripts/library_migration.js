const LibrarySettingModel = require('../models/librarySetting.model');

(async () => {
  try {
    console.log('Running Library Management schema migration...');
    await LibrarySettingModel.initTable();
    console.log('Library Management schema migration completed successfully.');
    process.exit(0);
  } catch (err) {
    console.error('Library migration failed:', err);
    process.exit(1);
  }
})();
