/**
 * foodStore.js - ศูนย์รวมฐานข้อมูลอาหาร
 * รวม data/foods.json (ข้อมูลตั้งต้นที่ตรวจสอบแล้ว) + data/learned_foods.json (ข้อมูลที่ AI ค้นคว้าและบันทึกเพิ่มภายหลัง)
 * คืนค่า array เดียวกันตลอด (shared reference) จึงเพิ่มข้อมูลใหม่แล้วทุกโมดูลเห็นทันทีโดยไม่ต้อง restart
 */

const fs = require('fs');
const path = require('path');

const baseFoods = require('../data/foods.json');
const LEARNED_PATH = path.join(__dirname, '..', 'data', 'learned_foods.json');

let learnedCache = null;

function loadLearned() {
  if (learnedCache !== null) return learnedCache;
  try {
    if (!fs.existsSync(LEARNED_PATH)) {
      learnedCache = [];
      return learnedCache;
    }
    const data = JSON.parse(fs.readFileSync(LEARNED_PATH, 'utf8'));
    learnedCache = Array.isArray(data) ? data : [];
    return learnedCache;
  } catch (err) {
    console.error('⚠️ อ่าน learned_foods.json ไม่สำเร็จ:', err.message);
    learnedCache = [];
    return learnedCache;
  }
}

const foods = [...baseFoods, ...loadLearned()];

// ---------- Supabase (ฐานข้อมูลเสริมบนคลาวด์) ----------
// ตาราง learned_foods (id text primary key, data jsonb) ตาม supabase_setup.sql
const SB_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '');
const SB_KEY = process.env.SUPABASE_KEY || '';
const supabaseEnabled = Boolean(SB_URL && SB_KEY);
const SUPABASE_TIMEOUT_MS = 4000;

function sbHeaders(extra = {}) {
  return { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', ...extra };
}

/** โหลดข้อมูลอาหารที่เรียนรู้เพิ่มเติมจาก Supabase ตอนเริ่มต้นระบบ (ไม่บล็อกการทำงานหลักหากล่ม) */
async function loadFromSupabase() {
  if (!supabaseEnabled) return 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUPABASE_TIMEOUT_MS);
  try {
    const res = await fetch(`${SB_URL}/rest/v1/learned_foods?select=data`, {
      headers: sbHeaders(),
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`status ${res.status}: ${(await res.text()).slice(0, 150)}`);
    const rows = await res.json();
    let added = 0;
    for (const r of rows) {
      if (r.data && !foods.some(f => f.id === r.data.id)) {
        foods.push(r.data);
        added++;
      }
    }
    console.log(`☁️ โหลดข้อมูลอาหารจาก Supabase สำเร็จ ${added} รายการ`);
    return added;
  } catch (err) {
    console.error('⚠️ โหลดข้อมูล Supabase ไม่สำเร็จ:', err.message);
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

async function saveToSupabase(entry) {
  if (!supabaseEnabled) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUPABASE_TIMEOUT_MS);
  try {
    const res = await fetch(`${SB_URL}/rest/v1/learned_foods?on_conflict=id`, {
      method: 'POST',
      headers: sbHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify({ id: entry.id, data: entry }),
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`status ${res.status}: ${(await res.text()).slice(0, 150)}`);
    return true;
  } catch (err) {
    console.error('⚠️ บันทึกลง Supabase ไม่สำเร็จ:', err.message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const ready = loadFromSupabase();

/**
 * บันทึกอาหารใหม่ที่ AI ค้นคว้าได้ลงฐานข้อมูล (Supabase หรือไฟล์ในเครื่อง + อัปเดตหน่วยความจำ)
 * @returns {Promise<boolean>} false หากมี id นี้อยู่แล้ว
 */
async function addLearnedFood(entry) {
  await ready;
  if (foods.some(f => f.id === entry.id)) return false;
  foods.push(entry);

  const learned = loadLearned();
  if (!learned.some(f => f.id === entry.id)) {
    learned.push(entry);
    try {
      fs.writeFileSync(LEARNED_PATH, JSON.stringify(learned, null, 2), 'utf8');
    } catch (err) {
      console.error('⚠️ บันทึก learned_foods.json ไม่สำเร็จ:', err.message);
    }
  }
  await saveToSupabase(entry);
  return true;
}

module.exports = { foods, addLearnedFood, ready, supabaseEnabled };
