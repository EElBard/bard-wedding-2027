import fs from 'node:fs/promises';
import { ensureSchema, getSql } from '../lib/db.js';
import { createGuest, listGuests, updateGuest } from '../lib/guests-service.js';
import { planNotionGuestImport } from '../lib/notion-import.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const csvPath = args.find((a) => !a.startsWith('--'));

if (!csvPath) {
  console.error('Usage: node scripts/import-notion-guests.mjs <path-to-notion.csv> [--apply]');
  process.exit(1);
}

const csvText = await fs.readFile(csvPath, 'utf8');
const sql = getSql();
await ensureSchema(sql);
const existingGuests = await listGuests(sql);

const plan = planNotionGuestImport(csvText, existingGuests);

console.log(`Parsed ${plan.totalNotionRows} Notion rows.`);
console.log(`Matched updates: ${plan.updates.length}`);
console.log(`New guests to create: ${plan.creates.length}`);
console.log(`Guests with site-wins conflicts preserved: ${plan.conflictsPreserved.length}`);

for (const item of plan.conflictsPreserved) {
  console.log(`  [SITE WINS] ${item.name} (${item.slug}): ${item.conflicts.join('; ')}`);
}

if (!apply) {
  console.log('\nDry run complete. Re-run with --apply to write changes to the database.');
  process.exit(0);
}

for (const item of plan.updates) {
  await updateGuest(sql, item.id, item.record);
}

for (const item of plan.creates) {
  await createGuest(sql, item.record);
}

console.log(`\nApplied ${plan.updates.length} updates and ${plan.creates.length} inserts successfully.`);
