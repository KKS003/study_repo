begin;

create table public.room_members (
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  display_name text not null check (char_length(trim(display_name)) between 1 and 50),
  topic text not null default '' check (char_length(topic) <= 160),
  updated_at timestamptz not null default now(),
  primary key (room_id, user_id)
);

-- Run the membership lookup as the function owner to avoid recursive RLS.
create function public.is_room_member(target_room uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.room_members
    where room_id = target_room
      and user_id = auth.uid()
  );
$$;

revoke execute on function public.is_room_member(uuid) from public, anon, authenticated;
grant execute on function public.is_room_member(uuid) to authenticated;

create function public.touch_room_member()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke execute on function public.touch_room_member() from public, anon, authenticated;

create trigger room_members_touch
before insert or update on public.room_members
for each row execute function public.touch_room_member();

alter table public.room_members enable row level security;

revoke all on public.room_members from public, anon, authenticated;
grant select, delete on public.room_members to authenticated;
grant insert (room_id, user_id, display_name, topic)
  on public.room_members to authenticated;
grant update (room_id, user_id, display_name, topic)
  on public.room_members to authenticated;

-- PostgreSQL also checks SELECT visibility on the candidate row during an upsert.
create policy members_read on public.room_members
  for select to authenticated
  using (user_id = auth.uid() or public.is_room_member(room_id));

create policy members_insert on public.room_members
  for insert to authenticated
  with check (user_id = auth.uid());

create policy members_update on public.room_members
  for update to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

create policy members_delete on public.room_members
  for delete to authenticated
  using (user_id = auth.uid());

create policy study_presence_read on realtime.messages
  for select to authenticated
  using (
    extension = 'presence'
    and public.is_room_member(
      substring(realtime.topic() from
        '^study-presence:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
      )::uuid
    )
  );

create policy study_presence_write on realtime.messages
  for insert to authenticated
  with check (
    extension = 'presence'
    and public.is_room_member(
      substring(realtime.topic() from
        '^study-presence:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
      )::uuid
    )
  );

alter publication supabase_realtime add table public.room_members;

commit;