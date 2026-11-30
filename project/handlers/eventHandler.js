/**
 * eventHandler.js - จัดการ Event ทั้งหมดที่ส่งมาจาก LINE Webhook (รองรับทั้งข้อความตัวอักษรและข้อความเสียง)
 */

const { handleFoodCheck } = require('./foodHandler');
const { handleAudioMessage } = require('./voiceHandler');
const { createSystemErrorFlex } = require('../flex/templates');

/**
 * จัดการแต่ละ Event จาก LINE
 * @param {object} event - LINE Event Object
 * @param {object} client - MessagingApiClient instance
 */
async function handleEvent(event, client) {
  // 1. ตรวจสอบประเภท Event: เมื่อผู้ใช้เพิ่มเพื่อน (Follow)
  if (event.type === 'follow') {
    const welcomeMessage = {
      type: 'text',
      text: [
        'สวัสดีครับ ยินดีต้อนรับสู่ Pet Food Checker ครับ',
        '',
        'แนะนำตัว:',
        'ผมคือแชทบอทผู้ช่วยตรวจสอบความปลอดภัยของอาหาร ขนม และเครื่องดื่ม สำหรับน้องหมาและน้องแมวครับ',
        '',
        'วิธีใช้งาน:',
        '• เช็คอาหาร: พิมพ์ชื่ออาหารหรือถามตรงๆ เช่น "ช็อกโกแลต", "หมากินแอปเปิ้ลได้ไหม"',
        '• สั่งงานด้วยเสียง: กดไมโครโฟนบนคีย์บอร์ด หรือส่งคลิปเสียง (Voice Note) เข้ามาได้เลย',
        '• บันทึกชื่อและประวัติแพ้อาหาร: พิมพ์เช่น "แมวชื่อส้มจี๊ด แพ้ไก่", "แมวชื่ออะไร", "เช็คประวัติแพ้"',
        '• คำนวณปริมาณอาหารต่อวัน: พิมพ์ "คำนวณอาหาร" หรือ "คำนวณอาหารแมวโต 4.5 กก."',
        '• แจ้งเหตุฉุกเฉิน: ถ้าน้องเผลอกินของอันตรายหรือมีอาการผิดปกติ พิมพ์บอกได้ทันที',
        '',
        'ขอบเขตการใช้งาน:',
        '• รองรับเฉพาะข้อมูลอาหารสำหรับ "สุนัข" และ "แมว" เท่านั้น',
        '• ข้อมูลเป็นการให้คำแนะนำเบื้องต้นจากฐานข้อมูลทางสัตวแพทย์ร่วมกับ AI ไม่สามารถใช้แทนการวินิจฉัยหรือการรักษาจากสัตวแพทย์ได้',
        '• หากน้องมีอาการป่วยรุนแรงหรือเผลอกินสารพิษ ควรรีบพาไปโรงพยาบาลสัตว์ใกล้บ้านทันทีครับ',
        '',
        'ลองพิมพ์ชื่ออาหารที่อยากเช็คส่งมาได้เลยนะครับ'
      ].join('\n')
    };
    return client.replyMessage({
      replyToken: event.replyToken,
      messages: [welcomeMessage]
    });
  }

  // 2. ถ้าไม่ใช่ Message Event ให้ข้าม
  if (event.type !== 'message') {
    return Promise.resolve(null);
  }

  try {
    // 3. [Phase 5] กรณีผู้ใช้ส่งข้อความเสียง (LINE Audio Message / Voice Note)
    if (event.message.type === 'audio') {
      const audioResponses = await handleAudioMessage(event);
      return await client.replyMessage({
        replyToken: event.replyToken,
        messages: Array.isArray(audioResponses) ? audioResponses.slice(0, 5) : [audioResponses]
      });
    }

    // 4. ถ้าไม่ใช่ข้อความตัวอักษร (เช่น สติกเกอร์/รูปภาพ) ให้ข้าม
    if (event.message.type !== 'text') {
      return Promise.resolve(null);
    }

    const userText = event.message.text.trim();
    const userId = event.source.userId;

    // ส่งต่อไปให้ handleFoodCheck (ตรวจสอบฉุกเฉิน / ภูมิแพ้ / คำนวณปริมาณอาหาร / เช็คอาหาร ตามลำดับ)
    const responseMessage = await handleFoodCheck(userText, userId);

    if (responseMessage) {
      return await client.replyMessage({
        replyToken: event.replyToken,
        messages: Array.isArray(responseMessage) ? responseMessage : [responseMessage]
      });
    }
  } catch (err) {
    console.error('❌ Error handling event:', err);
    // กรณีเกิดข้อผิดพลาด ให้ตอบกลับด้วยการ์ดแจ้งเตือนระบบขัดข้องที่ชัดเจนและให้คำแนะนำฉุกเฉิน
    return client.replyMessage({
      replyToken: event.replyToken,
      messages: [createSystemErrorFlex()]
    });
  }
}

module.exports = {
  handleEvent
};
