import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const runtime = process.env.PGLITE_MODULE_PATH;
test('land development migration adds the type and guards stages, sales, links and documents', { skip: !runtime }, async () => {
  const { PGlite } = await import(pathToFileURL(runtime).href), db = new PGlite();
  try {
    await db.exec(`CREATE TYPE "ProjectType" AS ENUM ('institute','fund_shares','accounting','billing','construction','payroll_pf');CREATE TABLE projects(id TEXT PRIMARY KEY, project_type "ProjectType" NOT NULL DEFAULT 'fund_shares');INSERT INTO projects VALUES ('old','fund_shares');`);
    await db.exec(await readFile(new URL('../prisma/migrations/20261224120000_land_development/migration.sql', import.meta.url), 'utf8'));
    await db.exec(`INSERT INTO projects VALUES ('p','land_development')`);
    assert.equal((await db.query(`SELECT land_settings FROM projects WHERE id='old'`)).rows[0].land_settings, null);
    const stage = (id, key, budget = 0) => db.exec(`INSERT INTO land_stages(id,tenant_id,project_id,key,title,sort_order,budget,updated_at) VALUES ('${id}','t','p','${key}','Stage',10,${budget},now())`);
    await stage('s1', 'land_booking');
    await assert.rejects(stage('s2', 'land_booking'), /unique/);
    await assert.rejects(stage('s3', 'x', -1), /check constraint/);
    const sale = (id, total) => db.exec(`INSERT INTO land_share_sales(id,tenant_id,project_id,buyer_name,shares,price_per_share,total_amount,sale_date,created_by_id,updated_at) VALUES ('${id}','t','p','Buyer',3,100,${total},'2026-12-20','u',now())`);
    await assert.rejects(sale('bad', 301), /check constraint/);
    await sale('sale', 300);
    await db.exec(`INSERT INTO land_links(id,tenant_id,project_id,entry_type,entry_id,purpose,sale_id,created_by_id,updated_at) VALUES ('l1','t','p','income','tx1','share_sale','sale','u',now())`);
    await assert.rejects(db.exec(`INSERT INTO land_links(id,tenant_id,project_id,entry_type,entry_id,created_by_id,updated_at) VALUES ('l2','t','p','income','tx1','u',now())`), /unique/);
    await assert.rejects(db.exec(`DELETE FROM land_share_sales WHERE id='sale'`), /foreign key/);
    await db.exec(`INSERT INTO land_documents(id,tenant_id,project_id,file_id,title,stage_id,uploaded_by_id) VALUES ('d1','t','p','f','Deed','s1','u')`);
    await db.exec(`DELETE FROM land_stages WHERE id='s1'`);
    assert.equal((await db.query(`SELECT stage_id FROM land_documents`)).rows[0].stage_id, null);
    await db.exec(`DELETE FROM projects WHERE id='p'`);
    assert.deepEqual((await db.query(`SELECT (SELECT count(*)::int FROM land_documents) d, (SELECT count(*)::int FROM land_links) l, (SELECT count(*)::int FROM land_share_sales) s`)).rows[0], { d: 0, l: 0, s: 0 });
  } finally { await db.close(); }
});
