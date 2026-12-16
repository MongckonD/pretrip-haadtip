# D-Trip · หาดทิพย์ (Haad Thip)

> **โปรเจกต์นี้คือเว็บของหาดทิพย์เท่านั้น** แยกจากโปรเจกต์ไทยน้ำทิพย์ (`D:\Pre_trip`) เมื่อ 2026-12-16
> - เว็บ: https://dtrip-haadtip.heyrockydev.com · Worker `d-trip-haadtip`
> - ฐานข้อมูล D1 `pretrip-ppe-haadtip` · R2 `pretrip-inspection-photos-haadtip`, `pretrip-driver-licenses-haadtip`
> - deploy: `npm run deploy` · migration: `npm run db:migrate:remote`
> - migration 0001–0040 เหมือนโปรเจกต์เดิม ตั้งแต่ 0041 เป็นของหาดทิพย์เอง (เช่น ระบบสาขา)
> - แก้บั๊กในส่วนที่ใช้ร่วมกัน ต้องแก้ทั้งสองโปรเจกต์
> - ยังไม่มีเว็บทดสอบ: ช่วงที่ยังไม่มีคนใช้งาน ใช้เว็บหาดทิพย์ทดสอบไปเลย (ทดสอบในเครื่องให้ผ่านก่อนทุกครั้ง)

### ระบบสาขา (migration 0041) — เฟส 1: ฐานข้อมูล + สิทธิ์ · เฟส 2: หน้าจอจัดการสาขา
- 19 สาขา (ตาราง `branches`) รหัสชั่วคราว B01–B19 เปลี่ยนเป็นรหัสจริงได้ทีหลัง (ข้อมูลผูกกับเลขภายในของสาขา ไม่ใช่รหัส)
- admin ที่ไม่ผูกสาขา = **admin กลาง** เห็นทุกสาขา · admin ที่ผูกสาขา (`users.branch_id`) = **admin สาขา** เห็น/แก้เฉพาะสาขาตัวเอง · พนักงานเห็นเฉพาะสาขาของตัวเอง (`employees.branch_id`)
- ใบตรวจรถ / PPE / เวลาทำงาน / ร้านค้า ประทับสาขาตอนบันทึก ย้ายรถหรือคนไปสาขาอื่น ประวัติเดิมอยู่สาขาเดิม
- ทีมต้องเป็นสาขาเดียวกับรถ (ฐานข้อมูลบังคับ) · ทะเบียนรถและรหัสพนักงานไม่ซ้ำทั้งบริษัท
- ข้อมูลที่ยังไม่ระบุสาขา (ทุกอย่างก่อน 0041) ทำงานเหมือนเดิม จนกว่าจะใส่สาขาให้
- เฟส 2 (หน้าตั้งค่า): กล่อง "สาขา" (admin กลาง: แก้รหัส/ชื่อ, เปิด/ปิด, เพิ่มสาขา, จำนวนรถ/พนักงาน/ผู้ดูแลต่อสาขา) · ช่องสาขา + ตัวกรองในกล่องพนักงานและทะเบียนรถ (ย้ายระหว่างสาขาต้องกด "ยืนยันย้าย") · สิทธิ์ผู้ใช้ = ผู้ใช้ / ผู้ดูแลกลาง / ผู้ดูแลสาขา X · นำเข้าไฟล์มีคอลัมน์ "สาขา" (ชื่อหรือรหัส; ว่าง = คนเดิมอยู่สาขาเดิม, คนใหม่เข้าสาขาที่เลือกบนหน้า) · หัวหน้าเว็บบอกสาขาของบัญชี
- เฟสต่อไป: 3 เลือกสาขาและภาพรวมทุกสาขา (admin กลาง) · 4 LINE bot แยกสาขา + สรุป 19 สาขาส่ง LINE ฝ่าย / ผอ. (ไม่มีบัญชีผู้บริหารบนเว็บ)
- รายละเอียด: `worker/branch.ts`, `cloudflare/migrations/0041_branches.sql`

## D-Trip · Delivery Team App

ระบบสำหรับทีมส่งสินค้า: ตรวจรถก่อนออกงาน, ตรวจ PPE, บันทึกเวลาการทำงาน, เวลาร้านค้า และส่งมอบเงินที่สาขา
พร้อมหน้าผู้ดูแลระบบสำหรับอนุมัติ ดูรายงาน และดาวน์โหลดข้อมูล

- **Frontend:** React 18 + Vite + TypeScript
- **Backend:** Cloudflare Worker (API) + D1 (ฐานข้อมูล) + R2 (รูปถ่าย)
- **Login:** รหัสพนักงาน + รหัสผ่าน · ไม่ได้ใช้งาน 30 นาที หรือปิดเบราว์เซอร์ = ออกจากระบบ

## เว็บไซต์

| | ที่อยู่ | ฐานข้อมูล / รูป | deploy |
|---|---|---|---|
| เว็บจริง | https://dtrip.heyrockydev.com | D1 `pretrip-ppe` · R2 `pretrip-inspection-photos`, `pretrip-driver-licenses` | `npm run deploy` |
| เว็บทดลอง | https://dtrip-test.heyrockydev.com | D1 `pretrip-ppe-staging` · R2 `*-staging` (แยกจากเว็บจริงทั้งหมด) | `npm run deploy:staging` |

ลำดับการทำงาน: แก้ในเครื่อง → `npm run test:delivery` → ขึ้นเว็บทดลอง → ขึ้นเว็บจริง

ค่าของเว็บทดลอง (`.env.staging`, สคริปต์ `deploy:staging` / `build:staging`, บล็อก `[env.staging]` ใน `wrangler.toml`) อยู่ใน branch `staging` เท่านั้น ไม่อยู่ใน `main`

## การใช้งาน

แต่ละ role เข้าได้หน้าเดียว: login ที่ `/` แล้ว admin ไป `/admin/` ส่วนพนักงานอยู่ที่ `/`

### พนักงาน (`user`)

| แท็บ | ทำอะไร |
|---|---|
| ตรวจรถ `/vehicle` | ตรวจ 23 ข้อ + รูปรถ + เลขไมล์ · D-Man เลือกเป็นคนที่ login ให้อัตโนมัติ · ต้องเป็น D-Man หรือ Helper ของรถคันนั้นถึงบันทึกได้ · 1 คนอยู่ได้ทีมเดียวต่อวัน |
| PPE `/ppe` | ตรวจ PPE ของทุกคนในทีม (รูปทีมยืนยันการตรวจ: สวิตช์ `ppePhoto`) |
| Time activities `/time-activities` | เริ่มงาน / จบงาน · บันทึกเวลาร้านค้า (รูปหน้าร้าน, จับเวลาในร้าน, รูปอุปกรณ์ก่อน/หลัง, ยกเลิกร้านพร้อมเหตุผล) · ถึงสาขา (สวิตช์ `branchArrival`) · ส่งมอบเงินที่สาขา |
| ใบขับขี่ `/license` | ถ่ายรูปใบขับขี่ อ่านข้อมูลด้วย OCR · แจ้งเตือนก่อนหมดอายุ 60 วัน |

- login ครั้งแรกต้องยอมรับความยินยอมการใช้ข้อมูลส่วนบุคคล (`src/lib/consent.ts`) และเปลี่ยนรหัสผ่านเริ่มต้น
- ทุกคนในทีมเห็นงานของรถคันเดียวกัน · ปุ่มที่ลบหรือยกเลิกต้องแตะ 2 ครั้ง (ไม่มี pop-up)

### ผู้ดูแลระบบ (`admin`)

| แท็บ | ทำอะไร |
|---|---|
| หน้าหลัก `/admin/home` | ภาพรวมของวัน · ข้อมูลเวลาร้านค้า (ช่วงวันที่ ≤ 31 วัน, ถึงสาขา / ส่งมอบเงิน, ดาวน์โหลด CSV) |
| สถานะรถ `/admin/vehicle-status` | ผลการตรวจรถ + อนุมัติ / ไม่อนุมัติ · บันทึกโดย / แก้ไขล่าสุดโดย |
| PPE `/admin/ppe` | ผลการตรวจ PPE (+ รูปทีม เมื่อเปิดสวิตช์) |
| สรุป `/admin/summary` | สรุปผลการทำงานรายคน / รายวัน |
| ภาพรวม `/admin/overview` | ภาพรวมประจำเดือน (กราฟ) |
| ข้อมูล `/admin/data` | ตาราง DATA รถ, DATA PPE, DATA เวลาร้านค้า และดาวน์โหลด |
| ใบขับขี่ `/admin/licenses` | ใบขับขี่ที่พนักงานส่งแล้ว |
| ตั้งค่า `/admin/settings` | ผู้ใช้งานระบบ, พนักงาน, รถ, รายการตรวจ, นำเข้าจาก Excel |

## สวิตช์เปิด-ปิดฟังก์ชัน

ฟังก์ชันที่ยังไม่ปล่อยใช้เก็บโค้ดไว้แต่ซ่อนด้วยสวิตช์ 2 ชั้น ต้องตั้งให้ตรงกันทั้งคู่:
หน้าเว็บ `VITE_FEATURE_*` (`.env.production` / `.env.staging`, อ่านใน `src/lib/features.ts`) และ Worker `FEATURE_*` (`wrangler.toml`)

| สวิตช์ | ฟังก์ชัน | เว็บจริง | เว็บทดลอง |
|---|---|---|---|
| `STORE_LOG` | บันทึกเวลาร้านค้า + ข้อมูลเวลาร้านค้า (admin) | เปิด | เปิด |
| `MONEY_HANDOVER` | ส่งมอบเงินที่สาขา | เปิด | เปิด |
| `PPE_PHOTO` | รูปทีมยืนยันการตรวจ PPE (บังคับก่อนบันทึก) | ปิด | เปิด |
| `BRANCH_ARRIVAL` | ถึงสาขา (ต้องเปิด `MONEY_HANDOVER` ด้วย) | ปิด | เปิด |

เปิดใช้: ตั้งเป็น `1` ทั้งใน `.env.production` และ `[vars]` ของ `wrangler.toml` แล้ว `npm run deploy` (ไม่ต้องแก้ฐานข้อมูล)

## รันในเครื่อง

```bash
npm install
npm run dev          # โหมดทดสอบ http://localhost:5173 — ไม่มี login, ข้อมูลอยู่ในเบราว์เซอร์
```
```bash
npm run dev:api      # Worker + D1/R2 ในเครื่อง (port 8787) — ค่าสวิตช์อยู่ใน .dev.vars
npm run dev:cf       # หน้าเว็บที่ต่อกับ Worker ในเครื่อง
```

## ทดสอบ

```bash
npm run test:delivery                  # ทดสอบ API กับ Worker + D1 ในเครื่อง (ลบข้อมูลทดสอบเองเมื่อจบ)
SWITCHES_OFF=1 npm run test:delivery   # ทดสอบแบบเว็บจริง (ปิด PPE_PHOTO และ BRANCH_ARRIVAL)
```
- ต้องมีบัญชีตัวอย่างในฐานข้อมูลเครื่อง: `super1` (admin), `staff1` / `staff2` (user) — ใส่ให้ด้วย `npm run db:seed:local` (ไฟล์ `tests/local-seed.sql`, ฐานข้อมูลในเครื่องเท่านั้น)
- ทุกกฎใหม่ต้องมีเทสต์ก่อนขึ้นเว็บ

## ฐานข้อมูล

- migration อยู่ใน `cloudflare/migrations/` (ล่าสุด 0036) · ER diagram, พจนานุกรมข้อมูล, view และกฎของฐานข้อมูลอยู่ใน [`cloudflare/README.md`](cloudflare/README.md)
- รูปเก็บใน R2 ส่วน D1 เก็บแค่ key · รูปที่ไม่ได้ใช้เกิน 24 ชม. ถูกลบอัตโนมัติทุกคืน (cron `0 20 * * *` UTC)

```bash
npx wrangler d1 migrations apply pretrip-ppe --local     # ในเครื่อง
npx wrangler d1 migrations apply pretrip-ppe --remote    # เว็บจริง
```

ก่อนแก้ฐานข้อมูลจริง: บันทึกจุดย้อนเวลา (`npx wrangler d1 time-travel info pretrip-ppe`), นับข้อมูลก่อน/หลัง
แล้วตรวจ `PRAGMA quick_check` และ `PRAGMA foreign_key_check` · ย้อนกลับได้ 30 วันด้วย `wrangler d1 time-travel restore`

## โครงสร้างโค้ด

```
worker/                 Cloudflare Worker API
  index.ts              เส้นทาง API + เลือกหน้าตาม role
  auth.ts               login, session, สิทธิ์
  routes.ts             ตรวจรถ, PPE, ข้อมูลหลัก, รูป
  trip-routes.ts        เริ่มงาน / จบงาน
  store-photo-routes.ts บันทึกเวลาร้านค้า + ข้อมูลเวลาร้านค้า (admin)
  money-routes.ts       ส่งมอบเงิน + ถึงสาขา
src/
  App.tsx, pages/       หน้าพนักงาน
  admin/                หน้าผู้ดูแลระบบ
  components/           ส่วนที่ใช้ร่วมกัน (AppShell, Toast, Lightbox, ConfirmButton, …)
  lib/                  api (ตัวสลับ) · api.cloudflare (API จริง) · api.mock (โหมดทดสอบ) · features · types
cloudflare/migrations/  SQL ของ D1
tests/                  ทดสอบ API (delivery-plan.test.mjs)
wrangler.toml           ค่า Worker, D1, R2, สวิตช์
```
