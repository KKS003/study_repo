begin;

create extension if not exists pg_cron;

-- Change this interval to update the database policy, cleanup job, and chat note.
create function public.get_message_retention_seconds()
returns integer
language sql
stable
set search_path = ''
as $$
  select extract(epoch from interval '60 minutes')::integer;
$$;

revoke execute on function public.get_message_retention_seconds()
  from public, anon, authenticated;

grant execute on function public.get_message_retention_seconds()
  to authenticated;

-- Keep expired rows out of API reads while they await physical deletion.
alter policy messages_read on public.messages
  using (
    public.is_room_member(room_id)
    and created_at > now() - make_interval(secs => public.get_message_retention_seconds())
  );

create index messages_created_at_idx on public.messages (created_at);

-- Store activity separately so a chat message does not broadcast a timer update.
create schema study_private;
revoke all on schema study_private from public, anon, authenticated;

create table study_private.room_activity (
  room_id uuid primary key references public.rooms(id) on delete cascade,
  last_activity_at timestamptz not null
);

alter table study_private.room_activity enable row level security;
revoke all on study_private.room_activity from public, anon, authenticated;

create policy room_activity_browser_deny
  on study_private.room_activity
  as restrictive
  for all to anon, authenticated
  using (false)
  with check (false);

insert into study_private.room_activity (room_id, last_activity_at)
select
  room.id,
  greatest(
    room.created_at,
    room.phase_started_at,
    (
      select max(member.updated_at)
      from public.room_members as member
      where member.room_id = room.id
    ),
    (
      select max(message.created_at)
      from public.messages as message
      where message.room_id = room.id
    )
  )
from public.rooms as room;

create function study_private.record_room_activity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_room uuid;
begin
  if tg_table_name = 'rooms' then
    target_room := new.id;
  else
    target_room := new.room_id;
  end if;

  insert into study_private.room_activity as activity (room_id, last_activity_at)
  values (target_room, now())
  on conflict (room_id) do update
    set last_activity_at = greatest(activity.last_activity_at, excluded.last_activity_at);

  return new;
end;
$$;

revoke execute on function study_private.record_room_activity()
  from public, anon, authenticated;

create trigger rooms_record_activity
after insert or update on public.rooms
for each row execute function study_private.record_room_activity();

create trigger members_record_activity
after insert or update on public.room_members
for each row execute function study_private.record_room_activity();

create trigger messages_record_activity
after insert on public.messages
for each row execute function study_private.record_room_activity();

select cron.schedule(
  'study-room-expire-messages',
  '*/5 * * * *',
  $job$
    delete from public.messages
    where created_at <= now()
      - make_interval(secs => public.get_message_retention_seconds());
  $job$
);

select cron.schedule(
  'study-room-clean-rooms',
  '15 * * * *',
  $job$
    delete from public.rooms as room
    using study_private.room_activity as activity
    where activity.room_id = room.id
      and (
        activity.last_activity_at <= now() - interval '7 days'
        or (
          activity.last_activity_at <= now() - interval '1 hour'
          and not exists (
            select 1 from public.room_members as member where member.room_id = room.id
          )
          and not exists (
            select 1 from public.messages as message where message.room_id = room.id
          )
        )
      );
  $job$
);

commit;