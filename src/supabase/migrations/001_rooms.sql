begin;

create table public.rooms (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[A-Z0-9]{6}$'),
  created_by uuid not null default auth.uid(),
  study_minutes integer not null default 25 check (study_minutes between 1 and 180),
  break_minutes integer not null default 5 check (break_minutes between 1 and 180),
  phase text not null default 'study' check (phase in ('study', 'break')),
  status text not null default 'idle' check (status in ('idle', 'running', 'paused')),
  phase_started_at timestamptz,
  paused_remaining_seconds integer check (paused_remaining_seconds between 1 and 10800),
  created_at timestamptz not null default now(),
  check ((status = 'running') = (phase_started_at is not null)),
  check ((status = 'paused') = (paused_remaining_seconds is not null))
);

alter table public.rooms enable row level security;

revoke all on public.rooms from public, anon, authenticated;
grant select on public.rooms to authenticated;

create policy rooms_read on public.rooms
  for select to authenticated
  using (true);

create function public.create_room()
returns public.rooms
language plpgsql
security definer
set search_path = ''
as $$
declare
  result public.rooms;
  alphabet constant text := 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  candidate text;
begin
  if auth.uid() is null then
    raise exception 'Sign in required';
  end if;

  loop
    candidate := '';
    for position in 1..6 loop
      candidate := candidate || substr(alphabet, 1 + floor(random() * 36)::integer, 1);
    end loop;

    insert into public.rooms (code)
    values (candidate)
    on conflict (code) do nothing
    returning * into result;

    if found then
      return result;
    end if;
  end loop;
end;
$$;

-- Serialize actions for a given room by locking its row before calculating time.
create function public.change_timer(
  room_code text,
  action text,
  study integer,
  rest integer
)
returns public.rooms
language plpgsql
security definer
set search_path = ''
as $$
declare
  room public.rooms;
  server_time timestamptz;
  duration integer;
  remaining integer;
  other_phase text;
begin
  if auth.uid() is null then
    raise exception 'Sign in required';
  end if;

  select * into room
  from public.rooms
  where code = upper(trim(room_code))
  for update;

  if not found then
    raise exception 'Room code does not exist';
  end if;

  server_time := now();
  duration := 60 * case room.phase
    when 'study' then room.study_minutes else room.break_minutes
  end;
  other_phase := case room.phase when 'study' then 'break' else 'study' end;

  remaining := case room.status
    when 'running' then greatest(0, ceil(extract(epoch from (
      room.phase_started_at + make_interval(secs => duration)
      - greatest(server_time, room.phase_started_at)
    ))))::integer
    when 'paused' then room.paused_remaining_seconds
    else duration
  end;

  case action
    when 'start' then
      if room.status = 'running' and remaining > 0 then
        return room;
      end if;

      if room.status = 'paused' then
        room.phase_started_at := server_time - make_interval(secs => duration - remaining);
      else
        if room.status = 'running' then
          room.phase := other_phase;
        end if;
        room.phase_started_at := server_time;
      end if;

      room.status := 'running';
      room.paused_remaining_seconds := null;

    when 'pause' then
      if room.status <> 'running' or remaining = 0 then
        return room;
      end if;

      room.status := 'paused';
      room.phase_started_at := null;
      room.paused_remaining_seconds := remaining;

    when 'reset', 'skip' then
      if action = 'skip' then
        room.phase := other_phase;
      end if;

      room.status := 'idle';
      room.phase_started_at := null;
      room.paused_remaining_seconds := null;

    when 'durations' then
      if study is null or rest is null
        or study not between 1 and 180 or rest not between 1 and 180 then
        raise exception 'Durations must be between 1 and 180 minutes';
      end if;

      if room.status = 'paused' then
        room.paused_remaining_seconds := greatest(
          1, remaining - duration + 60 * case room.phase when 'study' then study else rest end
        );
      elsif room.status = 'running' and remaining = 0 then
        room.phase := other_phase;
        room.status := 'idle';
        room.phase_started_at := null;
      end if;

      room.study_minutes := study;
      room.break_minutes := rest;

    else
      raise exception 'Unknown timer action';
  end case;

  update public.rooms as r
  set phase = room.phase,
      status = room.status,
      phase_started_at = room.phase_started_at,
      paused_remaining_seconds = room.paused_remaining_seconds,
      study_minutes = room.study_minutes,
      break_minutes = room.break_minutes
  where r.id = room.id
  returning r.* into room;

  return room;
end;
$$;

create function public.timer_start(room_code text)
returns public.rooms
language sql security definer set search_path = ''
as $$ select public.change_timer(room_code, 'start', null, null); $$;

create function public.timer_pause(room_code text)
returns public.rooms
language sql security definer set search_path = ''
as $$ select public.change_timer(room_code, 'pause', null, null); $$;

create function public.timer_reset(room_code text)
returns public.rooms
language sql security definer set search_path = ''
as $$ select public.change_timer(room_code, 'reset', null, null); $$;

create function public.timer_skip(room_code text)
returns public.rooms
language sql security definer set search_path = ''
as $$ select public.change_timer(room_code, 'skip', null, null); $$;

create function public.update_durations(
  room_code text,
  study_minutes integer,
  break_minutes integer
)
returns public.rooms
language sql security definer set search_path = ''
as $$ select public.change_timer(room_code, 'durations', study_minutes, break_minutes); $$;

create function public.get_server_time()
returns timestamptz
language sql security definer set search_path = ''
as $$ select now(); $$;

revoke execute on function public.change_timer(text, text, integer, integer)
  from public, anon, authenticated;

revoke execute on function public.create_room(), public.timer_start(text),
  public.timer_pause(text), public.timer_reset(text), public.timer_skip(text),
  public.update_durations(text, integer, integer), public.get_server_time()
  from public, anon, authenticated;

grant execute on function public.create_room(), public.timer_start(text),
  public.timer_pause(text), public.timer_reset(text), public.timer_skip(text),
  public.update_durations(text, integer, integer), public.get_server_time()
  to authenticated;

alter publication supabase_realtime add table public.rooms;

commit;