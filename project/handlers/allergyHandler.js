/**
 * allergyHandler.js - ระบบจัดการโปรไฟล์สัตว์เลี้ยง: ชื่อสัตว์เลี้ยง ชนิดสัตว์ และสารก่อภูมิแพ้ (Phase 3 + Cloud Sync)
 *
 * ทำหน้าที่:
 * 1. บันทึก เพิ่ม ลบ และดูข้อมูลโปรไฟล์สัตว์เลี้ยง (petName, petType, allergies) แยกตาม userId
 *    ลงใน data/profiles.json พร้อมซิงก์ขึ้น Supabase (ตาราง pet_profiles) อัตโนมัติหากตั้งค่าไว้
 * 2. ดักจับคำสั่งภาษาพูดธรรมชาติทั้งแบบแยกและแบบรวมในประโยคเดียว เช่น:
 *    - "แมวชื่อส้มจี๊ด", "น้องชื่อถุงทอง", "แมวชื่อมีมี่ แพ้ไก่กับนม", "แมวชื่ออะไรแล้วแพ้อะไร"
 *    - "น้องแพ้ไก่", "ส้มจี๊ดแพ้ปลา", "น้องแพ้อะไรบ้าง", "ล้างข้อมูลแพ้"
 * 3. ตรวจสอบการแพ้ซ้อนทับ (Cross-check) เมื่อผู้ใช้ค้นหาอาหาร ทั้งจาก foods.json และจากผลวิเคราะห์ส่วนผสมของ AI
 */

const fs = require('fs');
const path = require('path');
const { pickNaturalText } = require('../flex/templates');
const { detectPetType } = require('../utils/textMatcher');

const PROFILES_PATH = path.join(__dirname, '../data/profiles.json');

// ---------- ตั้งค่าการเชื่อมต่อ Supabase (ตาราง pet_profiles) ----------
const SB_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '');
const SB_KEY = process.env.SUPABASE_KEY || '';
const supabaseEnabled = Boolean(SB_URL && SB_KEY);
const SUPABASE_TIMEOUT_MS = 4000;

function sbHeaders(extra = {}) {
  return {
    apikey: SB_KEY,
    Authorization: `Bearer ${SB_KEY}`,
    'Content-Type': 'application/json',
    ...extra
  };
}

// ความพ้องรูปของสารก่อภูมิแพ้ที่พบบ่อย เพื่อให้จับคู่ได้แม่นยำขึ้น
const ALLERGEN_SYNONYMS = {
  'ไก่': ['ไก่', 'อกไก่', 'เนื้อไก่', 'chicken'],
  'นม': ['นม', 'นมวัว', 'แลคโตส', 'ชีส', 'เนย', 'ครีม', 'วิปครีม', 'milk', 'dairy', 'lactose', 'cheese'],
  'วัว': ['วัว', 'เนื้อวัว', 'beef'],
  'เนื้อวัว': ['วัว', 'เนื้อวัว', 'beef'],
  'ปลา': ['ปลา', 'อาหารทะเล', 'แซลมอน', 'ทูน่า', 'ปลาทู', 'fish', 'salmon', 'tuna'],
  'อาหารทะเล': ['อาหารทะเล', 'ปลา', 'กุ้ง', 'หมึก', 'ปลาหมึก', 'ปู', 'หอย', 'แซลมอน', 'ทูน่า', 'ปลาทู', 'seafood', 'shrimp', 'fish'],
  'กุ้ง': ['กุ้ง', 'อาหารทะเล', 'shrimp', 'prawn'],
  'ไข่': ['ไข่', 'ไข่ไก่', 'ไข่แดง', 'ไข่ขาว', 'egg'],
  'ถั่ว': ['ถั่ว', 'ถั่วลิสง', 'เนยถั่ว', 'อัลมอนด์', 'peanut', 'nut'],
  'แป้งสาลี': ['แป้งสาลี', 'ข้าวสาลี', 'กลูเตน', 'ขนมปัง', 'wheat', 'gluten']
};

// เตรียมคำพ้องแบบ lower-case ล่วงหน้าครั้งเดียวตอนโหลดโมดูล
const NORMALIZED_SYNONYMS = Object.fromEntries(
  Object.entries(ALLERGEN_SYNONYMS).map(([k, list]) => [k.toLowerCase(), list.map(t => t.toLowerCase())])
);

let profilesCache = null;

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeProfileEntry(entry = {}) {
  return {
    petName: typeof entry.petName === 'string' && entry.petName.trim() ? entry.petName.trim() : null,
    petType: entry.petType === 'dog' || entry.petType === 'cat' ? entry.petType : null,
    allergies: Array.isArray(entry.allergies) ? entry.allergies.filter(Boolean) : [],
    updatedAt: entry.updatedAt || null
  };
}

/**
 * โหลดข้อมูลโปรไฟล์ทั้งหมดจากไฟล์ data/profiles.json (ใช้ In-Memory Cache ลด Disk I/O)
 * @returns {object}
 */
function loadProfiles() {
  if (profilesCache !== null) {
    return profilesCache;
  }
  try {
    if (!fs.existsSync(PROFILES_PATH)) {
      fs.writeFileSync(PROFILES_PATH, '{}', 'utf8');
      profilesCache = {};
      return profilesCache;
    }
    const raw = fs.readFileSync(PROFILES_PATH, 'utf8');
    const parsed = JSON.parse(raw || '{}');
    profilesCache = {};
    for (const [uid, val] of Object.entries(parsed)) {
      profilesCache[uid] = normalizeProfileEntry(val);
    }
    return profilesCache;
  } catch (err) {
    console.error('⚠️ Error reading profiles.json:', err.message);
    profilesCache = {};
    return profilesCache;
  }
}

/**
 * บันทึกข้อมูลโปรไฟล์ลงไฟล์ data/profiles.json และอัปเดต Cache
 * @param {object} profiles
 */
function saveProfiles(profiles) {
  profilesCache = profiles;
  try {
    fs.writeFileSync(PROFILES_PATH, JSON.stringify(profiles, null, 2), 'utf8');
  } catch (err) {
    console.error('⚠️ Error saving profiles.json:', err.message);
  }
}

/**
 * ซิงก์โปรไฟล์ของผู้ใช้รายคนขึ้น Supabase ตาราง pet_profiles (ไม่บล็อกการทำงานหลักหากออฟไลน์)
 */
async function syncProfileToSupabase(userId, profile) {
  if (!supabaseEnabled || !userId || !profile) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUPABASE_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const payload = {
      user_id: userId,
      pet_name: profile.petName || null,
      pet_type: profile.petType || null,
      allergies: Array.isArray(profile.allergies) ? profile.allergies : [],
      updated_at: profile.updatedAt || new Date().toISOString()
    };
    const res = await fetch(`${SB_URL}/rest/v1/pet_profiles?on_conflict=user_id`, {
      method: 'POST',
      headers: sbHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!res.ok) {
      throw new Error(`status ${res.status}: ${(await res.text()).slice(0, 120)}`);
    }
    return true;
  } catch (err) {
    // กรณียังไม่ได้สร้างตาราง pet_profiles หรือโปรเจกต์ Supabase พักอยู่ ให้ทำงานต่อด้วยไฟล์ในเครื่องได้ปกติ
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * โหลดโปรไฟล์สัตว์เลี้ยงทั้งหมดจาก Supabase ตอนเริ่มต้นเซิร์ฟเวอร์ เพื่อกู้คืนข้อมูลแม้เครื่องรีสตาร์ต
 */
async function loadProfilesFromSupabase() {
  if (!supabaseEnabled) return 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUPABASE_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetch(
      `${SB_URL}/rest/v1/pet_profiles?select=user_id,pet_name,pet_type,allergies,updated_at`,
      {
        headers: sbHeaders(),
        signal: controller.signal
      }
    );
    if (!res.ok) return 0;
    const rows = await res.json();
    if (!Array.isArray(rows)) return 0;

    const profiles = loadProfiles();
    let merged = 0;
    for (const row of rows) {
      if (!row || !row.user_id) continue;
      const local = profiles[row.user_id];
      const remoteTime = row.updated_at ? Date.parse(row.updated_at) : 0;
      const localTime = local?.updatedAt ? Date.parse(local.updatedAt) : 0;
      if (!local || remoteTime >= localTime) {
        profiles[row.user_id] = normalizeProfileEntry({
          petName: row.pet_name,
          petType: row.pet_type,
          allergies: row.allergies,
          updatedAt: row.updated_at
        });
        merged++;
      }
    }
    if (merged > 0) {
      saveProfiles(profiles);
      console.log(`☁️ โหลดโปรไฟล์สัตว์เลี้ยงจาก Supabase สำเร็จ ${merged} บัญชี`);
    }
    return merged;
  } catch (err) {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

const profilesReady = loadProfilesFromSupabase();

/**
 * ดึงข้อมูลโปรไฟล์สัตว์เลี้ยงของผู้ใช้ (ชื่อ, ชนิดสัตว์, รายการแพ้)
 * @param {string} userId
 * @returns {{ petName: string|null, petType: 'dog'|'cat'|null, allergies: string[], updatedAt: string|null }}
 */
function getUserProfile(userId) {
  if (!userId) {
    return { petName: null, petType: null, allergies: [], updatedAt: null };
  }
  const profiles = loadProfiles();
  return normalizeProfileEntry(profiles[userId]);
}

/**
 * ดึงรายการสารก่อภูมิแพ้ของผู้ใช้
 * @param {string} userId
 * @returns {string[]}
 */
function getUserAllergies(userId) {
  return getUserProfile(userId).allergies;
}

/**
 * บันทึกหรืออัปเดตชื่อและชนิดสัตว์เลี้ยงของผู้ใช้
 * @param {string} userId
 * @param {{ petName?: string|null, petType?: 'dog'|'cat'|null }} updates
 * @returns {object} โปรไฟล์หลังอัปเดต
 */
function setUserPetProfile(userId, updates = {}) {
  if (!userId) return getUserProfile(null);
  const profiles = loadProfiles();
  const current = normalizeProfileEntry(profiles[userId]);

  if (updates.petName !== undefined) {
    current.petName = updates.petName ? String(updates.petName).trim() : null;
  }
  if (updates.petType === 'dog' || updates.petType === 'cat') {
    current.petType = updates.petType;
  } else if (updates.petType === null) {
    current.petType = null;
  }
  current.updatedAt = new Date().toISOString();

  profiles[userId] = current;
  saveProfiles(profiles);
  syncProfileToSupabase(userId, current);
  return current;
}

/**
 * เพิ่มสารก่อภูมิแพ้ให้ผู้ใช้
 * @param {string} userId
 * @param {string[]} newAllergens
 * @param {'dog'|'cat'|null} [detectedPetType]
 * @returns {string[]} รายการสารก่อภูมิแพ้ทั้งหมดหลังอัปเดต
 */
function addUserAllergies(userId, newAllergens, detectedType = null) {
  const profiles = loadProfiles();
  const profile = normalizeProfileEntry(profiles[userId]);

  const current = new Set(profile.allergies || []);
  for (const item of newAllergens) {
    const cleaned = item.trim();
    if (cleaned) current.add(cleaned);
  }

  profile.allergies = Array.from(current);
  // หากมีการตั้งชื่อน้องไว้แล้วแต่ยังไม่เคยระบุชนิดสัตว์ ให้อัปเดตชนิดสัตว์ตามประโยคได้
  if (profile.petName && !profile.petType && (detectedType === 'dog' || detectedType === 'cat')) {
    profile.petType = detectedType;
  }
  profile.updatedAt = new Date().toISOString();

  profiles[userId] = profile;
  saveProfiles(profiles);
  syncProfileToSupabase(userId, profile);

  return profile.allergies;
}

/**
 * ล้างข้อมูลสารก่อภูมิแพ้ของผู้ใช้ (ทั้งหมด หรือเฉพาะรายการ โดยยังคงจำชื่อน้องไว้)
 * @param {string} userId
 * @param {string|null} [specificAllergen]
 * @returns {string[]} รายการที่เหลือ
 */
function clearUserAllergies(userId, specificAllergen = null) {
  const profiles = loadProfiles();
  if (!profiles[userId]) {
    return [];
  }
  const profile = normalizeProfileEntry(profiles[userId]);

  if (!specificAllergen) {
    profile.allergies = [];
  } else {
    profile.allergies = profile.allergies.filter(
      a => a.toLowerCase() !== specificAllergen.trim().toLowerCase()
    );
  }

  profile.updatedAt = new Date().toISOString();
  profiles[userId] = profile;
  saveProfiles(profiles);
  syncProfileToSupabase(userId, profile);
  return profile.allergies;
}

/**
 * ล้างชื่อสัตว์เลี้ยง หรือล้างโปรไฟล์ทั้งหมดของผู้ใช้
 * @param {string} userId
 * @param {boolean} [clearAll=false] - หาก true จะล้างทั้งชื่อ ชนิดสัตว์ และประวัติแพ้ทั้งหมด
 */
function clearUserPetProfile(userId, clearAll = false) {
  const profiles = loadProfiles();
  if (!profiles[userId]) return;
  const profile = normalizeProfileEntry(profiles[userId]);
  profile.petName = null;
  profile.petType = null;
  if (clearAll) {
    profile.allergies = [];
  }
  profile.updatedAt = new Date().toISOString();
  profiles[userId] = profile;
  saveProfiles(profiles);
  syncProfileToSupabase(userId, profile);
}

/**
 * ทำความสะอาดชื่อสัตว์เลี้ยงที่สกัดได้จากประโยค
 * @param {string} rawName
 * @returns {string|null}
 */
function cleanExtractedPetName(rawName) {
  if (!rawName) return null;
  let cleaned = String(rawName)
    .replace(/["'“”‘’()[\]]/g, '')
    .replace(/(?:[\s]+(?:ครับ|ค่ะ|คะ|นะ|นะครับ|นะคะ|จ้า|จ้ะ|จ๋า|ฮะ|เน้อ)|(?:ครับ|ค่ะ|นะครับ|นะคะ))+$/i, '')
    .trim();

  // หากผู้ใช้พิมพ์ว่า "แมวชื่อน้องส้มจี๊ด" ให้ตัดคำนำหน้า "น้อง" ออกเหลือ "ส้มจี๊ด" เพื่อไม่ให้ซ้ำเป็น น้อง "น้องส้มจี๊ด"
  cleaned = cleaned.replace(/^น้อง\s*(?=.{2,})/, '').trim();

  if (!cleaned || cleaned.length > 25) return null;
  const invalidWords = ['อะไร', 'ไหน', 'ไหม', 'มั้ย', 'ป่าว', 'แพ้', 'หมา', 'แมว', 'สุนัข', 'น้อง'];
  if (invalidWords.includes(cleaned.toLowerCase())) return null;

  return cleaned;
}

/**
 * สกัดรายชื่อสารก่อภูมิแพ้จากประโยค เช่น "น้องแพ้ไก่กับนมครับ" -> ["ไก่", "นม"]
 * @param {string} rawAllergenPart
 * @returns {string[]}
 */
function parseAllergensFromText(rawAllergenPart) {
  const cleaned = rawAllergenPart
    .replace(/(?:ครับ|ค่ะ|คะ|นะ|นะครับ|นะคะ|จ้า|ด้วย|มาก|หนักมาก|เลย|นิดหน่อย)/g, ' ')
    .trim();

  // แยกคำด้วยตัวเชื่อม เช่น "กับ", "และ", "แล้วก็", ",", "/" หรือช่องว่าง
  const parts = cleaned
    .split(/(?:แล้วก็|และ|กับ|,|\/|\s+)/)
    .map(s => s.trim().replace(/^แพ้/, '').trim())
    .filter(s => s.length > 0 && !['อาหาร', 'พวก', 'เนื้อ', 'ของ'].includes(s));

  if (parts.length === 0 && cleaned.length > 0) {
    return [cleaned];
  }
  return parts;
}

function getPetTypeLabel(petType) {
  if (petType === 'cat') return 'น้องแมว';
  if (petType === 'dog') return 'น้องหมา';
  return 'น้อง';
}

/**
 * ตรวจสอบและจัดการคำสั่งเกี่ยวกับโปรไฟล์สัตว์เลี้ยง (ชื่อน้อง + ประวัติแพ้อาหาร)
 * @param {string} text - ข้อความที่ผู้ใช้พิมพ์
 * @param {string} userId - LINE User ID
 * @returns {object|null} LINE Message Object หากเป็นคำสั่งจัดการโปรไฟล์/ภูมิแพ้ หรือ null หากเป็นข้อความทั่วไป
 */
function handleAllergyCommand(text, userId) {
  if (!text || !userId) return null;
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  const currentProfile = getUserProfile(userId);
  const detectedType = detectPetType(trimmed);

  // 1. คำสั่งล้างโปรไฟล์ทั้งหมด หรือลบชื่อน้อง
  const resetAllProfilePatterns = [
    'ล้างโปรไฟล์ทั้งหมด',
    'ลบโปรไฟล์ทั้งหมด',
    'ล้างโปรไฟล์น้อง',
    'ลบโปรไฟล์น้อง',
    'รีเซ็ตโปรไฟล์'
  ];
  if (resetAllProfilePatterns.some(p => lower.includes(p))) {
    clearUserPetProfile(userId, true);
    return {
      type: 'text',
      text: 'รีเซ็ตโปรไฟล์ทั้งหมด (ทั้งชื่อน้องและประวัติการแพ้อาหาร) ให้เรียบร้อยแล้วครับ หากต้องการตั้งค่าใหม่ พิมพ์บอกได้เลยนะ เช่น "แมวชื่อส้มจี๊ด แพ้ไก่" ครับ'
    };
  }

  const clearNamePatterns = ['ลบชื่อแมว', 'ลบชื่อหมา', 'ลบชื่อน้อง', 'ล้างชื่อแมว', 'ล้างชื่อหมา', 'ล้างชื่อน้อง'];
  if (clearNamePatterns.some(p => lower.includes(p))) {
    clearUserPetProfile(userId, false);
    return {
      type: 'text',
      text: 'ลบชื่อน้องออกจากระบบให้เรียบร้อยแล้วครับ ถ้าต้องการตั้งชื่อใหม่ พิมพ์บอกได้เลยนะ เช่น "แมวชื่อส้มจี๊ด" ครับ'
    };
  }

  // 2. คำสั่งล้างประวัติการแพ้ทั้งหมด (ยังคงจำชื่อน้องไว้)
  const clearPatterns = [
    'ล้างข้อมูลแพ้',
    'ลบข้อมูลแพ้',
    'ล้างประวัติแพ้',
    'ลบประวัติแพ้',
    'ไม่แพ้อะไรแล้ว',
    'รีเซ็ตข้อมูลแพ้',
    'ยกเลิกประวัติแพ้'
  ];
  if (clearPatterns.some(p => lower.includes(p))) {
    clearUserAllergies(userId);
    const nameCall = currentProfile.petName ? `ของน้อง "${currentProfile.petName}" ` : 'ของน้อง';
    return {
      type: 'text',
      text: pickNaturalText([
        `ล้างประวัติการแพ้อาหาร${nameCall} (รีเซ็ตข้อมูลการแพ้อาหาร) ให้เรียบร้อยแล้วครับ ถ้าต้องการบันทึกใหม่ พิมพ์บอกผมได้เลยนะ เช่น "น้องแพ้ไก่" ครับ`,
        `รีเซ็ตข้อมูลการแพ้อาหาร${nameCall}ให้แล้วนะครับ ตอนนี้โปรไฟล์ไม่มีรายการแพ้อาหารที่บันทึกไว้แล้วครับ`
      ])
    };
  }

  // 3. คำสั่งลบเฉพาะบางรายการ เช่น "ยกเลิกแพ้ไก่", "ลบแพ้นม"
  const escapedCurrentName = currentProfile.petName ? escapeRegExp(currentProfile.petName) : null;
  const removePrefixPattern = escapedCurrentName
    ? `^(?:ยกเลิก|ลบ|เอาออก)[\\s]*(?:ว่า)?(?:น้อง|${escapedCurrentName})?แพ้(.+)$`
    : '^(?:ยกเลิก|ลบ|เอาออก)[\\s]*(?:ว่า)?(?:น้อง)?แพ้(.+)$';
  const removeSpecificMatch = trimmed.match(new RegExp(removePrefixPattern, 'i'));
  if (removeSpecificMatch) {
    const target = removeSpecificMatch[1].replace(/(?:ครับ|ค่ะ|คะ|ออก)/g, '').trim();
    const remaining = clearUserAllergies(userId, target);
    const remainText =
      remaining.length > 0
        ? `รายการที่ยังจำไว้อยู่ตอนนี้คือ: ${remaining.map(a => `"${a}"`).join(', ')} ครับ`
        : 'ตอนนี้ไม่มีรายการแพ้อาหารที่บันทึกไว้แล้วครับ';
    const nameLabel = currentProfile.petName ? `น้อง "${currentProfile.petName}"` : 'น้อง';

    return {
      type: 'text',
      text: `ลบ "${target}" ออกจากประวัติการแพ้ของ${nameLabel}เรียบร้อยแล้วครับ\n(${remainText})`
    };
  }

  // 4. คำสั่งถามชื่อน้อง เช่น "แมวชื่ออะไร", "น้องชื่ออะไร", "จำชื่อแมวได้ไหม", "แมวชื่ออะไรแล้วแพ้อะไร"
  const isAskingName =
    /(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|สัตว์เลี้ยง|น้อง)(?:ของ?(?:ผม|เรา|หนู|เค้า|ฉัน)|ที่บ้าน)?[\s]*ชื่อ(?:ว่า)?อะไร/.test(lower) ||
    /ชื่อ(?:ของ)?(?:น้องหมา|น้องแมว|หมา|สุนัข|แมว|น้อง)[\s]*(?:คือ)?อะไร/.test(lower) ||
    /จำ(?:ได้ไหมว่า)?[\s]*ชื่อ(?:น้องหมา|น้องแมว|หมา|สุนัข|แมว|น้อง)/.test(lower) ||
    /จำชื่อ(?:น้องหมา|น้องแมว|หมา|สุนัข|แมว|น้อง)(?:ของ?(?:ผม|เรา|หนู|เค้า|ฉัน))?ได้(?:ไหม|มั้ย|ป่าว|หรือเปล่า)/.test(lower);

  const viewPatterns = [
    'เช็คประวัติแพ้',
    'ดูประวัติแพ้',
    'ดูรายการแพ้',
    'เช็ครายการแพ้',
    'น้องแพ้อะไรบ้าง',
    'แพ้อะไรบ้าง',
    'แพ้อะไรอยู่',
    'โปรไฟล์แพ้',
    'โปรไฟล์น้อง',
    'โปรไฟล์แมว',
    'โปรไฟล์หมา',
    'เช็คโปรไฟล์',
    'ดูโปรไฟล์',
    'ข้อมูลน้อง'
  ];
  const isAskingAllergyOrProfile =
    viewPatterns.some(p => lower.includes(p)) ||
    /(?:แมว|หมา|สุนัข|น้อง)[\s]*(?:แพ้อะไร)/.test(lower) ||
    (escapedCurrentName && new RegExp(`(?:น้อง)?${escapedCurrentName}[\\s]*แพ้อะไร`, 'i').test(trimmed));

  // กรณีถามชื่อน้องอย่างเดียว (ไม่ได้ถามเรื่องแพ้พ่วงมาด้วย)
  if (isAskingName && !isAskingAllergyOrProfile && !lower.includes('แพ้')) {
    if (!currentProfile.petName) {
      return {
        type: 'text',
        text:
          'ตอนนี้คุณยังไม่ได้บอกชื่อน้องให้ผมจำไว้เลยครับ\n\nพิมพ์บอกชื่อพร้อมสิ่งที่แพ้ไว้ได้เลยนะ เช่น:\n• "แมวชื่อส้มจี๊ด"\n• "แมวชื่อส้มจี๊ด แพ้ไก่กับนม"',
        quickReply: {
          items: [
            {
              type: 'action',
              action: { type: 'message', label: 'เช็คประวัติแพ้', text: 'เช็คประวัติแพ้' }
            }
          ]
        }
      };
    }

    const typeLabel = getPetTypeLabel(currentProfile.petType);
    const allergyLine =
      currentProfile.allergies.length > 0
        ? `\nแพ้อาหาร: ${currentProfile.allergies.map(a => `[${a}]`).join(', ')}`
        : '\n(ยังไม่มีประวัติแพ้อาหารที่บันทึกไว้)';

    return {
      type: 'text',
      text: `จำได้แน่นอนครับ! ${typeLabel}ของคุณชื่อ "${currentProfile.petName}" ครับ${allergyLine}`,
      quickReply: {
        items: [
          {
            type: 'action',
            action: { type: 'message', label: 'ดูโปรไฟล์น้อง', text: 'โปรไฟล์น้อง' }
          }
        ]
      }
    };
  }

  // 5. คำสั่งขอดูโปรไฟล์น้อง / ประวัติการแพ้ปัจจุบัน (รวมถึงกรณีถามควบ "แมวชื่ออะไรแล้วแพ้อะไร")
  if (isAskingAllergyOrProfile || (isAskingName && lower.includes('แพ้'))) {
    const { petName, petType, allergies } = currentProfile;
    const typeLabel = getPetTypeLabel(petType);
    const headerLine = petName
      ? `โปรไฟล์${typeLabel}ชื่อ "${petName}"\n`
      : isAskingName
      ? 'ชื่อน้อง: (ยังไม่ได้ตั้งชื่อ — พิมพ์บอกเช่น "แมวชื่อส้มจี๊ด" ได้เลยครับ)\n'
      : '';
    const callName = petName ? `น้อง "${petName}"` : 'น้อง';

    if (allergies.length === 0) {
      const examplePrefix = petName || 'น้อง';
      return {
        type: 'text',
        text: `${headerLine}ตอนนี้ยังไม่มีบันทึกประวัติการแพ้อาหารของน้องเลยครับ\n\nถ้า${callName}แพ้อะไร พิมพ์บอกผมไว้ได้เลยนะ เช่น:\n• "${examplePrefix}แพ้ไก่"\n• "แพ้นม"\n• "แมวชื่อส้มจี๊ด แพ้ปลา"\nเวลาเช็คอาหารครั้งต่อไป ผมจะคอยเตือนเป็นพิเศษให้ครับ`
      };
    }

    return {
      type: 'text',
      text: `${headerLine}ประวัติการแพ้อาหารของน้องที่ผมจำไว้ตอนนี้:\nแพ้: ${allergies.map(a => `[${a}]`).join(', ')}\n\nเวลาคุณถามเรื่องอาหารที่มีส่วนผสมเหล่านี้ ผมจะขึ้นป้ายเตือนพิเศษให้${callName}ทันทีครับ\n(หากต้องการลบประวัติแพ้ พิมพ์ "ล้างข้อมูลแพ้" ได้เลยนะครับ)`,
      quickReply: {
        items: [
          {
            type: 'action',
            action: {
              type: 'message',
              label: 'ล้างข้อมูลแพ้ทั้งหมด',
              text: 'ล้างข้อมูลแพ้'
            }
          }
        ]
      }
    };
  }

  // ระวังไม่ให้ชนกับประโยคคำถามทั่วไป เช่น "หมากินไก่แล้วแพ้ไหม", "แมวชื่ออะไรกินปลาได้ไหม"
  if (/(?:ไหม|มั้ย|ป่าว|หรือเปล่า|ยังไง|อย่างไร|ทำไง|อะไร)/.test(lower)) {
    return null;
  }

  // 6. คำสั่งตั้งชื่อสัตว์เลี้ยง (รองรับทั้งบอกแค่ชื่อ เช่น "แมวชื่อส้มจี๊ด" และบอกพร้อมสิ่งที่แพ้ เช่น "แมวชื่อส้มจี๊ด แพ้ไก่กับนม")
  const setNameMatch =
    trimmed.match(
      /^(?:จำไว้ว่า|จำว่า|บันทึกว่า|ตั้งค่าว่า|ตั้งชื่อ|เปลี่ยนชื่อ)?[\s]*(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|สัตว์เลี้ยง|เจ้านาย|น้อง)(?:ของ?(?:ผม|เรา|หนู|เค้า|ฉัน)|ที่บ้าน)?[\s]*(?:ชื่อ(?:ว่า|เล่นว่า)?|เป็นชื่อ)[\s]*(.+)$/i
    ) ||
    trimmed.match(
      /^(?:ตั้งชื่อ|เปลี่ยนชื่อ)[\s]*(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|น้อง)?[\s]*(?:ว่า|เป็น)?[\s]+(.+)$/i
    );

  if (setNameMatch) {
    const rawTail = setNameMatch[1].trim();
    const hasNegatedAllergy = /(?:ไม่|ไม่ได้)[\s]*แพ้/.test(rawTail);

    let nameCandidate = rawTail;
    let extractedAllergens = [];

    // ตรวจดูว่ามีการบอกสิ่งที่แพ้พ่วงท้ายมาในประโยคเดียวกันหรือไม่ เช่น "ส้มจี๊ด แพ้ไก่กับนม" หรือ "ส้มจี๊ดแล้วก็แพ้ไก่"
    if (!hasNegatedAllergy) {
      const comboMatch = rawTail.match(
        /^(.+?)(?:[\s,]+|(?:แล้วก็|และ|แถม|ส่วน|โดยที่)[\s]*)(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|น้อง|เค้า|เขา)?[\s]*แพ้(?:อาหาร)?[\s]*(.+)$/i
      );
      if (comboMatch) {
        nameCandidate = comboMatch[1].trim();
        extractedAllergens = parseAllergensFromText(comboMatch[2].trim());
      }
    } else {
      // กรณีพูดว่า "แมวชื่อส้มจี๊ด ไม่แพ้อะไร" ให้ตัดส่วนท้ายออกก่อนเก็บชื่อ
      nameCandidate = rawTail
        .replace(/(?:[\s,]+|(?:แล้วก็|และ|ส่วน)[\s]*)(?:น้อง|แมว|หมา)?(?:ไม่|ไม่ได้)[\s]*แพ้.*$/i, '')
        .trim();
    }

    const cleanedName = cleanExtractedPetName(nameCandidate);
    if (cleanedName) {
      const updatedProfile = setUserPetProfile(userId, {
        petName: cleanedName,
        petType: detectedType || currentProfile.petType
      });
      const typeLabel = getPetTypeLabel(updatedProfile.petType);

      if (extractedAllergens.length > 0) {
        const updatedAllergies = addUserAllergies(userId, extractedAllergens, updatedProfile.petType);
        const allListStr = updatedAllergies.map(a => `[${a}]`).join(', ');
        return {
          type: 'text',
          text: `จำไว้เรียบร้อยแล้วครับ!\n• ชื่อ${typeLabel}: "${cleanedName}"\n• แพ้อาหาร: ${allListStr}\n\nต่อไปเวลาเช็คอาหาร ผมจะช่วยระวังส่วนผสมเหล่านี้ให้น้อง "${cleanedName}" เป็นพิเศษเลยนะครับ`,
          quickReply: {
            items: [
              {
                type: 'action',
                action: { type: 'message', label: 'ดูโปรไฟล์น้อง', text: 'โปรไฟล์น้อง' }
              },
              {
                type: 'action',
                action: { type: 'message', label: 'ล้างข้อมูลแพ้', text: 'ล้างข้อมูลแพ้' }
              }
            ]
          }
        };
      }

      const existingAllergyNote =
        updatedProfile.allergies.length > 0
          ? `\n(ประวัติแพ้อาหารที่จำไว้อยู่: ${updatedProfile.allergies.map(a => `[${a}]`).join(', ')})`
          : `\n\nถ้าน้อง "${cleanedName}" แพ้อาหารอะไร พิมพ์บอกเพิ่มได้เลยนะ เช่น "${cleanedName}แพ้ไก่" ครับ`;

      return {
        type: 'text',
        text: `ยินดีที่ได้รู้จัก${typeLabel}ชื่อ "${cleanedName}" นะครับ! ผมจดจำชื่อน้องไว้เรียบร้อยแล้วครับ${existingAllergyNote}`,
        quickReply: {
          items: [
            {
              type: 'action',
              action: { type: 'message', label: 'ดูโปรไฟล์น้อง', text: 'โปรไฟล์น้อง' }
            }
          ]
        }
      };
    }
  }

  // 7. กรณีพิมพ์มาแค่ "น้องแพ้" / "แมวแพ้" / "<ชื่อน้อง>แพ้" โดยไม่ได้ระบุชนิดอาหาร
  const emptySubjectPattern = escapedCurrentName
    ? `(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|น้อง|${escapedCurrentName})?`
    : '(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|น้อง)?';
  if (
    new RegExp(
      `^(?:จำไว้ว่า|จำว่า|บันทึกว่า|ตั้งค่า|เพิ่ม)?[\\s]*${emptySubjectPattern}[\\s]*แพ้(?:อาหาร)?[\\s]*(?:ครับ|ค่ะ|คะ)?$`,
      'i'
    ).test(trimmed)
  ) {
    const exampleSubject = currentProfile.petName || 'น้อง';
    return {
      type: 'text',
      text: `น้องแพ้อาหารชนิดไหนครับ? พิมพ์บอกผมได้เลยนะ เช่น "${exampleSubject}แพ้ไก่", "แพ้นมวัว" หรือ "แพ้ไก่กับไข่" เดี๋ยวผมจดจำไว้เตือนเวลาเช็คอาหารให้ครับ`
    };
  }

  // 8. คำสั่งบันทึกการแพ้อาหาร เช่น "น้องแพ้ไก่", "แมวแพ้นม", "<ชื่อน้อง>แพ้ปลา", หรือ "แมวแพ้ไก่ ชื่อส้มจี๊ด"
  const addSubjectPattern = escapedCurrentName
    ? `(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|น้อง|(?:น้อง)?${escapedCurrentName})?`
    : '(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|น้อง)?';
  const addMatch = trimmed.match(
    new RegExp(`^(?:จำไว้ว่า|จำว่า|บันทึกว่า|ตั้งค่า|เพิ่ม)?[\\s]*${addSubjectPattern}[\\s]*แพ้[\\s]*(.+)$`, 'i')
  );

  if (addMatch) {
    let rawPart = addMatch[1].trim();
    let reverseExtractedName = null;

    // รองรับกรณีบอกสิ่งที่แพ้ก่อนแล้วตามด้วยชื่อ เช่น "แมวแพ้ไก่ ชื่อส้มจี๊ด"
    const reverseCombo = rawPart.match(
      /^(.+?)(?:[\s,]+|(?:แล้วก็|และ|ส่วน)[\s]*)(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|น้อง)?[\s]*ชื่อ(?:ว่า)?[\s]*(.+)$/i
    );
    if (reverseCombo) {
      rawPart = reverseCombo[1].trim();
      reverseExtractedName = cleanExtractedPetName(reverseCombo[2].trim());
    }

    const extracted = parseAllergensFromText(rawPart);

    if (extracted.length > 0) {
      if (reverseExtractedName) {
        setUserPetProfile(userId, {
          petName: reverseExtractedName,
          petType: detectedType || currentProfile.petType
        });
      }

      const updatedAllergies = addUserAllergies(userId, extracted, detectedType);
      const latestProfile = getUserProfile(userId);
      const callName = latestProfile.petName ? `น้อง "${latestProfile.petName}"` : 'น้อง';
      const addedListStr = extracted.map(a => `"${a}"`).join(', ');
      const allListStr = updatedAllergies.map(a => `[${a}]`).join(', ');

      return {
        type: 'text',
        text: `จดจำไว้เรียบร้อยแล้วครับว่า${callName}แพ้ ${addedListStr}\n\nรายการที่${callName}แพ้ทั้งหมดตอนนี้: ${allListStr}\n\nต่อไปเวลาเช็คอาหารที่มีส่วนผสมนี้ ผมจะช่วยเตือนเป็นพิเศษให้เลยนะครับ (ถ้าอยากล้างประวัติ พิมพ์ "ล้างข้อมูลแพ้" ได้ตลอดเลยนะ)`,
        quickReply: {
          items: [
            {
              type: 'action',
              action: {
                type: 'message',
                label: 'ดูประวัติแพ้ของน้อง',
                text: 'เช็คประวัติแพ้'
              }
            },
            {
              type: 'action',
              action: {
                type: 'message',
                label: 'ล้างข้อมูลแพ้',
                text: 'ล้างข้อมูลแพ้'
              }
            }
          ]
        }
      };
    }
  }

  return null;
}

/**
 * ตรวจสอบว่าอาหารที่กำลังค้นหา มีส่วนผสมตรงกับประวัติการแพ้ของผู้ใช้หรือไม่ (Cross-check)
 * @param {string} userId - LINE User ID
 * @param {object|null} matchedFood - ข้อมูลอาหารจาก foods.json (ถ้ามี)
 * @param {object|null} aiResult - ข้อมูลผลวิเคราะห์จาก Gemini AI (ถ้ามี)
 * @returns {string[]} รายชื่อสารก่อภูมิแพ้ที่ตรวจพบว่าชนกับประวัติของน้อง
 */
function checkAllergyConflict(userId, matchedFood = null, aiResult = null) {
  const userAllergies = getUserAllergies(userId);
  if (!userAllergies || userAllergies.length === 0) {
    return [];
  }

  // รวบรวมคำทั้งหมดที่เกี่ยวข้องกับอาหารชิ้นนี้
  const foodTargets = [];
  if (matchedFood) {
    if (Array.isArray(matchedFood.allergens)) {
      foodTargets.push(...matchedFood.allergens);
    }
    foodTargets.push(matchedFood.name);
    if (Array.isArray(matchedFood.aliases)) {
      foodTargets.push(...matchedFood.aliases);
    }
  }

  if (aiResult) {
    if (aiResult.extractedFoodName) {
      foodTargets.push(aiResult.extractedFoodName);
    }
    if (Array.isArray(aiResult.suspectedIngredients)) {
      foodTargets.push(...aiResult.suspectedIngredients);
    }
  }

  const normalizedTargets = foodTargets.map(t => t.toLowerCase());
  const triggeredAllergies = [];

  for (const userAllergen of userAllergies) {
    const allergenLower = userAllergen.toLowerCase();
    const expandTerms = NORMALIZED_SYNONYMS[allergenLower] || [allergenLower];

    const isMatched = expandTerms.some(term =>
      normalizedTargets.some(target => target.includes(term) || term.includes(target))
    );

    if (isMatched) {
      triggeredAllergies.push(userAllergen);
    }
  }

  return triggeredAllergies;
}

module.exports = {
  getUserProfile,
  setUserPetProfile,
  clearUserPetProfile,
  getUserAllergies,
  addUserAllergies,
  clearUserAllergies,
  handleAllergyCommand,
  checkAllergyConflict,
  profilesReady,
  supabaseEnabled
};
