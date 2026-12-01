/**
 * foodHandler.js - จัดการคำขอเช็คอาหารและสถานะผู้ใช้ด้วยระบบ Hybrid (AI + Database)
 * 
 * ลำดับการทำงาน (Hybrid Architecture):
 * 1. ตรวจจับคำทักทาย/ขอบคุณ/ถามวิธีใช้ เพื่อตอบกลับอย่างเป็นธรรมชาติเหมือนคุยกับคนจริงๆ
 * 2. Local Fast-Path: ลองค้นหาแบบตรงตัวจาก foods.json ก่อนเพื่อความแม่นยำและรวดเร็ว
 * 3. Gemini AI Hybrid:
 *    - หากเปิดใช้งาน GEMINI_API_KEY:
 *      a) ถ้าระบบ Local เจออาหารในฐานข้อมูล -> ให้ AI ช่วยสร้างคำอธิบายเสริมที่เป็นมิตร (RAG Grounded Response)
 *      b) ถ้าระบบ Local ไม่เจอ (เช่น ประโยคซับซ้อน หรือเมนูอย่าง "บราวนี่", "ชานมไข่มุก") -> ให้ AI ช่วยสกัดชื่ออาหาร จับคู่กับ id ใน foods.json หรือวิเคราะห์ส่วนผสมที่ต้องระวัง (AI Ingredient Warning)
 * 4. Safe Fallback: หากไม่ได้ใส่คีย์ AI หรือ AI ล่ม ระบบจะทำงานด้วยฐานข้อมูล Local 100% โดยไม่พัง
 */

const { foods } = require('../utils/foodStore');
const { detectPetType, cleanFoodQuery, findFood } = require('../utils/textMatcher');
const { normalizeThaiTypos } = require('../utils/thaiTypoNormalizer');
const { isGeminiConfigured, analyzeFoodWithGemini } = require('../utils/geminiService');
const { researchAndSaveFood } = require('../utils/researchService');
const { handleEmergencyCheck } = require('./emergencyHandler');
const {
  getUserProfile,
  setUserPetProfile,
  findMentionedPet,
  getAffectedPetsForFood,
  handleAllergyCommand,
  checkAllergyConflict
} = require('./allergyHandler');
const { handlePortionCommand } = require('./portionHandler');
const {
  createFoodResultFlex,
  createAiIngredientWarningFlex,
  createAskPetQuickReply,
  createNotFoundMessage,
  pickNaturalText
} = require('../flex/templates');

// เก็บสถานะชนิดสัตว์ล่าสุดของผู้ใช้แต่ละคนในหน่วยความจำ (userId -> 'dog' | 'cat') จำกัดสูงสุด 5,000 บัญชี
const userPetMemory = new Map();
const MAX_PET_MEMORY = 5000;

function setBoundedMap(map, key, value, maxSize = MAX_PET_MEMORY) {
  if (!map.has(key) && map.size >= maxSize) {
    map.delete(map.keys().next().value);
  }
  map.set(key, value);
}

const GREETINGS = ['สวัสดี', 'หวัดดี', 'ดีครับ', 'ดีค่ะ', 'สวัสดีครับ', 'สวัสดีค่ะ', 'หวัดดีครับ', 'หวัดดีค่ะ', 'ฮัลโหล', 'hello', 'hi', 'ทักทาย'];
const GREETING_REPLIES = [
  'สวัสดีครับ วันนี้อยากเช็คอาหารหรือขนมชิ้นไหนให้น้องหมาหรือน้องแมว พิมพ์ชื่อบอกผมได้เลยนะ',
  'หวัดดีครับ มีเมนูไหนไม่แน่ใจว่าน้องกินได้ไหม พิมพ์ถามมาได้เลยนะครับ เดี๋ยวช่วยเช็คให้'
];
const THANKS = ['ขอบคุณ', 'ขอบใจ', 'แต้งกิ้ว', 'thank', 'thanks', 'ขอบคุณครับ', 'ขอบคุณค่ะ'];
const THANK_REPLIES = [
  'ยินดีมากๆ เลยครับ ถ้ามีอาหารชิ้นไหนอยากเช็คให้น้องอีก ทักมาถามได้ตลอดเลยนะ',
  'ด้วยความยินดีเลยครับ มีอะไรสงสัยเพิ่มเติมถามได้เสมอครับ'
];
const VOICE_HELPS = ['สั่งด้วยเสียง', 'พูดเอาได้ไหม', 'ส่งเสียงได้ไหม', 'ข้อความเสียง', 'ใช้เสียงยังไง', 'อัดเสียง'];
const HELPS = ['ทำอะไรได้บ้าง', 'วิธีใช้', 'ใช้งานยังไง', 'ช่วยอะไรได้บ้าง', 'เมนู', 'help'];
const EMPTY_PROMPTS = [
  'บอกชื่ออาหารหรือขนมที่อยากเช็คให้หน่อยน้า เช่น "ช็อกโกแลต", "องุ่น", "อกไก่ต้ม" หรือ "ชานมไข่มุก" เดี๋ยวผมช่วยเช็คให้ทันทีเลยครับ',
  'อยากเช็คเมนูไหนให้น้องดีครับ? พิมพ์ชื่ออาหารมาได้เลยนะ เช่น "หมากินแอปเปิ้ลได้ไหม" หรือ "ชีส" ครับ'
];

/**
 * ตรวจสอบข้อความทักทาย ขอบคุณ หรือถามวิธีใช้ทั่วไป เพื่อตอบกลับอย่างเป็นธรรมชาติ
 * @param {string} text
 * @returns {string|null}
 */
function checkCasualChat(text) {
  const lower = text.trim().toLowerCase();

  if (GREETINGS.some(g => lower === g || lower.startsWith(g + ' '))) {
    return pickNaturalText(GREETING_REPLIES);
  }

  if (THANKS.some(t => lower.includes(t))) {
    return pickNaturalText(THANK_REPLIES);
  }

  if (VOICE_HELPS.some(v => lower.includes(v))) {
    return 'คุณสามารถสั่งงานผมด้วยเสียงได้ 2 วิธีเลยครับ:\n\n1. กดปุ่มรูปไมโครโฟนบนแป้นพิมพ์คีย์บอร์ดมือถือ (Voice Typing) แล้วพูดชื่ออาหารได้เลย (เร็วและแม่นยำมาก)\n2. กดอัดคลิปเสียง (Voice Note) ส่งมาในแชท LINE โดยตรง เพื่อให้ระบบช่วยถอดเสียงภาษาไทยและเช็คอาหารให้อัตโนมัติครับ';
  }

  if (HELPS.some(h => lower.includes(h))) {
    return 'ผมช่วยดูแลเรื่องอาหารให้น้องหมาและน้องแมวได้ครบเลยครับ:\n\n1. เช็คอาหาร: พิมพ์ชื่ออาหาร เช่น "ช็อกโกแลต", "หมากินองุ่นได้ไหม"\n2. จำชื่อและประวัติแพ้อาหาร: พิมพ์บอก เช่น "แมวชื่อส้มจี๊ด แพ้ไก่", "แมวชื่ออะไร", "เช็คประวัติแพ้"\n3. คำนวณปริมาณอาหาร: พิมพ์ "คำนวณอาหาร" หรือ "คำนวณอาหารหมาโต 10 กก."\n4. สั่งงานด้วยเสียง: กดไมค์บนคีย์บอร์ดมือถือ หรือส่งคลิปเสียงเข้ามาได้เลย\n5. ช่วยเหลือฉุกเฉิน: ถ้าน้องเผลอกินไปแล้วหรือป่วย พิมพ์บอกได้ทันทีเลยครับ';
  }

  return null;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * ประมวลผลข้อความตรวจสอบอาหาร (รองรับทั้งโหมด Hybrid AI + Database และโหมด Local Fallback)
 * @param {string} text - ข้อความที่ผู้ใช้พิมพ์
 * @param {string} userId - LINE User ID
 * @returns {Promise<object>} LINE Message object สำหรับใช้ตอบกลับ
 */
async function handleFoodCheck(rawText, userId) {
  // ปรับแก้คำพิมพ์ผิดภาษาไทยเบื้องต้นก่อนส่งเข้าทุกโมดูล (เช่น "หมายถุึง" -> "หมายถึง", "กินได้ไหท" -> "กินได้ไหม", "คำนวน" -> "คำนวณ")
  const text = normalizeThaiTypos(rawText);
  let userProfile = getUserProfile(userId);

  // หากผู้ใช้เคยตั้งชื่อและชนิดสัตว์ไว้ในโปรไฟล์ถาวร ให้กู้คืนเข้า Memory อัตโนมัติแม้เซิร์ฟเวอร์เพิ่งรีสตาร์ต
  if (userId && userProfile.petName && userProfile.petType && !userPetMemory.has(userId)) {
    setBoundedMap(userPetMemory, userId, userProfile.petType);
  }

  // 0. ตรวจสอบภาวะฉุกเฉินก่อนเป็นอันดับแรก (Phase 2)
  const emergencyReply = await handleEmergencyCheck(text, userId, userPetMemory);
  if (emergencyReply) {
    return emergencyReply;
  }

  // 0.1 ตรวจสอบคำสั่งบันทึก/เช็ค/ลบชื่อสัตว์เลี้ยงและประวัติการแพ้อาหาร (Phase 3)
  const detectedPetInText = detectPetType(text);
  if (detectedPetInText && userId) {
    setBoundedMap(userPetMemory, userId, detectedPetInText);
  }
  const allergyReply = handleAllergyCommand(text, userId);
  if (allergyReply) {
    userProfile = getUserProfile(userId);
    if (userId && userProfile.petName && !userProfile.petType && userPetMemory.has(userId)) {
      setUserPetProfile(userId, { petType: userPetMemory.get(userId) });
    }
    return allergyReply;
  }

  // 0.2 ตรวจสอบโหมดคำนวณปริมาณอาหารตามน้ำหนักและช่วงวัย (Phase 4)
  const portionReply = handlePortionCommand(text, userId, userPetMemory);
  if (portionReply) {
    return portionReply;
  }

  // 0.3 ตรวจสอบว่าเป็นคำทักทาย ขอบคุณ หรือถามวิธีใช้หรือไม่
  const casualReply = checkCasualChat(text);
  if (casualReply) {
    return {
      type: 'text',
      text: casualReply
    };
  }

  const mentionedPet = findMentionedPet(text, userProfile);
  let petType = detectedPetInText || (mentionedPet ? mentionedPet.type : null);

  // ตรวจสอบกรณีที่มาจากการกดปุ่ม Quick Reply เช่น "หมา: ช็อกโกแลต" หรือ "แมว: ชีส"
  let queryText = text;
  if (text.startsWith('หมา:') || text.startsWith('สุนัข:')) {
    petType = 'dog';
    queryText = text.replace(/^(หมา|สุนัข):\s*/, '');
  } else if (text.startsWith('แมว:')) {
    petType = 'cat';
    queryText = text.replace(/^แมว:\s*/, '');
  }

  // หากผู้ใช้เรียกชื่อน้องนำหน้าประโยคถามอาหาร เช่น "เดนนิสกินอกไก่ต้มได้ไหม" ให้ตัดชื่อน้องหน้าคำกริยาออกเพื่อค้นหาอาหารได้แม่นยำ
  if (Array.isArray(userProfile.pets) && userProfile.pets.length > 0) {
    const sortedNames = [...userProfile.pets]
      .map(p => p.name)
      .sort((a, b) => b.length - a.length)
      .map(n => escapeRegExp(n));
    queryText = queryText.replace(
      new RegExp(`^(?:น้อง\\s*)?(?:${sortedNames.join('|')})(?=\\s*(?:กิน|หม่ำ|เลีย|ทาน))`, 'i'),
      ''
    );
  }

  // ดึงความจำเดิมของผู้ใช้ (จาก Session Memory หรือจากโปรไฟล์ที่ตั้งชื่อไว้)
  const rememberedPet =
    (userId && userPetMemory.has(userId) ? userPetMemory.get(userId) : null) ||
    (userProfile.petName ? userProfile.petType : null);
  if (!petType && rememberedPet) {
    petType = rememberedPet;
  }

  // คลีนข้อความเพื่อดึงชื่ออาหารเบื้องต้น
  const cleanedFoodName = cleanFoodQuery(queryText);

  if (!cleanedFoodName || cleanedFoodName.length === 0) {
    // บันทึกชนิดสัตว์ไว้ถ้าผู้ใช้พิมพ์มาแค่ "น้องหมา" หรือ "แมวกินได้ไหม"
    if (petType && userId) {
      setBoundedMap(userPetMemory, userId, petType);
    }
    return {
      type: 'text',
      text: pickNaturalText(EMPTY_PROMPTS)
    };
  }

  // ขั้นที่ 1: ค้นหาในฐานข้อมูล foods.json ด้วยระบบ Local Matcher ก่อน (Fast-Path 0ms ไม่เสียโควตา AI)
  let matchedFood = findFood(cleanedFoodName);
  let aiResult = null;

  // หากยังไม่ทราบชนิดสัตว์ (หมา/แมว) และไม่ใช่การกดปุ่ม Quick Reply ให้ถามชนิดสัตว์ก่อนทันที (0ms ประหยัดโควตา AI 50%!)
  if (!matchedFood && !petType) {
    return createAskPetQuickReply(cleanedFoodName);
  }

  // ขั้นที่ 2: หากไม่พบในฐานข้อมูล Local และตั้งค่า Google Gemini API ไว้
  // (a) ลองให้ระบบ AI ค้นคว้าจากเว็บ >= 5 แหล่งและบันทึกลงฐานข้อมูลถาวร (Supabase) ก่อน (ใช้ Gemini เพียง 1 Request เดียว!)
  if (!matchedFood && isGeminiConfigured()) {
    const researched = await researchAndSaveFood(cleanedFoodName);
    if (researched) {
      matchedFood = researched;
    }
  }

  // (b) หากไม่ใช่รายการอาหารเฉพาะที่ค้น 5 แหล่งได้ (เช่น คำกว้างๆ "ขนม", "ผลไม้", เมนูผสม "ชานมไข่มุก", หรือประโยคซับซ้อน) ให้ใช้ analyzeFoodWithGemini
  if (!matchedFood && isGeminiConfigured()) {
    aiResult = await analyzeFoodWithGemini(text, petType, userProfile);

    if (aiResult) {
      // อัปเดตชนิดสัตว์หาก AI ตรวจจับได้จากบริบทประโยค
      if (!petType && (aiResult.detectedPetType === 'dog' || aiResult.detectedPetType === 'cat')) {
        petType = aiResult.detectedPetType;
      }

      // หาก Local Matcher หาไม่เจอ แต่ AI จับคู่เข้ากับอาหารใน foods.json ได้ (เช่น "บราวนี่" -> "chocolate")
      if (!matchedFood && aiResult.matchedFoodId) {
        matchedFood = foods.find(f => f.id === aiResult.matchedFoodId) || null;
      }
      // หาก AI แก้คำพิมพ์ผิดใน extractedFoodName แล้วตรงกับอาหารในฐานข้อมูล
      if (!matchedFood && aiResult.extractedFoodName) {
        matchedFood = findFood(aiResult.extractedFoodName);
      }
    }
  }

  // (c) หาก analyzeFoodWithGemini สกัดชื่ออาหารที่ชัดเจนออกมาได้ต่างจาก cleanedFoodName ให้ลองค้นคว้า 5 แหล่งอีกครั้ง
  if (
    !matchedFood &&
    aiResult &&
    aiResult.isFoodQuery &&
    aiResult.extractedFoodName &&
    aiResult.extractedFoodName !== cleanedFoodName &&
    isGeminiConfigured()
  ) {
    const researched = await researchAndSaveFood(aiResult.extractedFoodName);
    if (researched) {
      matchedFood = researched;
    }
  }

  // บันทึกชนิดสัตว์ลงใน Memory (และผูกเข้าโปรไฟล์หากตั้งชื่อน้องไว้แล้วแต่ยังไม่เคยระบุชนิดสัตว์)
  if (petType && userId) {
    setBoundedMap(userPetMemory, userId, petType);
    if (userProfile.petName && !userProfile.petType) {
      userProfile = setUserPetProfile(userId, { petType });
    }
  }

  // ขั้นที่ 3 (Phase 3): ตรวจสอบว่าอาหารนี้ตรงกับประวัติการแพ้ของน้องหรือไม่ (แยกตามตัวที่ถาม หรือเช็ครวมทุกตัว)
  let customPetName = null;
  let triggeredAllergies = [];

  if (mentionedPet) {
    customPetName = mentionedPet.name;
    triggeredAllergies = checkAllergyConflict(userId, matchedFood, aiResult, mentionedPet.name);
  } else if (Array.isArray(userProfile.pets) && userProfile.pets.length > 1) {
    const affectedPets = getAffectedPetsForFood(userId, matchedFood, aiResult, petType);
    if (affectedPets.length > 0) {
      customPetName = affectedPets.map(p => p.name).join(', ');
      triggeredAllergies = [...new Set(affectedPets.flatMap(p => p.triggered))];
    } else {
      const sameTypePets = userProfile.pets.filter(p => !p.type || p.type === petType);
      customPetName = sameTypePets.length > 0 ? sameTypePets.map(p => p.name).join(', ') : null;
      triggeredAllergies = [];
    }
  } else {
    customPetName =
      userProfile.petName && (!userProfile.petType || userProfile.petType === petType)
        ? userProfile.petName
        : null;
    triggeredAllergies = checkAllergyConflict(userId, matchedFood, aiResult);
  }

  // กรณีที่ A: พบข้อมูลอาหารที่ตรงกับฐานข้อมูลหลัก (foods.json)
  if (matchedFood) {
    // ถ้ายังไม่ทราบว่าเช็คให้น้องหมาหรือน้องแมว ให้ถามด้วย Quick Reply ก่อน
    if (!petType) {
      return createAskPetQuickReply(matchedFood.name);
    }

    // ส่งการ์ด Flex Message จากฐานข้อมูลหลัก + คำอธิบายเสริมจาก AI + คำเตือนสารก่อภูมิแพ้ (ถ้ามี)
    return createFoodResultFlex(matchedFood, petType, {
      aiExplanation: aiResult ? aiResult.aiExplanation : null,
      triggeredAllergies,
      customPetName
    });
  }

  // กรณีที่ B: ไม่พบใน foods.json แต่มีผลวิเคราะห์ส่วนผสมจาก Gemini AI (AI Ingredient Warning)
  if (aiResult) {
    if (aiResult.isFoodQuery) {
      const foodLabel = aiResult.extractedFoodName || cleanedFoodName;

      if (!petType) {
        return createAskPetQuickReply(foodLabel);
      }

      return createAiIngredientWarningFlex(aiResult, petType, triggeredAllergies, customPetName);
    } else if (aiResult.aiExplanation) {
      // ถ้าผู้ใช้พิมพ์คุยเล่นทั่วไปที่ไม่ได้ถามเรื่องอาหาร ให้ AI ตอบกลับแบบเป็นธรรมชาติได้เลย
      return {
        type: 'text',
        text: aiResult.aiExplanation
      };
    }
  }

  // กรณีที่ C: Fallback ปลอดภัย (เมื่อไม่พบในฐานข้อมูลและไม่ได้เปิดใช้ AI)
  return createNotFoundMessage(cleanedFoodName);
}

module.exports = {
  handleFoodCheck,
  userPetMemory
};
