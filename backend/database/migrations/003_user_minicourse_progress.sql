create table if not exists public.user_minicourse_lessons (
  user_id uuid not null references public.profiles(id) on delete cascade,
  lesson_id text not null,
  completed_at timestamptz not null default now(),
  primary key (user_id, lesson_id)
);

create table if not exists public.user_minicourse_modules (
  user_id uuid not null references public.profiles(id) on delete cascade,
  module_id text not null,
  best_score integer not null default 0 check (best_score between 0 and 100),
  last_score integer not null default 0 check (last_score between 0 and 100),
  last_correct integer not null default 0 check (last_correct >= 0),
  question_count integer not null default 0 check (question_count >= 0),
  attempts integer not null default 0 check (attempts >= 0),
  passed_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (user_id, module_id)
);

create table if not exists public.user_minicourse_completions (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  completed_at timestamptz not null default now()
);

create index if not exists user_minicourse_lessons_user_idx
  on public.user_minicourse_lessons (user_id);
create index if not exists user_minicourse_modules_user_idx
  on public.user_minicourse_modules (user_id);

alter table public.user_minicourse_lessons enable row level security;
alter table public.user_minicourse_modules enable row level security;
alter table public.user_minicourse_completions enable row level security;

revoke all on public.user_minicourse_lessons, public.user_minicourse_modules,
  public.user_minicourse_completions from anon, authenticated;

update public.user_cycles as cycles
set state = 'LEARNING',
    state_updated_at = now()
where cycles.status = 'ACTIVE'
  and cycles.state = 'FINAL_QUIZ'
  and not exists (
    select 1
    from public.user_minicourse_completions as completions
    where completions.user_id = cycles.user_id
  );
