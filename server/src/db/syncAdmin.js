import { config } from '../config.js';
import { createDatabase } from './database.js';
import { syncConfiguredAdministrator } from './seed.js';

async function main() {
  const db = createDatabase();
  try {
    await db.ensureInitialized();
    const result = await syncConfiguredAdministrator(db, {
      adminSeed: config.adminSeed,
      forceSync: true,
    });
    console.log(
      `Admin sync complete (${db.dialect}): action=${result.action}, adminId=${result.adminId}, updatedFields=[${result.updatedFields.join(', ')}]`
    );
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error('[ADMIN_SYNC_ERROR]', err?.message || 'Failed to synchronize administrator account.');
  process.exit(1);
});
