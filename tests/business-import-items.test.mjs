import assert from 'node:assert/strict';
import { test } from 'node:test';
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test'; process.env.JWT_SECRET = 'business-import-test';
const { planImport, importSchema } = await import('../dist/modules/business-setup/import.js');
const db = { businessField: { findMany: async () => [] }, businessConfiguration: { findFirst: async () => null }, $queryRaw: async () => [] };
const auth = { tenantId: 't', projectId: 'p' };
const column = (header, target, type = 'text') => ({ header, target, label: header, type, options: [], searchable: false });
const plan = body => planImport(db, auth, importSchema.parse({ revision: 0, fileName: 'supplier.csv', policy: 'skip', ...body }));

test('item imports keep the first row of a repeated SKU, skip the rest with a notice and keep names on one line', async () => {
  const { summary, rows } = await plan({ entity: 'item', columns: [column('Item code', 'sku'), column('Product Description', 'name'), column('UOM', 'unit')], rowNumbers: [339, 349, 350],
    rows: [['890363603', 'High Speed Refrigerated Centrifuge\n& Optional Rotor', 'PC'], ['890363603', 'High Speed Small Volume Refrigerated Centrifuge & Optional Rotor', 'PC'], ['', 'Adjustable Height', 'Unit']] });
  assert.deepEqual(summary.issues, []);
  assert.equal(summary.added, 2); assert.equal(summary.skipped, 1);
  assert.deepEqual(summary.notices, [{ row: 349, column: 'Item code', message: 'Same SKU as row 339; only the first row is imported' }]);
  assert.equal(rows[0].builtins.name, 'High Speed Refrigerated Centrifuge & Optional Rotor'); assert.equal(rows[1].skip, true); assert.equal(rows[2].skip, false);
});

test('dealer imports still refuse a repeated phone number and every import needs a Name column', async () => {
  const { summary } = await plan({ entity: 'dealer', columns: [column('Name', 'name'), column('Phone', 'phone', 'phone')], rows: [['One', '+8801700000020'], ['Two', '+8801700000020']] });
  assert.ok(summary.issues.some(issue => issue.message.includes('Duplicate')));
  await assert.rejects(plan({ entity: 'item', columns: [column('Product Description', 'product_description')], rows: [['Cabinet']] }), /Map a Name column/);
});
