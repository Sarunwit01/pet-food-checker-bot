/**
 * geminiService.js - บริการเชื่อมต่อ Google Gemini API สำหรับระบบ Hybrid (AI + Database)
 * ทำหน้าที่:
 * 1. Smart NLU & Food Matching: ตีความประโยคซับซ้อนและจับคู่กับรายการอาหารใน foods.json
 * 2. RAG Grounded Response: อธิบายเสริมอย่างเป็นมิตรโดยอิงจากฐานข้อมูลเป็นหลัก
 * 3. AI Ingredient Warning: วิเคราะห์ส่วนผสมที่อาจเป็นอันตรายสำหรับเมนูที่ไม่อยู่ในฐานข้อมูลโดยตรง
 */

const { foods } = require('../utils/foodStore');

// ลำดับโมเดลสำหรับเรียกใช้งานและสลับอัตโนมัติ (Model Fallback Chain)
// เนื่องจาก Free Tier จำกัด 20 requests/วัน/โมเดล การเรียงหลายโมเดลทำให้บอทสลับไปใช้โมเดลที่โควตารายวันยังว่างได้อัตโนมัติ
const FALLBACK_MODELS = [
  'gemini-omni-1.1-flash',
  'gemini-3.6-flash',
  'gemini-3.7-flash',
  'gemini-2.5-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite'
];

// เก็บรายชื่อโมเดลที่โควตาหมด/ขัดข้องชั่วคราว (modelName -> expireAt timestamp) เพื่อข้ามทันทีไม่ต้องเสียเวลาเรียกซ้ำ
const exhaustedModels = new Map();
const EXHAUST_TTL_MS = 60 * 60 * 1000;
const TRANSIENT_COOLDOWN_MS = 5 * 60 * 1000;
let lastWorkingModel = null;

// แคชบริบทฐานข้อมูลและผลลัพธ์จาก AI เพื่อลดการสร้าง Prompt ซ้ำและลดการยิง API ซ้ำ
let cachedDbContext = '';
let cachedDbCount = -1;

const ANALYSIS_CACHE_TTL_MS = 30 * 60 * 1000;
const ANALYSIS_CACHE_MAX = 500;
const analysisCache = new Map();
const inflightAnalyses = new Map();

function markModelExhausted(modelName, ttlMs = EXHAUST_TTL_MS) {
  exhaustedModels.set(modelName, Date.now() + ttlMs);
}

function getCandidateModels() {
  const now = Date.now();
  for (const [m, expireAt] of exhaustedModels.entries()) {
    if (now > expireAt) exhaustedModels.delete(m);
  }
  const available = FALLBACK_MODELS.filter(m => !exhaustedModels.has(m));
  const candidates = available.length > 0 ? available : [...FALLBACK_MODELS];
  if (lastWorkingModel && candidates.includes(lastWorkingModel) && candidates[0] !== lastWorkingModel) {
    return [lastWorkingModel, ...candidates.filter(m => m !== lastWorkingModel)];
  }
  return candidates;
}

/**
 * ตรวจสอบว่ามีการตั้งค่า GEMINI_API_KEY ที่ใช้งานได้หรือไม่
 * @returns {boolean}
 */
function isGeminiConfigured() {
  const apiKey = process.env.GEMINI_API_KEY;
  return Boolean(
    apiKey &&
    apiKey.trim() !== '' &&
    apiKey !== 'your_gemini_api_key_here' &&
    apiKey !== 'YOUR_GEMINI_API_KEY'
  );
}

/**
 * สร้างสรุปฐานข้อมูล foods.json แบบกระชับเพื่อแนบเป็น Context ให้ Gemini ตอบกลับได้รวดเร็ว (มี Cache)
 */
function buildDatabaseContext() {
  if (cachedDbCount === foods.length && cachedDbContext) {
    return cachedDbContext;
  }
  cachedDbContext = foods
    .map(item => `- id: "${item.id}" | ชื่อ: ${item.name} | คำพ้อง: ${item.aliases.slice(0, 5).join(', ')}`)
    .join('\n');
  cachedDbCount = foods.length;
  return cachedDbContext;
}

function setAnalysisCache(key, value) {
  if (analysisCache.size >= ANALYSIS_CACHE_MAX) {
    analysisCache.delete(analysisCache.keys().next().value);
  }
  analysisCache.set(key, { value, cachedAt: Date.now() });
}

/**
 * วิเคราะห์ข้อความของผู้ใช้ด้วย Google Gemini API (Structured JSON Output)
 * @param {string} userText - ข้อความที่ผู้ใช้พิมพ์
 * @param {'dog'|'cat'|null} rememberedPet - ชนิดสัตว์ที่ระบบจำไว้ก่อนหน้า (ถ้ามี)
 * @returns {Promise<object|null>} ผลลัพธ์การวิเคราะห์จาก AI หรือ null หากเรียกไม่สำเร็จ/ไม่ได้ตั้งค่าคีย์
 */
async function analyzeFoodWithGemini(userText, rememberedPet = null, petProfile = null) {
  if (!isGeminiConfigured()) {
    return null;
  }

  const profileName = petProfile?.petName || '';
  const profileAllergies = Array.isArray(petProfile?.allergies) ? petProfile.allergies : [];
  const profileKey = `${profileName}::${profileAllergies.join(',')}`;
  const cacheKey = `${rememberedPet || 'none'}::${profileKey}::${String(userText).trim().toLowerCase()}`;
  const cached = analysisCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < ANALYSIS_CACHE_TTL_MS) {
    return cached.value;
  }
  if (inflightAnalyses.has(cacheKey)) {
    return inflightAnalyses.get(cacheKey);
  }

  const task = (async () => {
    const apiKey = process.env.GEMINI_API_KEY.trim();
    const dbContext = buildDatabaseContext();

    const petProfileInstruction =
      profileName || profileAllergies.length > 0
        ? `\nโปรไฟล์สัตว์เลี้ยงของผู้ใช้รายนี้:
- ชื่อน้อง: ${profileName ? `"${profileName}" (เรียกชื่อน้อง${profileName}ใน aiExplanation ได้อย่างเป็นธรรมชาติ)` : 'ไม่ได้ระบุ'}
- ประวัติแพ้อาหารของน้อง: ${profileAllergies.length > 0 ? profileAllergies.join(', ') : 'ไม่มีบันทึก'}
  (สำคัญมาก: หากอาหารที่ถามมีส่วนผสมตรงหรือเกี่ยวข้องกับสิ่งที่น้องแพ้ ให้ระบุใน suspectedIngredients เตือนใน aiExplanation และห้ามประเมิน estimatedRisk เป็น "safe" เด็ดขาด)\n`
        : '';

    const systemInstruction = `คุณคือผู้ช่วยสัตวแพทย์อัจฉริยะของบอท "PawSafe (Pet Food Checker)" ระบบ Hybrid (AI + Database)
หน้าที่ของคุณคือวิเคราะห์คำถามของผู้ใช้เกี่ยวกับอาหาร ขนม เครื่องดื่ม พืช หรือสิ่งของที่สุนัข (dog) และแมว (cat) อาจกินเข้าไป โดยยึดหลักความปลอดภัยสูงสุด (Safety First):
${petProfileInstruction}
รายการอาหารในฐานข้อมูลหลัก (foods.json):
${dbContext}

กฎการทำงาน 4 ข้อของคุณ:
1. [แก้คำพิมพ์ผิดอัตโนมัติ (Typo Correction) & จับคู่ฐานข้อมูล]:
   - หากผู้ใช้พิมพ์ชื่ออาหารผิด สะกดเพี้ยน หรือพิมพ์ตกหล่น (เช่น "ช็อกโกเเลต", "ช๊อกโกแลตต", "ชอกโกแลด", "องุ่นน", "ลูกเกต", "เเครอท", "อะโวคาโด้") ให้ตีความเป็นคำที่ถูกต้องทันที!
   - หากคำที่แก้แล้วตรงกับรายการในฐานข้อมูลหลัก หรือเป็นเมนูที่มีส่วนผสมหลักตัวนั้นชัดเจน (เช่น "บราวนี่" -> "chocolate") ให้ระบุ matchedFoodId เป็น id นั้นทันที
   - หากไม่อยู่ในฐานข้อมูลหลัก ให้ตั้งค่า matchedFoodId เป็น null และตั้งค่า isFoodQuery = true เสมอ

2. [รองรับคำหมวดหมู่กว้างๆ เช่น "ขนม", "ผลไม้", "ผัก", "อาหารคน", "ลูกอม", "เนื้อ"]:
   - หากผู้ใช้พิมพ์คำกว้างๆ เช่น "ขนม" ห้ามปฏิเสธว่าไม่พบข้อมูลเด็ดขาด! ให้ตั้งค่า isFoodQuery = true, matchedFoodId = null, extractedFoodName = คำที่ถาม (เช่น "ขนม (ทั่วไป)")
   - ประเมินความเสี่ยงเป็น "caution" และระบุ suspectedIngredients เช่น ["น้ำตาลและเกลือสูง (ขนมคน)", "ช็อกโกแลต / ผงโกโก้", "ไซลิทอล (น้ำตาลเทียม)", "ลูกเกด / ถั่วแมคคาเดเมีย"]
   - ใน aiExplanation ให้อธิบายอย่างเป็นมิตรว่า: ขนมสำหรับสัตว์เลี้ยงโดยเฉพาะกินได้ แต่ขนมของคนส่วนใหญ่มีน้ำตาล โซเดียม หรือสารพิษที่อันตราย หากอยากเช็คขนมชิ้นไหนเป็นพิเศษให้พิมพ์ชื่อขนมนั้นมาได้เลย

3. [AI Ingredient Warning (สำหรับอาหาร/เมนูทุกชนิดที่ไม่อยู่ในฐานข้อมูล)]:
   - ให้ตั้งค่า isFoodQuery = true เสมอสำหรับอาหาร ขนม เครื่องดื่ม พืช ยา หรือของกินทุกชนิด
   - ระบุชื่ออาหารที่ถูกต้องใน extractedFoodName
   - ประเมินความเสี่ยงใน estimatedRisk ("danger" | "caution" | "safe")
   - ระบุส่วนผสมที่ต้องระวังหรือข้อควรระวังใน suspectedIngredients
   - อธิบายเหตุผลสั้นกระชับ เข้าใจง่าย เป็นกันเอง 1-2 ประโยคใน aiExplanation

4. การระบุชนิดสัตว์ (detectedPetType):
   - หากในข้อความระบุว่า หมา/สุนัข ให้ตอบ "dog"
   - หากในข้อความระบุว่า แมว/เหมียว ให้ตอบ "cat"
   - หากในข้อความไม่ได้ระบุ ให้ใช้ค่าความจำเดิมคือ: ${rememberedPet ? `"${rememberedPet}"` : 'null'}`;

    const responseSchema = {
      type: 'OBJECT',
      properties: {
        isFoodQuery: {
          type: 'BOOLEAN',
          description: 'เป็นคำถามหรือข้อความเกี่ยวกับการตรวจสอบอาหารสัตว์ใช่หรือไม่'
        },
        detectedPetType: {
          type: 'STRING',
          nullable: true,
          enum: ['dog', 'cat'],
          description: 'ชนิดสัตว์เลี้ยงที่ตรวจพบจากข้อความ หรือจากความจำเดิม'
        },
        extractedFoodName: {
          type: 'STRING',
          nullable: true,
          description: 'ชื่ออาหารหรือเมนูที่ผู้ใช้ถามถึง (เช่น "บราวนี่", "ชานมไข่มุก", "องุ่น")'
        },
        matchedFoodId: {
          type: 'STRING',
          nullable: true,
          description: 'id ของอาหารจากฐานข้อมูล foods.json ที่ตรงกัน หรือ null หากไม่มีในฐานข้อมูล'
        },
        estimatedRisk: {
          type: 'STRING',
          enum: ['danger', 'caution', 'safe'],
          description: 'ระดับความเสี่ยงประเมินเบื้องต้นสำหรับกรณีไม่อยู่ในฐานข้อมูล'
        },
        suspectedIngredients: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'รายการส่วนผสมในเมนูที่อาจก่ออันตรายหรือต้องระวังสำหรับสัตว์เลี้ยง'
        },
        aiExplanation: {
          type: 'STRING',
          description: 'คำอธิบายเสริมที่เป็นมิตร ตอบตรงคำถามของผู้ใช้ 1-2 ประโยค (ภาษาไทย)'
        }
      },
      required: [
        'isFoodQuery',
        'detectedPetType',
        'extractedFoodName',
        'matchedFoodId',
        'estimatedRisk',
        'suspectedIngredients',
        'aiExplanation'
      ]
    };

    const modelsToTry = getCandidateModels();

    for (const modelName of modelsToTry) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            systemInstruction: {
              parts: [{ text: systemInstruction }]
            },
            contents: [
              {
                role: 'user',
                parts: [{ text: userText }]
              }
            ],
            generationConfig: {
              temperature: 0.2,
              responseMimeType: 'application/json',
              responseSchema
            }
          }),
          signal: controller.signal
        });

        clearTimeout(timeoutId);

        if (!response.ok) {
          const errText = await response.text();
          if (response.status === 429 || response.status === 404) {
            markModelExhausted(modelName, EXHAUST_TTL_MS);
          } else if (response.status >= 500) {
            markModelExhausted(modelName, TRANSIENT_COOLDOWN_MS);
          }
          console.warn(`⚠️ Gemini model "${modelName}" returned status ${response.status}, trying next fallback...`, errText.slice(0, 120));
          continue;
        }

        const data = await response.json();
        const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!rawJson) continue;

        const parsed = JSON.parse(rawJson);
        lastWorkingModel = modelName;
        setAnalysisCache(cacheKey, parsed);
        return parsed;
      } catch (err) {
        clearTimeout(timeoutId);
        markModelExhausted(modelName, TRANSIENT_COOLDOWN_MS);
        console.warn(`⚠️ Gemini model "${modelName}" failed (${err.message}), trying next fallback...`);
      }
    }

    return null;
  })();

  inflightAnalyses.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inflightAnalyses.delete(cacheKey);
  }
}

/**
 * ถอดความไฟล์เสียงภาษาไทย (Speech-to-Text) จาก LINE Audio Message ด้วย Google Gemini Multimodal API (Phase 5)
 * @param {string} base64Audio - ข้อมูลไฟล์เสียงแบบ Base64 (เช่น .m4a จาก LINE)
 * @param {string} [mimeType='audio/mp4'] - ชนิดไฟล์เสียง (LINE ส่งมาเป็น audio/mp4 หรือ audio/m4a)
 * @returns {Promise<string|null>} ข้อความภาษาไทยที่ถอดเสียงได้ หรือ null หากไม่สำเร็จ
 */
async function transcribeAudioWithGemini(base64Audio, mimeType = 'audio/mp4') {
  if (!isGeminiConfigured() || !base64Audio) {
    return null;
  }

  const apiKey = process.env.GEMINI_API_KEY.trim();
  const modelsToTry = getCandidateModels();

  for (const modelName of modelsToTry) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: 'ถอดเสียงพูดภาษาไทยจากคลิปเสียงนี้เป็นข้อความตัวอักษรให้ตรงตามที่ได้ยินมากที่สุด (ตอบเฉพาะข้อความที่ถอดเสียงได้เท่านั้น ห้ามใส่เครื่องหมายคำพูดหรือคำอธิบายอื่น หากไม่ได้ยินเสียงพูดเลยให้ตอบคำว่า EMPTY)'
                },
                {
                  inlineData: {
                    mimeType,
                    data: base64Audio
                  }
                }
              ]
            }
          ],
          generationConfig: {
            temperature: 0.1
          }
        }),
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        if (response.status === 429 || response.status === 404) {
          markModelExhausted(modelName, EXHAUST_TTL_MS);
        } else if (response.status >= 500) {
          markModelExhausted(modelName, TRANSIENT_COOLDOWN_MS);
        }
        console.warn(`⚠️ Gemini Audio STT model "${modelName}" returned status ${response.status}, trying next fallback...`);
        continue;
      }

      const data = await response.json();
      const transcript = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (!transcript || transcript === 'EMPTY') {
        return null;
      }

      lastWorkingModel = modelName;
      return transcript;
    } catch (err) {
      clearTimeout(timeoutId);
      markModelExhausted(modelName, TRANSIENT_COOLDOWN_MS);
      console.warn(`⚠️ Gemini Audio STT model "${modelName}" failed (${err.message}), trying next fallback...`);
    }
  }

  return null;
}

module.exports = {
  isGeminiConfigured,
  getCandidateModels,
  markModelExhausted,
  analyzeFoodWithGemini,
  transcribeAudioWithGemini
};
