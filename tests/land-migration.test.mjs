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

test('land share category migration guards categories, buyer plans and buyer documents', { skip: !runtime }, async () => {
  const { PGlite } = await import(pathToFileURL(runtime).href), db = new PGlite();
  try {
    await db.exec(`CREATE TYPE "ProjectType" AS ENUM ('institute','fund_shares','accounting','billing','construction','payroll_pf');CREATE TABLE projects(id TEXT PRIMARY KEY, project_type "ProjectType" NOT NULL DEFAULT 'fund_shares');`);
    for (const name of ['20261224120000_land_development', '20261224190000_land_share_categories']) await db.exec(await readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), 'utf8'));
    await db.exec(`INSERT INTO projects VALUES ('p','land_development')`);
    const category = (id, name, shares = 10, price = 500) => db.exec(`INSERT INTO land_share_categories(id,tenant_id,project_id,name,shares_for_sale,asking_price,created_by_id,updated_at) VALUES ('${id}','t','p','${name}',${shares},${price},'u',now())`);
    await category('c1', 'Large');
    await assert.rejects(category('c2', 'Large'), /unique/);
    await assert.rejects(category('c3', 'Free', 10, 0), /check constraint/);
    await db.exec(`INSERT INTO land_share_sales(id,tenant_id,project_id,category_id,buyer_name,buyer_email,shares,price_per_share,total_amount,sale_date,created_by_id,updated_at) VALUES ('s1','t','p','c1','Buyer','b@example.com',2,500,1000,'2026-12-24','u',now())`);
    await assert.rejects(db.exec(`DELETE FROM land_share_categories WHERE id='c1'`), /foreign key/);
    await db.exec(`INSERT INTO land_sale_installments(id,tenant_id,project_id,sale_id,label,amount,due_date,sort_order) VALUES ('i1','t','p','s1','Down payment',400,'2026-12-24',10),('i2','t','p','s1','Installment 1',600,'2027-01-24',20)`);
    await assert.rejects(db.exec(`INSERT INTO land_sale_installments(id,tenant_id,project_id,sale_id,label,amount,due_date,sort_order) VALUES ('i3','t','p','s1','Zero',0,'2027-02-24',30)`), /check constraint/);
    await db.exec(`INSERT INTO land_documents(id,tenant_id,project_id,file_id,title,sale_id,uploaded_by_id) VALUES ('d1','t','p','f','Allotment letter','s1','u')`);
    await db.exec(`DELETE FROM land_share_sales WHERE id='s1'`);
    assert.deepEqual((await db.query(`SELECT (SELECT count(*)::int FROM land_sale_installments) i, (SELECT sale_id FROM land_documents WHERE id='d1') d`)).rows[0], { i: 0, d: null });
    await db.exec(`DELETE FROM projects WHERE id='p'`);
    assert.equal((await db.query(`SELECT count(*)::int n FROM land_share_categories`)).rows[0].n, 0);
  } finally { await db.close(); }
});

test('land profit migration guards payouts and keeps the buyer link when a member is gone', { skip: !runtime }, async () => {
  const { PGlite } = await import(pathToFileURL(runtime).href), db = new PGlite();
  try {
    await db.exec(`CREATE TYPE "ProjectType" AS ENUM ('institute','fund_shares','accounting','billing','construction','payroll_pf');CREATE TABLE projects(id TEXT PRIMARY KEY, project_type "ProjectType" NOT NULL DEFAULT 'fund_shares');CREATE TABLE accounts(id TEXT PRIMARY KEY);CREATE TABLE members(id TEXT PRIMARY KEY);`);
    for (const name of ['20261224120000_land_development', '20261224190000_land_share_categories', '20261225120000_land_profit_and_share_project']) await db.exec(await readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), 'utf8'));
    await db.exec(`INSERT INTO projects VALUES ('p','land_development');INSERT INTO accounts VALUES ('a');INSERT INTO members VALUES ('m1'),('m2')`);
    await db.exec(`INSERT INTO land_profit_distributions(id,tenant_id,project_id,title,distributed_on,total_amount,account_id,request_key,created_by_id) VALUES ('d1','t','p','First return','2026-12-25',1000,'a','k1','u')`);
    await assert.rejects(db.exec(`INSERT INTO land_profit_distributions(id,tenant_id,project_id,title,distributed_on,total_amount,account_id,request_key,created_by_id) VALUES ('d2','t','p','Again','2026-12-25',1000,'a','k1','u')`), /unique/);
    await assert.rejects(db.exec(`INSERT INTO land_profit_distributions(id,tenant_id,project_id,title,distributed_on,total_amount,account_id,created_by_id) VALUES ('d3','t','p','Zero','2026-12-25',0,'a','u')`), /check constraint/);
    await db.exec(`INSERT INTO land_profit_payouts(id,tenant_id,project_id,distribution_id,member_id,invested_amount,share_basis_points,amount) VALUES ('x1','t','p','d1','m1',600,6000,600),('x2','t','p','d1','m2',400,4000,400)`);
    await assert.rejects(db.exec(`INSERT INTO land_profit_payouts(id,tenant_id,project_id,distribution_id,member_id,invested_amount,share_basis_points,amount) VALUES ('x3','t','p','d1','m1',0,0,0)`), /check constraint/);
    await assert.rejects(db.exec(`DELETE FROM members WHERE id='m1'`), /foreign key/);
    await assert.rejects(db.exec(`DELETE FROM accounts WHERE id='a'`), /foreign key/);
    await db.exec(`INSERT INTO land_share_sales(id,tenant_id,project_id,buyer_name,shares,price_per_share,total_amount,sale_date,created_by_id,updated_at,fund_member_id) VALUES ('s1','t','p','Buyer',1,500,500,'2026-12-24','u',now(),'m2')`);
    await db.exec(`DELETE FROM land_profit_payouts WHERE member_id='m2'; DELETE FROM members WHERE id='m2'`);
    assert.equal((await db.query(`SELECT fund_member_id FROM land_share_sales WHERE id='s1'`)).rows[0].fund_member_id, null);
    await db.exec(`DELETE FROM land_profit_distributions WHERE id='d1'`);
    assert.equal((await db.query(`SELECT count(*)::int n FROM land_profit_payouts`)).rows[0].n, 0);
  } finally { await db.close(); }
});
