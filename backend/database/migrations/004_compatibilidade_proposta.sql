-- Migration 004: compatibilizacao com a proposta de aplicativo web
-- (debates escritos, dimensoes de avaliacao, progresso de leitura, bloqueio robusto)

-- 1. Debates escritos: permitir media_type TEXT e content_text
alter table public.videos
  add column if not exists media_type text not null default 'VIDEO'
    check (media_type in ('VIDEO', 'TEXT')),
  add column if not exists content_text text;

-- Ajustar constraint de duration_seconds para permitir 0 em debates escritos
alter table public.videos drop constraint if exists videos_duration_seconds_check;
alter table public.videos
  add constraint videos_duration_seconds_check check (
    (media_type = 'VIDEO' and duration_seconds > 0)
    or (media_type = 'TEXT' and duration_seconds = 0)
  );

alter table public.videos
  alter column youtube_url drop not null,
  alter column youtube_id drop not null;

-- 2. Dimensao de avaliacao nas questoes
alter table public.questions
  add column if not exists dimension text not null default 'CAPACIDADE_CRITICA'
    check (dimension in ('CAPACIDADE_CRITICA', 'ANALISE_DISCURSO', 'CONHECIMENTO_TECNICO'));

-- 3. Progresso de leitura (equivalente a video_progress para debates escritos)
create table if not exists public.reading_progress (
  cycle_id uuid not null references public.user_cycles(id) on delete cascade,
  stage text not null check (stage in ('INITIAL_READING', 'FINAL_READING')),
  unique_percent integer not null default 0 check (unique_percent between 0 and 100),
  completed_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (cycle_id, stage)
);

alter table public.reading_progress enable row level security;

drop policy if exists "reading_progress_select_own_or_admin" on public.reading_progress;
create policy "reading_progress_select_own_or_admin" on public.reading_progress
  for select to authenticated
  using (
    exists (
      select 1 from public.user_cycles c
      where c.id = cycle_id and (c.user_id = (select auth.uid()) or (select public.is_admin()))
    )
  );

revoke all on public.reading_progress from anon, authenticated;
grant select on public.reading_progress to authenticated;

create index if not exists reading_progress_cycle_idx on public.reading_progress (cycle_id);

-- 4. Equivalencia entre debates (pre/pos)
alter table public.videos
  add column if not exists difficulty_level integer not null default 1 check (difficulty_level between 1 and 5),
  add column if not exists equivalence_group text;

create index if not exists videos_equivalence_group_idx on public.videos (equivalence_group);