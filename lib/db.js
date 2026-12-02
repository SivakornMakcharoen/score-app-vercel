'use strict';
// ตัวเชื่อมฐานข้อมูล Postgres (Neon) สำหรับ Vercel serverless
const { Pool } = require('pg');

let pool, ready;

// หาตัวแปรเชื่อมฐานข้อมูล: Neon บน Vercel อาจตั้งชื่อมีคำนำหน้า เช่น STORAGE_DATABASE_URL
function findUrl() {
  const e = process.env;
  if (e.DATABASE_URL) return e.DATABASE_URL;
  if (e.POSTGRES_URL) return e.POSTGRES_URL;
  const k = Object.keys(e).find(n => /(DATABASE_URL|POSTGRES_URL)$/.test(n) && !/UNPOOLED|NON_POOLING|NO_SSL/.test(n) && /^postgres(ql)?:\/\//.test(e[n]));
  return k ? e[k] : '';
}

function getPool() {
  if (!pool) {
    const cs = findUrl();
    if (!cs) throw new Error('ไม่พบตัวแปรฐานข้อมูล (DATABASE_URL) กรุณาเชื่อม Neon เข้ากับโปรเจกต์แล้ว Redeploy');
    // serverless: ใช้ connection เดียวต่อ instance, ปล่อยเร็วเพื่อไม่ค้าง
    pool = new Pool({ connectionString: cs.replace(/([?&])channel_binding=[^&]*&?/, '$1').replace(/[?&]$/, ''), max: 1, idleTimeoutMillis: 10000, connectionTimeoutMillis: 8000 });
    pool.on('error', () => {}); // กัน process ล้มเมื่อ connection ที่ว่างอยู่ถูกตัด
  }
  return pool;
}

// คะแนนรวม = กิจกรรม 5 ช่อง + Scandinavia x10 + คะแนน PPV ตามช่วง (ต้องตรงกับ PPV_T ใน public/app.js)
const TOTAL = `(c1*1 + c2*2 + c3*10 + c4*30 + c5*50 + scan*10 + case
    when ppv >= 50000 then 100 when ppv >= 30000 then 50 when ppv >= 24000 then 35 when ppv >= 20000 then 30
    when ppv >= 15000 then 25 when ppv >= 12000 then 20 when ppv >= 9000 then 15 when ppv >= 6000 then 10
    when ppv >= 3000 then 5 when ppv >= 600 then 1 else 0 end)`;

const SCHEMA = `
  create table if not exists submissions(
    id serial primary key,
    nickname text not null check(char_length(nickname) between 1 and 20),
    abo4 text not null check(abo4 ~ '^[0-9]{4}$'),
    c1 integer not null check(c1 between 0 and 200),
    c2 integer not null check(c2 between 0 and 200),
    c3 integer not null check(c3 between 0 and 200),
    c4 integer not null check(c4 between 0 and 200),
    c5 integer not null check(c5 between 0 and 200),
    ppv integer not null default 0 check(ppv between 0 and 999999),
    scan integer not null default 0 check(scan between 0 and 999),
    total integer generated always as ${TOTAL} stored,
    created_at timestamptz not null default now());
  create unique index if not exists submissions_one on submissions(lower(nickname), abo4);
  create table if not exists rate_limits(
    k text not null, bucket bigint not null, n integer not null default 0, exp bigint not null,
    primary key(k, bucket));
  create table if not exists admin_sessions(
    token_hash text primary key, exp bigint not null);
`;

// อัปเกรดตารางเดิมที่ยังไม่มี ppv/scan หรือใช้สูตร total เก่า (ทำเฉพาะเมื่อจำเป็น ข้อมูลเดิมไม่หาย)
async function migrate() {
  const r = await getPool().query("select generation_expression g from information_schema.columns where table_schema = current_schema() and table_name = 'submissions' and column_name = 'total'");
  if (r.rows[0] && /ppv/.test(r.rows[0].g || '')) return;
  await getPool().query(`
    alter table submissions add column if not exists ppv integer not null default 0 check(ppv between 0 and 999999);
    alter table submissions add column if not exists scan integer not null default 0 check(scan between 0 and 999);
    alter table submissions drop column if exists total;
    alter table submissions add column total integer generated always as ${TOTAL} stored;`);
}

// กันซ้ำด้วยรหัส ABO 4 ตัวท้ายอย่างเดียว (ถ้าข้อมูลเดิมมี ABO ซ้ำอยู่ จะสร้างไม่สำเร็จ แต่ระบบยังทำงานต่อ)
async function ensureAboUnique() {
  try { await getPool().query('create unique index if not exists submissions_abo on submissions(abo4)'); }
  catch (e) { console.error('สร้าง unique บน abo4 ไม่สำเร็จ (อาจมี ABO ซ้ำในข้อมูลเดิม):', e.code); }
}

async function init() {
  for (let i = 0; ; i++) {
    try { await getPool().query(SCHEMA); await migrate(); await ensureAboUnique(); return; }
    catch (e) { if (i >= 2) throw e; await new Promise(r => setTimeout(r, 300)); } // กรณี instance เริ่มพร้อมกันแล้วสร้างตารางชนกัน
  }
}

// รับประกันว่าตารางถูกสร้างแล้ว (ทำครั้งเดียวต่อ instance)
async function query(text, params) {
  if (!ready) ready = init().catch(e => { ready = null; throw e; });
  await ready;
  return getPool().query(text, params);
}

module.exports = { query, findUrl };