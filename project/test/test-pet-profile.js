/**
 * test/test-pet-profile.js - ทดสอบระบบจำชื่อแมว/สัตว์เลี้ยง และประวัติการแพ้อาหารครบทุกกรณี
 */

const assert = require('assert');
const { handleFoodCheck, userPetMemory } = require('../handlers/foodHandler');
const { getUserProfile, clearUserPetProfile } = require('../handlers/allergyHandler');

async function runProfileTests() {
  console.log('==================================================');
  console.log('🐱 ทดสอบระบบจำชื่อแมว/สัตว์เลี้ยง และสิ่งที่แพ้');
  console.log('==================================================\n');

  const u1 = 'u_cat_profile_01';
  const u2 = 'u_cat_profile_02';
  clearUserPetProfile(u1, true);
  clearUserPetProfile(u2, true);
  userPetMemory.delete(u1);
  userPetMemory.delete(u2);

  // 1. บอกชื่อแมวพร้อมสิ่งที่แพ้ในประโยคเดียว
  const r1 = await handleFoodCheck('แมวชื่อส้มจี๊ดแล้วก็แพ้ไก่กับนมครับ', u1);
  assert.strictEqual(r1.type, 'text');
  assert(r1.text.includes('ส้มจี๊ด'), 'ต้องจำชื่อส้มจี๊ดได้');
  assert(r1.text.includes('[ไก่]') && r1.text.includes('[นม]'), 'ต้องจำว่าแพ้ไก่และนมได้');
  const p1 = getUserProfile(u1);
  assert.strictEqual(p1.petName, 'ส้มจี๊ด');
  assert.strictEqual(p1.petType, 'cat');
  assert.deepStrictEqual(p1.allergies, ['ไก่', 'นม']);
  console.log('✅ 1. บันทึกชื่อแมว + สิ่งที่แพ้ในประโยคเดียวสำเร็จ:', p1);

  // 2. ถามว่าแมวชื่ออะไร
  const r2 = await handleFoodCheck('แมวชื่ออะไรครับ', u1);
  assert.strictEqual(r2.type, 'text');
  assert(r2.text.includes('ส้มจี๊ด'), 'ต้องตอบชื่อส้มจี๊ด');
  console.log('✅ 2. ถาม "แมวชื่ออะไรครับ" ->', r2.text.replace(/\n/g, ' | '));

  // 3. ถามควบว่าแมวชื่ออะไรแล้วก็แพ้อะไร
  const r3 = await handleFoodCheck('แมวชื่ออะไรแล้วก็แพ้อะไรบ้าง', u1);
  assert.strictEqual(r3.type, 'text');
  assert(r3.text.includes('ส้มจี๊ด') && r3.text.includes('[ไก่]') && r3.text.includes('[นม]'));
  console.log('✅ 3. ถามควบ "แมวชื่ออะไรแล้วก็แพ้อะไรบ้าง" -> ตอบครบทั้งชื่อและสิ่งที่แพ้');

  // 4. เพิ่มรายการแพ้โดยเรียกชื่อแมวตรงๆ ("ส้มจี๊ดแพ้ปลา")
  const r4 = await handleFoodCheck('ส้มจี๊ดแพ้ปลาด้วยค่ะ', u1);
  assert.strictEqual(r4.type, 'text');
  assert(r4.text.includes('ส้มจี๊ด') && r4.text.includes('[ปลา]'));
  console.log('✅ 4. พิมพ์ "ส้มจี๊ดแพ้ปลาด้วยค่ะ" -> เพิ่มรายการแพ้ให้ส้มจี๊ดได้ทันที');

  // 5. จำลองเซิร์ฟเวอร์รีสตาร์ต (ล้าง in-memory userPetMemory) แล้วถามเช็คอาหารโดยไม่พิมพ์คำว่า "แมว"
  userPetMemory.delete(u1);
  const r5 = await handleFoodCheck('ส้มจี๊ดกินอกไก่ต้มได้ไหม', u1);
  assert.strictEqual(r5.type, 'flex', 'ต้องรู้ทันทีว่าเป็นแมวโดยไม่ต้องถาม Quick Reply ซ้ำ');
  assert(r5.altText.includes('[⚠️ ระวังแพ้อาหาร!]'), 'ต้องเตือนแพ้ไก่');
  assert(r5.altText.includes('น้องแมว "ส้มจี๊ด"'), 'การ์ดต้องแสดงชื่อ น้องแมว "ส้มจี๊ด"');
  const warningTitle = r5.contents.body.contents[0].contents[0].text;
  assert(warningTitle.includes('น้อง "ส้มจี๊ด" มีประวัติแพ้'), 'กล่องเตือนต้องระบุชื่อน้อง');
  console.log('✅ 5. เช็คอาหารหลังล้าง Session Memory ("ส้มจี๊ดกินอกไก่ต้มได้ไหม") ->', r5.altText);

  // 6. ทดสอบกรณีแมวตั้งชื่อตรงกับชื่ออาหาร เช่น แมวชื่อ "ส้ม"
  const r6_set = await handleFoodCheck('แมวชื่อส้ม', u2);
  assert(r6_set.text.includes('"ส้ม"'));
  // พิมพ์แค่ "ส้ม" ต้องเช็คผลไม้ "ส้ม" ได้ตามปกติ ไม่ถูกตัดคำจนว่าง
  const r6_food = await handleFoodCheck('ส้ม', u2);
  assert.strictEqual(r6_food.type, 'flex');
  assert(r6_food.altText.includes('ส้ม') && r6_food.altText.includes('น้องแมว "ส้ม"'));
  console.log('✅ 6. กรณีแมวชื่อตรงกับอาหาร ("ส้ม") เช็คผลไม้ "ส้ม" ได้ไม่ชนกัน ->', r6_food.altText);

  // 7. ล้างประวัติแพ้ แต่ชื่อแมวยังต้องอยู่
  const r7 = await handleFoodCheck('ล้างข้อมูลแพ้', u1);
  assert(r7.text.includes('ส้มจี๊ด'));
  assert.strictEqual(getUserProfile(u1).petName, 'ส้มจี๊ด');
  assert.deepStrictEqual(getUserProfile(u1).allergies, []);
  console.log('✅ 7. ล้างข้อมูลแพ้แล้วชื่อแมว "ส้มจี๊ด" ยังคงจำอยู่ตามปกติ');

  // Cleanup ข้อมูลทดสอบ
  clearUserPetProfile(u1, true);
  clearUserPetProfile(u2, true);
  userPetMemory.delete(u1);
  userPetMemory.delete(u2);

  console.log('\n🎉 ทดสอบระบบจำชื่อแมวและสิ่งที่แพ้ผ่านครบทุกกรณี 100%!');
}

runProfileTests().catch(err => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
