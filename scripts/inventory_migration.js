const InventorySettingModel = require('../models/inventorySetting.model');

(async () => {
  try {
    console.log('Running Inventory & Asset Management schema migration...');
    await InventorySettingModel.initTable();
    console.log('Inventory & Asset Management schema migration completed successfully.');
    process.exit(0);
  } catch (err) {
    console.error('Inventory migration failed:', err);
    process.exit(1);
  }
})();
