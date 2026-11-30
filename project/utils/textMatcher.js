/**
 * textMatcher.js - ฟังก์ชันช่วยค้นหาและตัดคำอาหาร
 */

const { foods } = require('../utils/foodStore');
const { normalizeThaiTypos, toThaiPhonetic } = require('./thaiTypoNormalizer');

// คำที่ไม่จำเป็นหรือคำถามที่ผู้ใช้มักพิมพ์ติดมา
const STOP_WORDS = [
  'กินได้ไหมคะ', 'กินได้ไหมครับ', 'กินได้มั้ยคะ', 'กินได้มั้ยครับ',
  'กินได้ไหม', 'กินได้มั้ย', 'กินได้ป่าว', 'กินได้รึเปล่า', 'กินได้หรือเปล่า',
  'อันตรายไหม', 'อันตรายมั้ย', 'เป็นอะไรไหม', 'เป็นไรไหม', 'ให้กินได้ไหม',
  'ได้ไหมคะ', 'ได้ไหมครับ', 'ได้มั้ยคะ', 'ได้มั้ยครับ',
  'ได้ไหม', 'ได้มั้ย', 'ได้ป่าว', 'ได้รึเปล่า', 'ได้หรือเปล่า', 'ไหมครับ', 'ไหมคะ', 'มั้ยครับ', 'มั้ยคะ',
  'หมากิน', 'สุนัขกิน', 'น้องหมากิน', 'แมวกิน', 'น้องแมวกิน', 'ลูกหมากิน', 'ลูกแมวกิน',
  'น้องหมา', 'น้องแมว', 'ลูกหมา', 'ลูกแมว', 'หมา', 'สุนัข', 'แมว',
  'ช่วยดูหน่อย', 'เช็คหน่อย', 'อยากรู้ว่า', 'ถามหน่อย', 'ตรวจ', 'อาหาร', 'กิน', 'ครับ', 'ค่ะ'
];

// คำอาหารเฉพาะที่มีชื่อคล้ายหรือมีคำย่อยของอาหารในฐานข้อมูล แต่เป็นคนละชนิดกัน (ไม่ให้จับคู่ผิดด้วย Substring)
const SUBSTRING_CONFLICTS = [
  { conflictWord: 'มะม่วงหิมพานต์', blockedId: 'mango' },
  { conflictWord: 'เม็ดมะม่วง', blockedId: 'mango' },
  { conflictWord: 'ชมพู่มะเหมี่ยว', blockedId: 'mango' },
  { conflictWord: 'มะขามเทศ', blockedId: 'tamarind' },
  { conflictWord: 'สับปะรดสี', blockedId: 'pineapple' },
  { conflictWord: 'กระเทียมโทน', blockedId: 'onion_garlic' }
];
const PROTECTED_COMPOUND_WORDS = [
  'หมากฝรั่งไร้น้ำตาล',
  'หมากฝรั่งน้ำตาลเทียม',
  'หมากฝรั่ง',
  'หมาล่า',
  'หมามุ่ย',
  'หญ้าแมว',
  'ตำแยแมว',
  'นมแมว'
];

// เรียงลำดับคำที่มีความยาวมากไปน้อยครั้งเดียวตอนโหลดโมดูล เพื่อไม่ให้ตัดคำสั้นก่อน
const SORTED_STOP_WORDS = [...STOP_WORDS].sort((a, b) => b.length - a.length);
const CONFLICT_BLOCKED_IDS = new Set(SUBSTRING_CONFLICTS.map(c => c.blockedId));

let indexedCount = -1;
let indexedLastId = null;
let cachedIndex = null;

function getSearchIndex() {
  const lastId = foods.length > 0 ? foods[foods.length - 1].id : null;
  if (cachedIndex && foods.length === indexedCount && lastId === indexedLastId) {
    return cachedIndex;
  }

  const exactMap = new Map();
  const candidates = [];

  for (const item of foods) {
    const hasConflictRule = CONFLICT_BLOCKED_IDS.has(item.id);
    const terms = [item.name, ...(Array.isArray(item.aliases) ? item.aliases : [])];
    for (const rawTerm of terms) {
      const term = String(rawTerm).toLowerCase();
      if (!exactMap.has(term)) {
        exactMap.set(term, item);
      }
      candidates.push({
        term,
        item,
        normTerm: normalizeForFuzzy(term),
        phonTerm: toThaiPhonetic(term),
        hasConflictRule
      });
    }
  }

  candidates.sort((a, b) => b.term.length - a.term.length);
  indexedCount = foods.length;
  indexedLastId = lastId;
  cachedIndex = { exactMap, candidates };
  return cachedIndex;
}

/**
 * ตรวจจับประเภทสัตว์เลี้ยงจากข้อความ
 * @param {string} text 
 * @returns {'dog' | 'cat' | null}
 */
function detectPetType(text) {
  let lower = normalizeThaiTypos(text).toLowerCase();
  for (const compound of PROTECTED_COMPOUND_WORDS) {
    if (lower.includes(compound)) {
      lower = lower.split(compound).join(' ');
    }
  }

  const dogPatterns = ['หมา', 'สุนัข', 'น้องหมา', 'ลูกหมา', 'โฮ่ง', 'dog', 'puppy'];
  const catPatterns = ['แมว', 'น้องแมว', 'ลูกแมว', 'เหมียว', 'cat', 'kitten'];

  const hasDog = dogPatterns.some(p => lower.includes(p));
  const hasCat = catPatterns.some(p => lower.includes(p));

  if (hasDog && !hasCat) return 'dog';
  if (hasCat && !hasDog) return 'cat';
  return null;
}

/**
 * คลีนข้อความเพื่อดึงชื่ออาหารออกมา
 * @param {string} text 
 * @returns {string}
 */
function cleanFoodQuery(text) {
  let cleaned = normalizeThaiTypos(text).trim();

  // แทนที่คำประสมด้วย Placeholder ชั่วคราวก่อนตัด STOP_WORDS
  const placeholders = [];
  for (let i = 0; i < PROTECTED_COMPOUND_WORDS.length; i++) {
    const word = PROTECTED_COMPOUND_WORDS[i];
    if (cleaned.includes(word)) {
      const token = `__PROTECTED_${i}__`;
      placeholders.push({ token, word });
      cleaned = cleaned.split(word).join(token);
    }
  }

  for (const word of SORTED_STOP_WORDS) {
    if (cleaned.includes(word)) {
      cleaned = cleaned.split(word).join(' ');
    }
  }

  // คืนค่าคำประสมกลับคืนมา
  for (const { token, word } of placeholders) {
    cleaned = cleaned.split(token).join(word);
  }

  return cleaned.replace(/เเ/g, 'แ').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * ปรับรูปคำภาษาไทยเพื่อเปรียบเทียบคำที่สะกดเพี้ยน/วรรณยุกต์ผิด/พิมพ์ซ้ำตัวท้าย
 * @param {string} str
 * @returns {string}
 */
function normalizeForFuzzy(str) {
  return normalizeThaiTypos(str)
    .toLowerCase()
    .replace(/[\u0E47-\u0E4C]/g, '') // ตัดไม้ไต่คู้ วรรณยุกต์ และตัวการันต์ออกชั่วคราวเพื่อเทียบโครงคำ
    .replace(/(.)\1+/g, '$1') // ตัดตัวอักษรซ้ำติดกัน เช่น "องุ่นน" -> "องุน", "ช็อกกกโกแลต" -> "ชอกโกแลต"
    .trim();
}

/**
 * คำนวณระยะห่างการสะกดคำ (Levenshtein Edit Distance) แบบ 1D Rolling Array + Early Exit
 * @param {string} a
 * @param {string} b
 * @param {number} [maxDist=Infinity]
 * @returns {number}
 */
function levenshteinDistance(a, b, maxDist = Infinity) {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;

  let prevRow = new Array(n + 1);
  let currRow = new Array(n + 1);
  for (let j = 0; j <= n; j++) prevRow[j] = j;

  for (let i = 1; i <= m; i++) {
    currRow[0] = i;
    let rowMin = i;
    const chA = a[i - 1];
    for (let j = 1; j <= n; j++) {
      const cost = chA === b[j - 1] ? 0 : 1;
      const val = Math.min(
        prevRow[j] + 1,
        currRow[j - 1] + 1,
        prevRow[j - 1] + cost
      );
      currRow[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prevRow;
    prevRow = currRow;
    currRow = tmp;
  }
  return prevRow[n];
}

/**
 * ค้นหาอาหารจาก foods.json (รองรับทั้งตรงตัว, คำย่อย และการพิมพ์ผิด/สะกดเพี้ยน)
 * @param {string} query 
 * @returns {object|null}
 */
function findFood(query) {
  if (!query || query.length === 0) return null;

  const raw = normalizeThaiTypos(query).toLowerCase().trim();
  const cleaned = cleanFoodQuery(query);
  const { exactMap, candidates } = getSearchIndex();

  // 1. ค้นหาแบบตรงตัวก่อน O(1) (Exact match กับ name หรือ alias)
  const exactMatch = exactMap.get(raw) || exactMap.get(cleaned);
  if (exactMatch) {
    return exactMatch;
  }

  // 2. ค้นหาแบบบางส่วน (Substring Match) โดยเรียงจากคำค้นที่ยาวที่สุดก่อน (เช่น "กระดูกไก่ต้ม" ต้องชนะ "ไก่ต้ม")
  for (const { term, item, hasConflictRule } of candidates) {
    if (hasConflictRule && SUBSTRING_CONFLICTS.some(c => c.blockedId === item.id && raw.includes(c.conflictWord))) {
      continue;
    }
    if (term.length <= 2) {
      if (raw === term || cleaned === term) {
        return item;
      }
      continue;
    }
    if (raw.includes(term) || (cleaned.length >= 3 && cleaned.includes(term))) {
      return item;
    }
  }

  // 3. ค้นหาแบบอนุโลมคำพิมพ์ผิด (Fuzzy & Thai Phonetic Match) ใช้ค่าที่คำนวณล่วงหน้าแล้ว
  const targetQuery = cleaned.length >= 3 ? cleaned : raw;
  const normQuery = normalizeForFuzzy(targetQuery);
  const phonQuery = toThaiPhonetic(targetQuery);

  if (normQuery.length >= 3) {
    let bestMatch = null;
    let bestDist = Infinity;

    for (const { item, normTerm, phonTerm, hasConflictRule } of candidates) {
      if (hasConflictRule && SUBSTRING_CONFLICTS.some(c => c.blockedId === item.id && raw.includes(c.conflictWord))) {
        continue;
      }
      if (normTerm.length < 3) continue;

      // 3a. กรณีตัดวรรณยุกต์/สระซ้ำแล้วตรงกันเป๊ะ (เช่น "ช๊อกโกเเลตต" vs "ช็อกโกแลต")
      if (normQuery === normTerm || (normTerm.length >= 4 && normQuery.includes(normTerm))) {
        return item;
      }

      // 3b. กรณีเสียงพ้อง (Thai Phonetic Key) ตรงกันเป๊ะสำหรับคำ 2 พยางค์ขึ้นไป (เช่น "ชอกโกแลด" == "ช็อกโกแลต", "บร็อคโคลี่" == "บรอกโคลี", "ลูกเกต" == "ลูกเกด")
      if (phonTerm.length >= 4 && (phonQuery === phonTerm || (phonTerm.length >= 5 && phonQuery.includes(phonTerm)))) {
        return item;
      }

      // 3c. คำนวณ Edit Distance บนรูปคำที่ตัดวรรณยุกต์แล้ว (ต้องขึ้นต้นด้วยเสียงพยัญชนะกลุ่มเดียวกัน เพื่อไม่ให้คำคนละชนิดอย่าง "อัลมอนด์" ไปชนกับ "แซลมอน")
      const maxAllowedDist = normTerm.length >= 6 ? 2 : normTerm.length >= 4 ? 1 : 0;
      const sameInitialGroup = phonQuery.length > 0 && phonTerm.length > 0 && phonQuery[0] === phonTerm[0];
      if (sameInitialGroup && maxAllowedDist > 0 && Math.abs(normQuery.length - normTerm.length) <= maxAllowedDist) {
        const dist = levenshteinDistance(normQuery, normTerm, maxAllowedDist);
        if (dist <= maxAllowedDist && dist < bestDist) {
          bestDist = dist;
          bestMatch = item;
        }
      }
    }

    if (bestMatch) {
      return bestMatch;
    }
  }

  return null;
}

module.exports = {
  detectPetType,
  cleanFoodQuery,
  findFood
};
