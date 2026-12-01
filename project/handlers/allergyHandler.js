/**
 * allergyHandler.js - ระบบจัดการโปรไฟล์สัตว์เลี้ยง (รองรับหลายตัวต่อบัญชี + ชื่อน้อง + ประวัติแพ้อาหาร + Supabase Sync)
 *
 * ทำหน้าที่:
 * 1. บันทึก เพิ่ม ลบ และดูข้อมูลสัตว์เลี้ยงได้หลายตัวต่อ userId (แต่ละตัวเก็บ name, type, allergies แยกกัน)
 *    ลงใน data/profiles.json พร้อมซิงก์ขึ้น Supabase (ตาราง pet_profiles) อัตโนมัติ
 * 2. ดักจับคำสั่งภาษาพูดธรรมชาติทุกรูปแบบ เช่น:
 *    - "แมวผมชื่อเดนนิส", "ผมมีแมวชื่อส้มจี๊ด แพ้ไก่", "แมวอีกตัวชื่อถุงทอง แพ้ปลา"
 *    - "แมวผมชื่ออะไร", "ที่บ้านมีแมวชื่ออะไรบ้าง", "แมวผมชื่ออะไรแล้วแพ้อะไร"
 *    - "เดนนิสแพ้กุ้ง", "น้องแพ้ไก่", "เช็คประวัติแพ้", "ล้างข้อมูลแพ้"
 * 3. ตรวจสอบการแพ้ซ้อนทับ (Cross-check) แยกตามตัวที่ถาม หรือตรวจรวมทุกตัวหากไม่ระบุชื่อ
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

const NORMALIZED_SYNONYMS = Object.fromEntries(
  Object.entries(ALLERGEN_SYNONYMS).map(([k, list]) => [k.toLowerCase(), list.map(t => t.toLowerCase())])
);

let profilesCache = null;

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function uniqueStrings(list) {
  const seen = new Set();
  const out = [];
  for (const item of list || []) {
    const trimmed = String(item || '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * ปรับโครงสร้างข้อมูลโปรไฟล์ให้เป็นมาตรฐานเดียวกัน รองรับทั้งสัตว์เลี้ยงตัวเดียวและหลายตัว
 */
function normalizeProfileEntry(entry = {}) {
  let pets = [];
  if (Array.isArray(entry.pets)) {
    for (const p of entry.pets) {
      if (p && typeof p.name === 'string' && p.name.trim()) {
        pets.push({
          name: p.name.trim(),
          type: p.type === 'dog' || p.type === 'cat' ? p.type : null,
          allergies: uniqueStrings(p.allergies)
        });
      }
    }
  }

  // รองรับข้อมูลรูปแบบเดิมที่มีแค่ petName เดี่ยวๆ
  const legacyName = typeof entry.petName === 'string' && entry.petName.trim() ? entry.petName.trim() : null;
  const legacyType = entry.petType === 'dog' || entry.petType === 'cat' ? entry.petType : null;
  const legacyAllergies = uniqueStrings(entry.allergies);

  if (pets.length === 0 && legacyName) {
    pets.push({
      name: legacyName,
      type: legacyType,
      allergies: [...legacyAllergies]
    });
  }

  const lastPet = pets.length > 0 ? pets[pets.length - 1] : null;
  const combinedAllergies =
    pets.length > 0
      ? uniqueStrings([...pets.flatMap(p => p.allergies), ...legacyAllergies])
      : legacyAllergies;

  return {
    petName: lastPet ? lastPet.name : null,
    petType: lastPet ? lastPet.type : legacyType,
    allergies: combinedAllergies,
    pets,
    updatedAt: entry.updatedAt || null
  };
}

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

function saveProfiles(profiles) {
  profilesCache = profiles;
  try {
    fs.writeFileSync(PROFILES_PATH, JSON.stringify(profiles, null, 2), 'utf8');
  } catch (err) {
    console.error('⚠️ Error saving profiles.json:', err.message);
  }
}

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
      pets: Array.isArray(profile.pets) ? profile.pets : [],
      updated_at: profile.updatedAt || new Date().toISOString()
    };
    const res = await fetch(`${SB_URL}/rest/v1/pet_profiles?on_conflict=user_id`, {
      method: 'POST',
      headers: sbHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    return res.ok;
  } catch (err) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function loadProfilesFromSupabase() {
  if (!supabaseEnabled) return 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUPABASE_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetch(
      `${SB_URL}/rest/v1/pet_profiles?select=user_id,pet_name,pet_type,allergies,pets,updated_at`,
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
          pets: row.pets,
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

function getUserProfile(userId) {
  if (!userId) {
    return { petName: null, petType: null, allergies: [], pets: [], updatedAt: null };
  }
  const profiles = loadProfiles();
  return normalizeProfileEntry(profiles[userId]);
}

function getUserAllergies(userId) {
  return getUserProfile(userId).allergies;
}

/**
 * ค้นหาว่าในข้อความมีการเอ่ยชื่อสัตว์เลี้ยงตัวไหนในบ้านหรือไม่
 * @param {string} text
 * @param {object} profile
 * @returns {{ name: string, type: 'dog'|'cat'|null, allergies: string[] } | null}
 */
function findMentionedPet(text, profile) {
  if (!text || !profile || !Array.isArray(profile.pets) || profile.pets.length === 0) {
    return null;
  }
  const trimmed = text.trim();
  const sortedPets = [...profile.pets].sort((a, b) => b.name.length - a.name.length);

  // รอบที่ 1: เช็คตำแหน่งประธานหน้าคำกริยา เช่น "เดนนิสกินส้มได้ไหม" หรือ "น้องส้มแพ้ไก่" (ป้องกันสับสนกรณีอีกตัวชื่อ "ส้ม")
  for (const pet of sortedPets) {
    const esc = escapeRegExp(pet.name);
    if (new RegExp(`(?:น้อง\\s*${esc}|^${esc}(?=\\s*(?:กิน|หม่ำ|เลีย|ทาน|แพ้)))`, 'i').test(trimmed)) {
      return pet;
    }
  }

  // รอบที่ 2: เช็คการปรากฏของชื่อในประโยค (ยกเว้นกรณีพิมพ์ชื่ออาหารสั้นๆ ตรงกับชื่อน้องตัวเดียวโดดๆ เช่น พิมพ์แค่ "ส้ม")
  for (const pet of sortedPets) {
    if (trimmed.toLowerCase() === pet.name.toLowerCase()) continue;
    const esc = escapeRegExp(pet.name);
    if (new RegExp(esc, 'i').test(trimmed)) {
      return pet;
    }
  }

  return null;
}

/**
 * เพิ่มหรืออัปเดตสัตว์เลี้ยงในโปรไฟล์ (รองรับหลายตัวโดยไม่ทับตัวเดิม ยกเว้นชื่อซ้ำหรือสั่งเปลี่ยนชื่อ)
 * @param {string} userId
 * @param {{ petName?: string|null, petType?: 'dog'|'cat'|null, allergiesToAdd?: string[], replaceOldName?: string|null }} updates
 */
function upsertUserPet(userId, updates = {}) {
  if (!userId) return getUserProfile(null);
  const profiles = loadProfiles();
  const profile = normalizeProfileEntry(profiles[userId]);

  const targetName = updates.petName ? String(updates.petName).trim() : null;
  const targetType = updates.petType === 'dog' || updates.petType === 'cat' ? updates.petType : null;
  const newAllergens = uniqueStrings(updates.allergiesToAdd || []);

  if (targetName) {
    let existingIndex = -1;
    if (updates.replaceOldName) {
      existingIndex = profile.pets.findIndex(
        p => p.name.toLowerCase() === updates.replaceOldName.trim().toLowerCase()
      );
    }
    if (existingIndex === -1) {
      existingIndex = profile.pets.findIndex(p => p.name.toLowerCase() === targetName.toLowerCase());
    }

    if (existingIndex >= 0) {
      const existing = profile.pets[existingIndex];
      existing.name = targetName;
      if (targetType) existing.type = targetType;
      if (newAllergens.length > 0) {
        existing.allergies = uniqueStrings([...existing.allergies, ...newAllergens]);
      }
      // ย้ายตัวที่เพิ่งอัปเดตมาไว้ท้ายสุดในฐานะตัวที่เพิ่งพูดถึงล่าสุด
      profile.pets.splice(existingIndex, 1);
      profile.pets.push(existing);
    } else {
      // หากก่อนหน้านี้เคยบันทึกแพ้อาหารไว้โดยยังไม่ได้ตั้งชื่อตัวแรกเลย ให้ผูกประวัติแพ้นั้นเข้ากับตัวแรกได้ทันที
      const inheritedAllergies =
        profile.pets.length === 0 && profile.allergies.length > 0 ? [...profile.allergies] : [];
      profile.pets.push({
        name: targetName,
        type: targetType,
        allergies: uniqueStrings([...inheritedAllergies, ...newAllergens])
      });
    }
  } else if (targetType && profile.pets.length > 0) {
    const lastPet = profile.pets[profile.pets.length - 1];
    if (!lastPet.type) lastPet.type = targetType;
  }

  const normalized = normalizeProfileEntry({
    pets: profile.pets,
    petType: targetType || profile.petType,
    allergies: profile.pets.length > 0 ? [] : profile.allergies,
    updatedAt: new Date().toISOString()
  });

  profiles[userId] = normalized;
  saveProfiles(profiles);
  syncProfileToSupabase(userId, normalized);
  return normalized;
}

function setUserPetProfile(userId, updates = {}) {
  return upsertUserPet(userId, updates);
}

/**
 * เพิ่มสารก่อภูมิแพ้ให้สัตว์เลี้ยง (ระบุชื่อตัวที่ต้องการ หรือเพิ่มให้ตัวล่าสุดหากไม่ระบุชื่อ)
 */
function addUserAllergies(userId, newAllergens, detectedType = null, specificPetName = null) {
  const profiles = loadProfiles();
  const profile = normalizeProfileEntry(profiles[userId]);
  const cleanedNew = uniqueStrings(newAllergens);

  if (specificPetName) {
    const updated = upsertUserPet(userId, {
      petName: specificPetName,
      petType: detectedType,
      allergiesToAdd: cleanedNew
    });
    const matched = updated.pets.find(p => p.name.toLowerCase() === specificPetName.toLowerCase());
    return matched ? matched.allergies : updated.allergies;
  }

  if (profile.pets.length > 0) {
    const targetPet = profile.pets[profile.pets.length - 1];
    targetPet.allergies = uniqueStrings([...targetPet.allergies, ...cleanedNew]);
    if (!targetPet.type && (detectedType === 'dog' || detectedType === 'cat')) {
      targetPet.type = detectedType;
    }
    const normalized = normalizeProfileEntry({
      pets: profile.pets,
      updatedAt: new Date().toISOString()
    });
    profiles[userId] = normalized;
    saveProfiles(profiles);
    syncProfileToSupabase(userId, normalized);
    return targetPet.allergies;
  }

  profile.allergies = uniqueStrings([...profile.allergies, ...cleanedNew]);
  profile.updatedAt = new Date().toISOString();
  profiles[userId] = profile;
  saveProfiles(profiles);
  syncProfileToSupabase(userId, profile);
  return profile.allergies;
}

/**
 * ล้างข้อมูลสารก่อภูมิแพ้ของผู้ใช้ (ทั้งหมด หรือเฉพาะรายการ โดยยังคงจำรายชื่อน้องทุกตัวไว้)
 */
function clearUserAllergies(userId, specificAllergen = null, specificPetName = null) {
  const profiles = loadProfiles();
  if (!profiles[userId]) return [];
  const profile = normalizeProfileEntry(profiles[userId]);

  const filterFn = list =>
    !specificAllergen
      ? []
      : list.filter(a => a.toLowerCase() !== specificAllergen.trim().toLowerCase());

  if (specificPetName && profile.pets.length > 0) {
    const pet = profile.pets.find(p => p.name.toLowerCase() === specificPetName.toLowerCase());
    if (pet) pet.allergies = filterFn(pet.allergies);
  } else {
    for (const pet of profile.pets) {
      pet.allergies = filterFn(pet.allergies);
    }
    profile.allergies = filterFn(profile.allergies);
  }

  const normalized = normalizeProfileEntry({
    pets: profile.pets,
    allergies: profile.pets.length > 0 ? [] : profile.allergies,
    updatedAt: new Date().toISOString()
  });
  profiles[userId] = normalized;
  saveProfiles(profiles);
  syncProfileToSupabase(userId, normalized);
  return normalized.allergies;
}

/**
 * ล้างชื่อสัตว์เลี้ยง (เฉพาะตัว หรือทั้งหมด) หรือล้างโปรไฟล์ทั้งหมดของผู้ใช้
 */
function clearUserPetProfile(userId, clearAll = false, specificPetName = null) {
  const profiles = loadProfiles();
  if (!profiles[userId]) return;
  const profile = normalizeProfileEntry(profiles[userId]);

  if (specificPetName) {
    profile.pets = profile.pets.filter(p => p.name.toLowerCase() !== specificPetName.trim().toLowerCase());
  } else {
    profile.pets = [];
    profile.petName = null;
    profile.petType = null;
  }

  if (clearAll) {
    profile.allergies = [];
  }

  const normalized = normalizeProfileEntry({
    pets: profile.pets,
    allergies: clearAll ? [] : profile.allergies,
    updatedAt: new Date().toISOString()
  });
  profiles[userId] = normalized;
  saveProfiles(profiles);
  syncProfileToSupabase(userId, normalized);
}

function cleanExtractedPetName(rawName) {
  if (!rawName) return null;
  let cleaned = String(rawName)
    .replace(/["'“”‘’()[\]]/g, '')
    .replace(/(?:[\s]+(?:ครับ|ค่ะ|คะ|นะ|นะครับ|นะคะ|จ้า|จ้ะ|จ๋า|ฮะ|เน้อ|เอง)|(?:ครับ|ค่ะ|นะครับ|นะคะ))+$/i, '')
    .trim();

  cleaned = cleaned.replace(/^น้อง\s*(?=.{2,})/, '').trim();

  if (!cleaned || cleaned.length > 25) return null;
  const invalidWords = ['อะไร', 'ไหน', 'ไหม', 'มั้ย', 'ป่าว', 'แพ้', 'หมา', 'แมว', 'สุนัข', 'น้อง', 'กี่ตัว'];
  if (invalidWords.includes(cleaned.toLowerCase())) return null;

  return cleaned;
}

/**
 * รองรับการตั้งชื่อพร้อมกันหลายตัวในประโยคเดียว เช่น "แมวผมชื่อเดนนิสกับส้มจี๊ด"
 */
function parsePetNamesFromText(rawNameCandidate) {
  if (!rawNameCandidate) return [];
  const parts = String(rawNameCandidate)
    .split(/(?:แล้วก็|และ|กับ|,|\/)/)
    .map(part => cleanExtractedPetName(part))
    .filter(Boolean);
  return uniqueStrings(parts);
}

function parseAllergensFromText(rawAllergenPart) {
  const cleaned = rawAllergenPart
    .replace(/(?:ครับ|ค่ะ|คะ|นะ|นะครับ|นะคะ|จ้า|ด้วย|มาก|หนักมาก|เลย|นิดหน่อย)/g, ' ')
    .trim();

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

function formatMultiPetSummary(pets) {
  return pets
    .map((p, idx) => {
      const tLabel = getPetTypeLabel(p.type);
      const algStr =
        p.allergies.length > 0 ? `แพ้: ${p.allergies.map(a => `[${a}]`).join(', ')}` : 'ไม่มีประวัติแพ้อาหาร';
      return `${idx + 1}. ${tLabel} "${p.name}" — ${algStr}`;
    })
    .join('\n');
}

/**
 * ตรวจสอบและจัดการคำสั่งเกี่ยวกับโปรไฟล์สัตว์เลี้ยง (จำชื่อน้องได้หลายตัว + ประวัติแพ้อาหาร)
 */
function handleAllergyCommand(text, userId) {
  if (!text || !userId) return null;
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  const currentProfile = getUserProfile(userId);
  const detectedType = detectPetType(trimmed);
  const mentionedPet = findMentionedPet(trimmed, currentProfile);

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
      text: 'รีเซ็ตโปรไฟล์ทั้งหมด (ทั้งรายชื่อน้องและประวัติการแพ้อาหาร) ให้เรียบร้อยแล้วครับ หากต้องการตั้งค่าใหม่ พิมพ์บอกได้เลยนะ เช่น "แมวผมชื่อเดนนิส แพ้ไก่" ครับ'
    };
  }

  // ลบสัตว์เลี้ยงเฉพาะตัว เช่น "ลบชื่อเดนนิส" หรือลบทั้งหมด เช่น "ลบชื่อแมว"
  const removePetMatch = trimmed.match(/^(?:ลบชื่อ|ล้างชื่อ|ลบโปรไฟล์)[\s]*(.+)$/i);
  if (removePetMatch) {
    const targetRaw = cleanExtractedPetName(removePetMatch[1]);
    if (targetRaw && currentProfile.pets.some(p => p.name.toLowerCase() === targetRaw.toLowerCase())) {
      clearUserPetProfile(userId, false, targetRaw);
      return {
        type: 'text',
        text: `ลบข้อมูลของน้อง "${targetRaw}" ออกจากระบบเรียบร้อยแล้วครับ`
      };
    }
    if (['แมว', 'หมา', 'สุนัข', 'น้อง'].some(w => removePetMatch[1].includes(w))) {
      clearUserPetProfile(userId, false);
      return {
        type: 'text',
        text: 'ลบรายชื่อน้องออกจากระบบให้เรียบร้อยแล้วครับ ถ้าต้องการตั้งชื่อใหม่ พิมพ์บอกได้เลยนะ เช่น "แมวผมชื่อเดนนิส" ครับ'
      };
    }
  }

  // 2. คำสั่งล้างประวัติการแพ้ทั้งหมด (ยังคงจำชื่อน้องทุกตัวไว้)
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
    clearUserAllergies(userId, null, mentionedPet ? mentionedPet.name : null);
    const nameCall = mentionedPet
      ? `ของน้อง "${mentionedPet.name}" `
      : currentProfile.petName
      ? `ของน้อง "${currentProfile.petName}" `
      : 'ของน้อง';
    return {
      type: 'text',
      text: pickNaturalText([
        `ล้างประวัติการแพ้อาหาร${nameCall} (รีเซ็ตข้อมูลการแพ้อาหาร) ให้เรียบร้อยแล้วครับ ถ้าต้องการบันทึกใหม่ พิมพ์บอกผมได้เลยนะ เช่น "น้องแพ้ไก่" ครับ`,
        `รีเซ็ตข้อมูลการแพ้อาหาร${nameCall}ให้แล้วนะครับ ตอนนี้โปรไฟล์ไม่มีรายการแพ้อาหารที่บันทึกไว้แล้วครับ`
      ])
    };
  }

  // 3. คำสั่งลบเฉพาะบางรายการ เช่น "ยกเลิกแพ้ไก่", "ลบแพ้นม"
  const allPetNamesPattern =
    currentProfile.pets.length > 0
      ? `|(?:น้อง)?(?:${currentProfile.pets.map(p => escapeRegExp(p.name)).join('|')})`
      : '';
  const removeSpecificMatch = trimmed.match(
    new RegExp(`^(?:ยกเลิก|ลบ|เอาออก)[\\s]*(?:ว่า)?(?:น้อง${allPetNamesPattern})?[\\s]*แพ้(.+)$`, 'i')
  );
  if (removeSpecificMatch) {
    const target = removeSpecificMatch[1].replace(/(?:ครับ|ค่ะ|คะ|ออก)/g, '').trim();
    const remaining = clearUserAllergies(userId, target, mentionedPet ? mentionedPet.name : null);
    const remainText =
      remaining.length > 0
        ? `รายการที่ยังจำไว้อยู่ตอนนี้คือ: ${remaining.map(a => `"${a}"`).join(', ')} ครับ`
        : 'ตอนนี้ไม่มีรายการแพ้อาหารที่บันทึกไว้แล้วครับ';
    const nameLabel = mentionedPet
      ? `น้อง "${mentionedPet.name}"`
      : currentProfile.petName
      ? `น้อง "${currentProfile.petName}"`
      : 'น้อง';

    return {
      type: 'text',
      text: `ลบ "${target}" ออกจากประวัติการแพ้ของ${nameLabel}เรียบร้อยแล้วครับ\n(${remainText})`
    };
  }

  // 4. คำสั่งถามชื่อน้อง รองรับทุกคำพูด เช่น "แมวผมชื่ออะไร", "แมวของผมชื่ออะไร", "ที่บ้านมีแมวชื่ออะไรบ้าง", "จำชื่อแมวผมได้ไหม"
  const hasFoodVerbBeforeNameQuestion =
    /(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|น้อง)[^?!]{0,15}กิน[^?!]{0,15}ชื่อ/.test(lower);

  const isAskingName =
    !hasFoodVerbBeforeNameQuestion &&
    (/(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|เจ้าเหมียว|เจ้านาย|สัตว์เลี้ยง|หมา|สุนัข|แมว|น้อง)[^?!]{0,25}ชื่อ(?:เล่น)?(?:ว่า|คือ)?อะไร/.test(
      lower
    ) ||
      /ชื่อ(?:ของ)?(?:น้องหมา|น้องแมว|หมา|สุนัข|แมว|สัตว์เลี้ยง|น้อง)[^?!]{0,15}(?:คือ|ว่า)?อะไร/.test(lower) ||
      /จำ(?:ชื่อ)?[^?!]{0,20}(?:น้องหมา|น้องแมว|หมา|สุนัข|แมว|สัตว์เลี้ยง|น้อง)[^?!]{0,15}ได้(?:ไหม|มั้ย|ป่าว|หรือเปล่า)/.test(
        lower
      ) ||
      /(?:ผม|เรา|หนู|ฉัน|เค้า|ที่บ้าน)[\s]*(?:มี|เลี้ยง)[\s]*(?:น้องหมา|น้องแมว|หมา|สุนัข|แมว|สัตว์เลี้ยง|น้อง)[\s]*(?:กี่ตัว|อะไรบ้าง|ชื่ออะไร)/.test(
        lower
      ));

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
    /(?:แมว|หมา|สุนัข|น้อง)[^?!]{0,15}แพ้อะไร/.test(lower) ||
    Boolean(mentionedPet && /แพ้อะไร/.test(lower));

  // กรณีถามชื่อน้องอย่างเดียว (เช่น "แมวผมชื่ออะไร", "ที่บ้านมีแมวชื่ออะไรบ้าง")
  if (isAskingName && !isAskingAllergyOrProfile && !lower.includes('แพ้')) {
    if (currentProfile.pets.length === 0) {
      return {
        type: 'text',
        text:
          'ตอนนี้คุณยังไม่ได้บอกชื่อน้องให้ผมจำไว้เลยครับ\n\nพิมพ์บอกชื่อพร้อมสิ่งที่แพ้ไว้ได้เลยนะ (จำได้หลายตัวเลยครับ) เช่น:\n• "แมวผมชื่อเดนนิส"\n• "แมวชื่อส้มจี๊ด แพ้ไก่"\n• "แมวอีกตัวชื่อถุงทอง แพ้ปลา"',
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

    if (currentProfile.pets.length === 1) {
      const onlyPet = currentProfile.pets[0];
      const typeLabel = getPetTypeLabel(onlyPet.type);
      const allergyLine =
        onlyPet.allergies.length > 0
          ? `\nแพ้อาหาร: ${onlyPet.allergies.map(a => `[${a}]`).join(', ')}`
          : '\n(ยังไม่มีประวัติแพ้อาหารที่บันทึกไว้)';

      return {
        type: 'text',
        text: `จำได้แน่นอนครับ! ${typeLabel}ของคุณชื่อ "${onlyPet.name}" ครับ${allergyLine}`,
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

    return {
      type: 'text',
      text: `จำได้ครบทุกตัวเลยครับ! ตอนนี้คุณบันทึกน้องไว้ทั้งหมด ${currentProfile.pets.length} ตัว:\n${formatMultiPetSummary(
        currentProfile.pets
      )}`,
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

  // 5. คำสั่งขอดูโปรไฟล์น้อง / ประวัติการแพ้ปัจจุบัน (รวมกรณีถามควบ "แมวผมชื่ออะไรแล้วแพ้อะไร")
  if (isAskingAllergyOrProfile || (isAskingName && lower.includes('แพ้'))) {
    // ถ้าระบุถามเฉพาะตัว เช่น "เดนนิสแพ้อะไรบ้าง"
    if (mentionedPet && currentProfile.pets.length > 1) {
      const tLabel = getPetTypeLabel(mentionedPet.type);
      if (mentionedPet.allergies.length === 0) {
        return {
          type: 'text',
          text: `โปรไฟล์${tLabel}ชื่อ "${mentionedPet.name}"\nตอนนี้ยังไม่มีบันทึกประวัติการแพ้อาหารของน้องเลยครับ\n\nถ้าน้อง "${mentionedPet.name}" แพ้อะไร พิมพ์บอกเช่น "${mentionedPet.name}แพ้ไก่" ได้เลยนะครับ`
        };
      }
      return {
        type: 'text',
        text: `โปรไฟล์${tLabel}ชื่อ "${mentionedPet.name}"\nประวัติการแพ้อาหารของน้องที่ผมจำไว้ตอนนี้:\nแพ้: ${mentionedPet.allergies
          .map(a => `[${a}]`)
          .join(', ')}`
      };
    }

    // กรณีเลี้ยงหลายตัว แสดงสรุปรายตัวชัดเจน
    if (currentProfile.pets.length > 1) {
      const hasAnyAllergy = currentProfile.allergies.length > 0;
      const summaryLines = formatMultiPetSummary(currentProfile.pets);
      const statusHeader = hasAnyAllergy
        ? `ประวัติการแพ้อาหารของน้องที่ผมจำไว้ตอนนี้ (${currentProfile.pets.length} ตัว):\n${summaryLines}`
        : `โปรไฟล์สัตว์เลี้ยงของคุณ (${currentProfile.pets.length} ตัว):\n${summaryLines}\n\nตอนนี้ยังไม่มีบันทึกประวัติการแพ้อาหารของน้องเลยครับ`;

      return {
        type: 'text',
        text: `${statusHeader}\n\nเวลาเช็คอาหาร คุณพิมพ์ชื่อน้องนำหน้าได้ เช่น "${currentProfile.pets[0].name}กินอกไก่ต้มได้ไหม" หรือพิมพ์ชื่ออาหารเฉยๆ เพื่อให้ผมเช็คให้ครบทุกตัวได้เลยครับ`,
        quickReply: hasAnyAllergy
          ? {
              items: [
                {
                  type: 'action',
                  action: { type: 'message', label: 'ล้างข้อมูลแพ้ทั้งหมด', text: 'ล้างข้อมูลแพ้' }
                }
              ]
            }
          : undefined
      };
    }

    // กรณีมีตัวเดียว หรือยังไม่ได้ตั้งชื่อ
    const { petName, petType, allergies } = currentProfile;
    const typeLabel = getPetTypeLabel(petType);
    const headerLine = petName
      ? `โปรไฟล์${typeLabel}ชื่อ "${petName}"\n`
      : isAskingName
      ? 'ชื่อน้อง: (ยังไม่ได้ตั้งชื่อ — พิมพ์บอกเช่น "แมวผมชื่อเดนนิส" ได้เลยครับ)\n'
      : '';
    const callName = petName ? `น้อง "${petName}"` : 'น้อง';

    if (allergies.length === 0) {
      const examplePrefix = petName || 'น้อง';
      return {
        type: 'text',
        text: `${headerLine}ตอนนี้ยังไม่มีบันทึกประวัติการแพ้อาหารของน้องเลยครับ\n\nถ้า${callName}แพ้อะไร พิมพ์บอกผมไว้ได้เลยนะ เช่น:\n• "${examplePrefix}แพ้ไก่"\n• "แพ้นม"\n• "แมวผมชื่อเดนนิส แพ้ปลา"\nเวลาเช็คอาหารครั้งต่อไป ผมจะคอยเตือนเป็นพิเศษให้ครับ`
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

  // ระวังไม่ให้ชนกับประโยคคำถามทั่วไป เช่น "หมากินไก่แล้วแพ้ไหม"
  if (/(?:ไหม|มั้ย|ป่าว|หรือเปล่า|ยังไง|อย่างไร|ทำไง|อะไร)/.test(lower)) {
    return null;
  }

  // 6a. คำสั่งเปลี่ยนชื่อตัวเดิม เช่น "เปลี่ยนชื่อเดนนิสเป็นลัคกี้" หรือ "เปลี่ยนชื่อแมวเป็นส้มจี๊ด"
  const renameMatch = trimmed.match(/^(?:เปลี่ยนชื่อ|แก้ชื่อ)[\s]*(.+?)[\s]*(?:เป็น|ว่า)[\s]+(.+)$/i);
  if (renameMatch) {
    const oldTargetRaw = cleanExtractedPetName(renameMatch[1]);
    const newName = cleanExtractedPetName(renameMatch[2]);
    if (newName) {
      const oldNameToReplace =
        oldTargetRaw && currentProfile.pets.some(p => p.name.toLowerCase() === oldTargetRaw.toLowerCase())
          ? oldTargetRaw
          : currentProfile.petName;
      const updated = upsertUserPet(userId, {
        petName: newName,
        petType: detectedType || currentProfile.petType,
        replaceOldName: oldNameToReplace
      });
      return {
        type: 'text',
        text: `อัปเดตชื่อน้องเป็น "${newName}" เรียบร้อยแล้วครับ! (ตอนนี้จำไว้ทั้งหมด ${updated.pets.length} ตัว)`
      };
    }
  }

  // 6b. คำสั่งบอกชื่อสัตว์เลี้ยง รองรับทั้งตัวแรก ตัวถัดไป หรือบอกหลายตัวพร้อมกัน
  // เช่น "แมวผมชื่อเดนนิส", "แมวของผมชื่อเดนนิส", "ผมมีแมวชื่อเดนนิสกับส้มจี๊ด", "แมวอีกตัวชื่อถุงทอง แพ้ปลา"
  const setNameMatch =
    trimmed.match(
      /^(?:จำไว้ว่า|จำว่า|บันทึกว่า|ตั้งค่าว่า|ตั้งชื่อ|ผมบอก(?:ไว้)?ว่า|(?:ผม|เรา|ฉัน|หนู|เค้า|พี่|ที่บ้าน|บ้านผม|บ้านเรา)?[\s]*(?:มี|เลี้ยง))?[\s]*(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|เจ้าเหมียว|เจ้านาย|สัตว์เลี้ยง|หมา|สุนัข|แมว|น้อง)(?:(?!(?:กิน|แพ้|อ้วก|ชัก|ซึม|หนัก))[^?!]){0,20}?ชื่อ(?:เล่น)?(?:ว่า)?[\s]*(.+)$/i
    ) ||
    trimmed.match(
      /^(?:ตั้งชื่อ)[\s]*(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|น้อง)?[\s]*(?:ว่า|เป็น)?[\s]+(.+)$/i
    );

  if (setNameMatch) {
    const rawTail = setNameMatch[1].trim();
    const hasNegatedAllergy = /(?:ไม่|ไม่ได้)[\s]*แพ้/.test(rawTail);

    let nameCandidate = rawTail;
    let extractedAllergens = [];

    if (!hasNegatedAllergy) {
      const comboMatch = rawTail.match(
        /^(.+?)(?:[\s,]+|(?:แล้วก็|และ|แถม|ส่วน|โดยที่)[\s]*)(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|น้อง|เค้า|เขา)?[\s]*แพ้(?:อาหาร)?[\s]*(.+)$/i
      );
      if (comboMatch) {
        nameCandidate = comboMatch[1].trim();
        extractedAllergens = parseAllergensFromText(comboMatch[2].trim());
      }
    } else {
      nameCandidate = rawTail
        .replace(/(?:[\s,]+|(?:แล้วก็|และ|ส่วน)[\s]*)(?:น้อง|แมว|หมา)?(?:ไม่|ไม่ได้)[\s]*แพ้.*$/i, '')
        .trim();
    }

    const parsedNames = parsePetNamesFromText(nameCandidate);
    if (parsedNames.length > 0) {
      let updatedProfile = currentProfile;
      for (const pName of parsedNames) {
        updatedProfile = upsertUserPet(userId, {
          petName: pName,
          petType: detectedType || (parsedNames.length === 1 ? currentProfile.petType : null),
          allergiesToAdd: extractedAllergens
        });
      }

      const typeLabel = getPetTypeLabel(detectedType || updatedProfile.petType);
      const namesLabel = parsedNames.map(n => `"${n}"`).join(', ');
      const totalPetsNote =
        updatedProfile.pets.length > 1
          ? `\n(รวมสัตว์เลี้ยงที่จำไว้ในบ้านตอนนี้ ${updatedProfile.pets.length} ตัว: ${updatedProfile.pets
              .map(p => `"${p.name}"`)
              .join(', ')})`
          : '';

      if (extractedAllergens.length > 0) {
        const targetPetObj = updatedProfile.pets[updatedProfile.pets.length - 1];
        const allListStr = targetPetObj.allergies.map(a => `[${a}]`).join(', ');
        return {
          type: 'text',
          text: `จำไว้เรียบร้อยแล้วครับ!\n• ชื่อ${typeLabel}: ${namesLabel}\n• แพ้อาหาร: ${allListStr}${totalPetsNote}\n\nต่อไปเวลาเช็คอาหาร ผมจะช่วยระวังส่วนผสมเหล่านี้ให้น้อง ${namesLabel} เป็นพิเศษเลยนะครับ`,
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

      return {
        type: 'text',
        text: `ยินดีที่ได้รู้จัก${typeLabel}ชื่อ ${namesLabel} นะครับ! ผมจดจำชื่อน้องไว้เรียบร้อยแล้วครับ${totalPetsNote}\n\nถ้าน้องแพ้อาหารอะไร พิมพ์บอกเพิ่มได้เลยนะ เช่น "${parsedNames[0]}แพ้ไก่" หรือเพิ่มน้องตัวอื่นพิมพ์ "แมวอีกตัวชื่อ..." ได้เลยครับ`,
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
  const emptySubjectPattern = `(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|น้อง${allPetNamesPattern})?`;
  if (
    new RegExp(
      `^(?:จำไว้ว่า|จำว่า|บันทึกว่า|ตั้งค่า|เพิ่ม)?[\\s]*${emptySubjectPattern}[\\s]*แพ้(?:อาหาร)?[\\s]*(?:ครับ|ค่ะ|คะ)?$`,
      'i'
    ).test(trimmed)
  ) {
    const exampleSubject = mentionedPet?.name || currentProfile.petName || 'น้อง';
    return {
      type: 'text',
      text: `น้องแพ้อาหารชนิดไหนครับ? พิมพ์บอกผมได้เลยนะ เช่น "${exampleSubject}แพ้ไก่", "แพ้นมวัว" หรือ "แพ้ไก่กับไข่" เดี๋ยวผมจดจำไว้เตือนเวลาเช็คอาหารให้ครับ`
    };
  }

  // 8. คำสั่งบันทึกการแพ้อาหาร เช่น "น้องแพ้ไก่", "แมวผมแพ้นม", "เดนนิสแพ้ปลา", หรือ "แมวแพ้ไก่ ชื่อส้มจี๊ด"
  const addSubjectPattern = `(?:(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|น้อง)(?:(?:ของ)?(?:ผม|เรา|หนู|เค้า|ฉัน)|ที่บ้าน)?${allPetNamesPattern})?`;
  const addMatch = trimmed.match(
    new RegExp(`^(?:จำไว้ว่า|จำว่า|บันทึกว่า|ตั้งค่า|เพิ่ม)?[\\s]*${addSubjectPattern}[\\s]*แพ้[\\s]*(.+)$`, 'i')
  );

  if (addMatch) {
    let rawPart = addMatch[1].trim();
    let reverseExtractedName = null;

    const reverseCombo = rawPart.match(
      /^(.+?)(?:[\s,]+|(?:แล้วก็|และ|ส่วน)[\s]*)(?:น้องหมา|น้องแมว|ลูกหมา|ลูกแมว|หมา|สุนัข|แมว|น้อง)?[\s]*ชื่อ(?:ว่า)?[\s]*(.+)$/i
    );
    if (reverseCombo) {
      rawPart = reverseCombo[1].trim();
      reverseExtractedName = cleanExtractedPetName(reverseCombo[2].trim());
    }

    const extracted = parseAllergensFromText(rawPart);

    if (extracted.length > 0) {
      const targetPetName = reverseExtractedName || (mentionedPet ? mentionedPet.name : null);
      const updatedPetAllergies = addUserAllergies(userId, extracted, detectedType, targetPetName);
      const latestProfile = getUserProfile(userId);
      const activeName = targetPetName || latestProfile.petName;
      const callName = activeName ? `น้อง "${activeName}"` : 'น้อง';
      const addedListStr = extracted.map(a => `"${a}"`).join(', ');
      const allListStr = updatedPetAllergies.map(a => `[${a}]`).join(', ');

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

function matchAllergensAgainstTargets(allergies, normalizedTargets) {
  const triggered = [];
  for (const userAllergen of allergies || []) {
    const allergenLower = userAllergen.toLowerCase();
    const expandTerms = NORMALIZED_SYNONYMS[allergenLower] || [allergenLower];
    const isMatched = expandTerms.some(term =>
      normalizedTargets.some(target => target.includes(term) || term.includes(target))
    );
    if (isMatched) {
      triggered.push(userAllergen);
    }
  }
  return triggered;
}

/**
 * ตรวจสอบว่าอาหารที่กำลังค้นหา ตรงกับประวัติการแพ้ของสัตว์เลี้ยงตัวที่ถาม (หรือตัวใดตัวหนึ่งในบ้าน) หรือไม่
 * @param {string} userId
 * @param {object|null} matchedFood
 * @param {object|null} aiResult
 * @param {string|null} [specificPetName] - หากระบุชื่อน้อง จะตรวจเฉพาะของน้องตัวนั้น
 * @returns {string[]} รายชื่อสารก่อภูมิแพ้ที่ตรวจพบ
 */
function checkAllergyConflict(userId, matchedFood = null, aiResult = null, specificPetName = null) {
  const profile = getUserProfile(userId);
  let targetAllergies = profile.allergies;

  if (specificPetName && profile.pets.length > 0) {
    const pet = profile.pets.find(p => p.name.toLowerCase() === specificPetName.toLowerCase());
    if (pet) {
      targetAllergies = pet.allergies;
    }
  }

  if (!targetAllergies || targetAllergies.length === 0) {
    return [];
  }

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
  return matchAllergensAgainstTargets(targetAllergies, normalizedTargets);
}

/**
 * คืนรายชื่อน้องๆ ที่แพ้อาหารชิ้นนี้ (กรณีเลี้ยงหลายตัวแต่ผู้ใช้ถามเช็คอาหารโดยไม่ได้ระบุชื่อตัวไหน)
 */
function getAffectedPetsForFood(userId, matchedFood = null, aiResult = null, filterPetType = null) {
  const profile = getUserProfile(userId);
  if (!profile.pets || profile.pets.length === 0) return [];

  const foodTargets = [];
  if (matchedFood) {
    if (Array.isArray(matchedFood.allergens)) foodTargets.push(...matchedFood.allergens);
    foodTargets.push(matchedFood.name);
    if (Array.isArray(matchedFood.aliases)) foodTargets.push(...matchedFood.aliases);
  }
  if (aiResult) {
    if (aiResult.extractedFoodName) foodTargets.push(aiResult.extractedFoodName);
    if (Array.isArray(aiResult.suspectedIngredients)) foodTargets.push(...aiResult.suspectedIngredients);
  }
  const normalizedTargets = foodTargets.map(t => t.toLowerCase());

  const affected = [];
  for (const pet of profile.pets) {
    if (filterPetType && pet.type && pet.type !== filterPetType) continue;
    const triggered = matchAllergensAgainstTargets(pet.allergies, normalizedTargets);
    if (triggered.length > 0) {
      affected.push({ name: pet.name, type: pet.type, triggered });
    }
  }
  return affected;
}

module.exports = {
  getUserProfile,
  setUserPetProfile,
  upsertUserPet,
  clearUserPetProfile,
  findMentionedPet,
  getAffectedPetsForFood,
  getUserAllergies,
  addUserAllergies,
  clearUserAllergies,
  handleAllergyCommand,
  checkAllergyConflict,
  profilesReady,
  supabaseEnabled
};
