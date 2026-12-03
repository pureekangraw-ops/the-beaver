# The Beaver

หน้าร้านงานภาพจาก Stitch รุ่น undo. รอบนี้เปิดให้ตัดสติกเกอร์ภาพนิ่ง LINE จากแผ่นกริด 4 × 4 เท่านั้น ภาพช่องแรกใช้เป็นค่าเริ่มต้นของ main และ tab ซึ่งเปลี่ยนได้จากหน้าถาดผลงาน

## ทดสอบเดโมเว็บด้วยบัญชีสำรอง

เปิด [Beaver Demo](https://beaver-demo.yggmetro.com/) ในหน้าต่างไม่ระบุตัวตน ใช้บัญชีสำรองที่ได้รับอนุญาต และกรอกรหัสครั้งเดียวบนหน้า Cloudflare เท่านั้น ไม่ส่งรหัสทางแชต

1. กด **ใช้ภาพตัวอย่าง Beaver** → **ส่งให้บีเวอร์จัดการ →** ควรเห็นถาดครบ 18 ช่อง
2. ติ๊ก **ตรวจครบทุกช่องแล้ว** → **แพ็กงานและรับไฟล์** → **ดาวน์โหลด ZIP**
3. เปิด ZIP: ต้องมีไฟล์ PNG ครบ `01.png` ถึง `16.png`, `main.png` และ `tab.png` เท่านั้น เปิดดูภาพตัวอย่างหนึ่งภาพและตรวจว่าไม่มีช่องว่างหรือภาพผิดช่อง

**ผ่าน:** บัญชีสำรองเข้าได้และเปิด ZIP ครบจริงบนอุปกรณ์ที่ใช้ทดสอบ  
**ถ้าติด:** จดว่าติดที่เข้าระบบ, ตัดภาพ, แพ็ก หรือดาวน์โหลด พร้อมข้อความที่เห็น ชื่อเบราว์เซอร์ และเวลา ไม่ต้องส่งรหัสหรือภาพงานจริงถึงผู้ดูแล

**ขอบเขต:** เดโมเวอร์ชันนี้ใช้ภาพนิ่งแบบกริด 4 × 4 ไม่ใช่ช่องทางเปิดขายหรือรับรองการอนุมัติ LINE การเปิด Studio จากใน ChatGPT เป็นอีกการทดสอบหนึ่ง ยังไม่ได้เปิด MCP ออนไลน์และต้องเช็กเมนูเชื่อมแอปในบัญชีสำรองก่อน

## เปิดในเครื่อง

ต้องมี Node.js 22+ และ checkout ของ ygg-beaver ที่มี commit 4177d8eb4aa4109fecba39ab3a37c81c93412241

```sh
BEAVER_ENGINE_REPO='/path/to/ygg-beaver' node server.mjs
```

เปิด http://127.0.0.1:4178 เลือกภาพหรือกดใช้ภาพตัวอย่าง ตรวจ 18 ช่อง (16 สติกเกอร์, main และ tab) และกดแพ็กงาน ระบบส่ง ZIP ที่รวม PNG เท่านั้น

เซิร์ฟเวอร์ในเครื่องโหลดโมดูล Beaver จาก Git revision ที่ระบุ ฝั่งหน้าเว็บส่งเฉพาะ PNG ไปที่ `/api/images/cut` หรือถาด PNG ไปที่ `/api/images/zip` รูปที่ส่งถูกประมวลผลในหน่วยความจำและตอบกลับในรอบเดียว สะพานไม่ต้องใช้บัญชีหรือสิทธิ์ Beaver เจ้าของ

สำหรับบัญชีสำรองหรือ OpenAI reviewer ต้องมีการติดตั้งแยกสำหรับเดโมที่มีการยืนยันตัวตนและจำกัดการใช้งานก่อนเปิดผ่านเครือข่าย เซิร์ฟเวอร์นี้รับเฉพาะ localhost และไม่มี MCP endpoint

## ตัวอย่างสะพาน MCP สำหรับ ChatGPT (ยังไม่ได้ติดตั้งออนไลน์)

นี่เป็นบริการแยก ไม่แก้ Worker โรงงาน ไม่สร้างฐานข้อมูล ไม่ใช้ API แบบเสียเงิน และไม่เก็บภาพหรือ ZIP ฝั่งเซิร์ฟเวอร์หลังตอบกลับ แอปใน ChatGPT มีเครื่องมือเดียวคือเปิดหน้า Sticker Studio ส่วนอัปโหลดรูปและดาวน์โหลด ZIP ทำในหน้าเว็บที่ยืนยันตัวตนแล้ว (ไม่แนบภาพหรือส่งโทเคนผ่านแชต)

ก่อนเปิดเดโม:
1. ใช้โฮสต์ Node.js 22+ ที่แยกจาก production และใช้ HTTPS ผ่าน Cloudflare; Node ฟัง loopback เป็นค่าเริ่มต้น ส่ง original Host header มาที่ origin และอย่าเปิด origin ออกอินเทอร์เน็ต
2. สร้าง Cloudflare Access application แยกสองตัว: โฮสต์เว็บ (self-hosted, login) และโฮสต์ MCP ที่ path `/mcp` (Managed OAuth) อนุญาตเฉพาะอีเมลบัญชีทดสอบที่เจ้าของยืนยัน ไม่แก้ policy โรงงานเดิม ตั้ง redirect URI จากหน้าสร้างแอป ChatGPT ให้ตรงตามที่แสดง ไม่ใช้ wildcard [คู่มือ Cloudflare](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/).
3. ติดตั้งด้วย `npm ci`; mount checkout `ygg-beaver` แบบ read-only ที่มี revision ที่ระบุข้างต้น ใช้ engine สามโมดูลจาก revision เดิม ห้ามใช้ credential โรงงานใน runtime ตั้งค่าผ่าน environment (ไม่ commit หรือส่ง secret):
   - `BEAVER_ENGINE_REPO` — checkout ของ engine
   - `BEAVER_WEB_ORIGIN`, `BEAVER_MCP_ORIGIN` — HTTPS สองโฮสต์ที่ไม่ซ้ำกัน
   - `BEAVER_ACCESS_ISSUER` — HTTPS ของทีม Cloudflare Access
   - `BEAVER_ACCESS_AUD` และ `BEAVER_MCP_ACCESS_AUD` — audience จาก Access app ของเว็บและ MCP ตามลำดับ ต้องไม่ซ้ำ
   - `BEAVER_ALLOWED_EMAIL` — อีเมลเดียวที่ยืนยันแล้ว; `PORT` เป็นตัวเลือก
4. สั่ง `npm start` จาก checkout นี้; ในบัญชีทดสอบเชื่อม `BEAVER_MCP_ORIGIN/mcp` แบบ OAuth โดยใช้ metadata ที่ Cloudflare ให้ ไม่ติดตั้งแอปรวมของโรงงานหรือส่ง token ให้บัญชีทดสอบ
5. ตรวจรับหนึ่งรอบ: บัญชีสำรองพบเพียง `open_sticker_studio`, เปิดหน้า, ใช้ภาพตัวอย่าง, เปิด ZIP ที่มี 01–16 + main/tab และบัญชีอื่นไม่ผ่าน Access นอกขอบเขตงานนี้: แต่งธีม LINE, เปิดขาย, ให้บุคคลทั่วไปสมัคร หรือปรับสิทธิ์โรงงาน

หลักฐานในเครื่อง: `BEAVER_TEST_ENGINE_DIR=/path/to/pinned-checkout npm test` ใช้ JWT fixture และโมดูล engine จริง ตรวจว่าไม่มีสิทธิ์เมื่อไม่ได้ลงชื่อ/เป็นคนละอีเมล/ใช้ JWT จากคนละ Access app จากนั้นเรียก MCP และ PNG → ZIP ผ่าน HTTP. ไม่ใช่หลักฐาน OAuth จริงกับ ChatGPT หรือ Cloudflare.

## Cloudflare Worker: เดโมเว็บโดยตรง
เดโมเว็บแยกที่ [beaver-demo.yggmetro.com](https://beaver-demo.yggmetro.com/) ใช้ Worker `the-beaver-private-demo` ภายใต้ Cloudflare Access ไม่ต้องมี Node host แยกหรือใช้ credential โรงงาน ไม่รวม MCP ใน Worker รุ่นนี้; ตัวอย่าง Node MCP ข้างต้นเป็นอีกเส้นทางหนึ่ง

1. ใช้ `npm ci` และ `node cloudflare/prepare-engine.mjs /path/to/ygg-beaver` เพื่อดึง 3 โมดูลจาก revision ที่ระบุเข้าพื้นที่ build เท่านั้น (ไม่ commit โมดูลหรือ bundle)
2. รัน `node cloudflare/build.mjs`. อัปโหลด `.worker-build/beaver-worker.mjs` เป็น module พร้อม `nodejs_compat`. ตั้ง bindings: `BEAVER_WEB_ORIGIN`, `BEAVER_ACCESS_ISSUER`, `BEAVER_ACCESS_AUD`, `BEAVER_ALLOWED_EMAIL`; ห้ามใส่อีเมลหรือคีย์จริงใน repo
3. สร้าง Access สำหรับ hostname ตรงตัวและอนุญาตเพียงผู้ทดสอบที่ยืนยันแล้ว จากนั้นปิด workers.dev และ Preview URLs ก่อนผูก custom domain ห้ามแก้ Access ของโรงงาน
4. ตรวจด้วยภาพตัวอย่าง 4×4: เข้าด้วยบัญชีที่อนุญาต → หน้าส่งภาพ → ตัด 16 ช่อง → ดาวน์โหลด ZIP → เปิดดู 18 ไฟล์. การทดสอบ local หรือหน้า login ไม่ใช่หลักฐานว่าบัญชีจริงดาวน์โหลดแล้ว

### ส่ง PNG ด้วยลิงก์ใบงานเดิม

ใน Private Studio ให้กด **สร้างใบงานและส่ง PNG** หรือเปิดใบงานเดิมแล้วกด **ส่ง PNG เข้าใบงานนี้**. หน้าส่งไฟล์ใช้ `/o/<order_id>/upload` บน `BEAVER_WEB_ORIGIN` และใช้บัญชีที่ Cloudflare Access อนุญาต. ผู้ใช้เก็บ URL เดิมไว้เปิดอีกครั้งได้.

เมื่อกดส่ง ระบบสร้างเซสชัน R2 อายุไม่เกิน 15 นาทีสำหรับใบงานนั้น. ถ้าเซสชันหมดอายุหรือ R2 ปฏิเสธลิงก์ ระบบลองออกลิงก์ใหม่ให้หนึ่งครั้ง. หากการลงทะเบียนหลัง PUT ยังไม่ยืนยัน ปุ่มลองซ้ำจะใช้เซสชันเดิม. เส้นทางลูกค้าสาธารณะและลิงก์ส่งไฟล์ให้บุคคลอื่นยังมีอยู่ตามเดิม.
