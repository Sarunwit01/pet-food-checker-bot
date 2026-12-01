/**
 * test/test-pet-profile.js - ทดสอบระบบจำชื่อแมว/สัตว์เลี้ยง (รองรับหลายตัวต่อบัญชี + ประโยคภาษาพูดธรรมชาติ)
 */

const assert = require('assert');
const { handleFoodCheck, userPetMemory } = require('../handlers/foodHandler');
const { getUserProfile, clearUserPetProfile } = require('../handlers/allergyHandler');

async function runProfileTests() {
  console.log('==================================================');
  console.log('🐱 ทดสอบระบบจำชื่อแมวหลายตัว & ประวัติการแพ้อาหาร');
  console.log('==================================================\n');

  const uDennis = 'u_dennis_real_case';
  const uFoodName = 'u_cat_food_name';
  clearUserPetProfile(uDennis, true);
  clearUserPetProfile(uFoodName, true);
  userPetMemory.delete(uDennis);
  userPetMemory.delete(uFoodName);

  // 1. กรณีจริงของผู้ใช้: "แมวผมชื่อเดนนิส" -> "แมวผมชื่ออะไร"
  const d1 = await handleFoodCheck('แมวผมชื่อเดนนิส', uDennis);
  assert.strictEqual(d1.type, 'text');
  assert(d1.text.includes('เดนนิส'), 'ต้องจำชื่อเดนนิสได้');
  const d2 = await handleFoodCheck('แมวผมชื่ออะไร', uDennis);
  assert.strictEqual(d2.type, 'text');
  assert(d2.text.includes('เดนนิส'), 'ถามว่าแมวผมชื่ออะไร ต้องตอบเดนนิสได้');
  console.log('✅ 1. ทดสอบประโยคจริง "แมวผมชื่อเดนนิส" -> "แมวผมชื่ออะไร":\n   ↳', d2.text.replace(/\n/g, ' | '));

  // 2. เพิ่มแมวตัวที่ 2 ในบัญชีเดียวกัน พร้อมสิ่งที่แพ้ ("แมวอีกตัวชื่อส้มจี๊ดแล้วก็แพ้ไก่กับนม")
  const d3 = await handleFoodCheck('แมวอีกตัวชื่อส้มจี๊ดแล้วก็แพ้ไก่กับนมครับ', uDennis);
  assert.strictEqual(d3.type, 'text');
  const pMulti = getUserProfile(uDennis);
  assert.strictEqual(pMulti.pets.length, 2, 'ต้องมีแมว 2 ตัวในโปรไฟล์โดยไม่ทับเดนนิส');
  assert.strictEqual(pMulti.pets[0].name, 'เดนนิส');
  assert.strictEqual(pMulti.pets[1].name, 'ส้มจี๊ด');
  console.log('✅ 2. เพิ่มแมวตัวที่ 2 สำเร็จ (ไม่ทับตัวแรก):', pMulti.pets.map(p => `${p.name}(แพ้:${p.allergies.join(',') || '-'})`));

  // 3. ถามกลับว่าแมวผมชื่ออะไร (ต้องแสดงครบทั้ง 2 ตัว)
  const d4 = await handleFoodCheck('แมวผมชื่ออะไร', uDennis);
  assert(d4.text.includes('เดนนิส') && d4.text.includes('ส้มจี๊ด'), 'ต้องตอบครบทั้งเดนนิสและส้มจี๊ด');
  console.log('✅ 3. ถาม "แมวผมชื่ออะไร" ตอนมี 2 ตัว -> แสดงครบทั้งเดนนิสและส้มจี๊ด');

  // 4. เช็คอาหารแยกตามตัว: "เดนนิสกินอกไก่ต้มได้ไหม" (เดนนิสไม่แพ้ไก่ -> ต้องเขียวปลอดภัย!)
  userPetMemory.delete(uDennis);
  const checkDennis = await handleFoodCheck('เดนนิสกินอกไก่ต้มได้ไหม', uDennis);
  assert.strictEqual(checkDennis.type, 'flex');
  assert.strictEqual(checkDennis.contents.header.backgroundColor, '#28a745', 'เดนนิสไม่แพ้ไก่ ต้องขึ้นสีเขียวปลอดภัย');
  assert(checkDennis.altText.includes('น้องแมว "เดนนิส"'));
  console.log('✅ 4. เช็คแยกตัว "เดนนิสกินอกไก่ต้มได้ไหม" -> สีเขียวปลอดภัย:', checkDennis.altText);

  // 5. เช็คอาหารแยกตามตัว: "ส้มจี๊ดกินอกไก่ต้มได้ไหม" (ส้มจี๊ดแพ้ไก่ -> ต้องขึ้นส้มเตือนภัย!)
  const checkSomjeed = await handleFoodCheck('ส้มจี๊ดกินอกไก่ต้มได้ไหม', uDennis);
  assert.strictEqual(checkSomjeed.type, 'flex');
  assert.strictEqual(checkSomjeed.contents.header.backgroundColor, '#e65100', 'ส้มจี๊ดแพ้ไก่ ต้องขึ้นสีส้มเตือนภัย');
  assert(checkSomjeed.altText.includes('[⚠️ ระวังแพ้อาหาร!]') && checkSomjeed.altText.includes('ส้มจี๊ด'));
  assert(checkSomjeed.contents.body.contents[0].contents[0].text.includes('น้อง "ส้มจี๊ด" มีประวัติแพ้'));
  console.log('✅ 5. เช็คแยกตัว "ส้มจี๊ดกินอกไก่ต้มได้ไหม" -> เตือนภูมิแพ้:', checkSomjeed.altText);

  // 6. เช็คอาหารแบบไม่ระบุตัว ("อกไก่ต้ม") -> ต้องเตือนเฉพาะตัวที่แพ้ ("ส้มจี๊ด")
  const checkBoth = await handleFoodCheck('อกไก่ต้ม', uDennis);
  assert.strictEqual(checkBoth.type, 'flex');
  assert(checkBoth.altText.includes('[⚠️ ระวังแพ้อาหาร!]') && checkBoth.altText.includes('ส้มจี๊ด'));
  console.log('✅ 6. เช็ครวมไม่ระบุชื่อ "อกไก่ต้ม" -> ระบุเตือนตัวที่แพ้ ("ส้มจี๊ด") อัตโนมัติ');

  // 7. เพิ่มประวัติแพ้ให้เดนนิสทีหลัง ("เดนนิสแพ้ปลาด้วย")
  const d7 = await handleFoodCheck('เดนนิสแพ้ปลาด้วย', uDennis);
  assert(d7.text.includes('เดนนิส') && d7.text.includes('[ปลา]'));
  const checkDennisFish = await handleFoodCheck('เดนนิสกินปลาแซลมอนได้ไหม', uDennis);
  assert(checkDennisFish.altText.includes('[⚠️ ระวังแพ้อาหาร!]') && checkDennisFish.altText.includes('เดนนิส'));
  console.log('✅ 7. เพิ่ม "เดนนิสแพ้ปลาด้วย" -> เตือนเมื่อถาม "เดนนิสกินปลาแซลมอนได้ไหม"');

  // 8. กรณีตั้งชื่อตรงกับอาหาร ("แมวชื่อส้ม") ไม่ชนกับการค้นหาผลไม้ "ส้ม"
  await handleFoodCheck('แมวชื่อส้ม', uFoodName);
  const rFood = await handleFoodCheck('ส้ม', uFoodName);
  assert.strictEqual(rFood.type, 'flex');
  assert(rFood.altText.includes('น้องแมว "ส้ม"'));
  console.log('✅ 8. กรณีแมวชื่อตรงกับอาหาร ("ส้ม") ทำงานได้ไม่ชนกัน');

  // Cleanup
  clearUserPetProfile(uDennis, true);
  clearUserPetProfile(uFoodName, true);
  userPetMemory.delete(uDennis);
  userPetMemory.delete(uFoodName);

  console.log('\n🎉 ทดสอบประโยคจริง + ระบบจำสัตว์เลี้ยงหลายตัวผ่านครบ 100%!');
}

runProfileTests().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
