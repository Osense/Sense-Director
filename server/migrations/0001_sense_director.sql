-- 쎈스 디렉터 — Supabase WSNS 프로젝트(cqqhvxrgugomyekbpwqp) 표
-- 접두어 dr_ (sd_ 는 쎈스드롭이 쓰고 있음)
-- 브라우저는 이 표를 직접 읽거나 쓰지 않는다: RLS를 켜고 anon·authenticated 권한을 모두 회수,
-- Cloudflare Worker(sense-director)가 secret 키로만 읽고 쓴다. (쎈스드롭과 같은 방식)
-- 회원은 WSNS 통합 계정(auth.users). 탈퇴하면 그 회원의 폴더·프로젝트·요청·파일 기록이 함께 지워지고,
-- R2 파일은 Worker Cron 이 dr_files 에 없는 것(고아)을 지운다.

-- 폴더 (최대 3단계, 깊이 검사는 Worker)
create table if not exists public.dr_folders (
  id          text primary key,
  owner_id    uuid not null references auth.users(id) on delete cascade,
  parent_id   text references public.dr_folders(id) on delete set null,
  name        text not null check (char_length(name) between 1 and 80),
  sort        integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists dr_folders_owner on public.dr_folders(owner_id);
comment on table public.dr_folders is '쎈스 디렉터 프로젝트 폴더. Worker 가 secret 키로만 읽고 쓴다.';

-- 프로젝트: 자주 거르는 값만 열로, 나머지(영상 링크·수정본·디렉터 안내·납품 등)는 data jsonb
create table if not exists public.dr_projects (
  id          text primary key,
  owner_id    uuid not null references auth.users(id) on delete cascade,
  folder_id   text references public.dr_folders(id) on delete set null,
  title       text not null default '',
  sort        integer not null default 0,
  done        boolean not null default false,
  pin_hash    text,                 -- sha256(salt + pin) — 클라이언트 입장 확인
  salt        text,
  data        jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists dr_projects_owner on public.dr_projects(owner_id, done);
comment on table public.dr_projects is '쎈스 디렉터 프로젝트. data = 영상 링크·수정본(vers)·디렉터 안내(notes)·납품(delivery) 등.';

-- 클라이언트가 보낸 수정요청 묶음 (한 번 보낸 것 = 한 줄). 항목 상태·댓글도 items 안에 함께
create table if not exists public.dr_requests (
  id          text primary key,     -- 앱의 rid
  project_id  text not null references public.dr_projects(id) on delete cascade,
  from_name   text not null default '',
  items       jsonb not null default '[]'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists dr_requests_project on public.dr_requests(project_id, created_at);
comment on table public.dr_requests is '쎈스 디렉터 수정요청. items = [{id,t,x,y,tx,st,rp,v,...}] — Worker 가 항목별로 합친다.';

-- R2 에 올린 파일 (검수 영상·문서, 최종본). 이번 달 업로드 = kind 가 source 인 ready 파일의 합
create table if not exists public.dr_files (
  key         text primary key,     -- R2 객체 키: u/<owner>/<project>/<id>.<ext>
  owner_id    uuid not null references auth.users(id) on delete cascade,
  project_id  text references public.dr_projects(id) on delete set null,
  kind        text not null default 'source' check (kind in ('source', 'final')),
  name        text not null,
  size        bigint not null check (size >= 0),
  mime        text not null default 'application/octet-stream',
  status      text not null default 'uploading' check (status in ('uploading', 'ready')),
  upload_id   text,                 -- R2 멀티파트
  expires_at  timestamptz,          -- 최종본 30일
  created_at  timestamptz not null default now()
);
create index if not exists dr_files_owner on public.dr_files(owner_id, created_at);
create index if not exists dr_files_project on public.dr_files(project_id);
create index if not exists dr_files_expires on public.dr_files(expires_at) where expires_at is not null;
comment on table public.dr_files is '쎈스 디렉터 R2 파일 기록. 버킷 sense-director-files.';

-- 요금제 (결제 연동 전: 직접 넣어 켠다). 없으면 free
create table if not exists public.dr_plans (
  user_id     uuid primary key references auth.users(id) on delete cascade,
  plan        text not null check (plan in ('free', 'p1', 'p2')),
  extra_gb    integer not null default 0 check (extra_gb >= 0),
  expires_at  timestamptz,
  updated_at  timestamptz not null default now()
);
comment on table public.dr_plans is '쎈스 디렉터 요금제·추가 용량. Worker 가 secret 키로만 읽는다.';

alter table public.dr_folders  enable row level security;
alter table public.dr_projects enable row level security;
alter table public.dr_requests enable row level security;
alter table public.dr_files    enable row level security;
alter table public.dr_plans    enable row level security;
revoke all on public.dr_folders, public.dr_projects, public.dr_requests, public.dr_files, public.dr_plans from anon, authenticated;
