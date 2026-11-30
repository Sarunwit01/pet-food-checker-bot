-- รันใน Supabase > SQL Editor

-- 1. ตารางเก็บข้อมูลอาหารที่ AI ค้นคว้าเรียนรู้เพิ่มเติม
create table if not exists public.learned_foods (
  id text primary key,
  data jsonb not null,
  created_at timestamptz not null default now()
);
alter table public.learned_foods enable row level security;

-- 2. ตารางเก็บโปรไฟล์สัตว์เลี้ยงของผู้ใช้ (ชื่อสัตว์เลี้ยง ชนิดสัตว์ และรายการอาหารที่แพ้)
create table if not exists public.pet_profiles (
  user_id text primary key,
  pet_name text,
  pet_type text,
  allergies jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.pet_profiles enable row level security;
