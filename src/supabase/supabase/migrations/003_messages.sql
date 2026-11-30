begin;

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  display_name text not null,
  body text not null check (
    char_length(body) between 1 and 500 and body ~ '[^[:space:]]'
  ),
  created_at timestamptz not null default now()
);

create index messages_room_created_idx
  on public.messages (room_id, created_at);

-- Copy the sender's name from their membership row at the time of sending.
create function public.set_message_sender()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  select member.display_name into new.display_name
  from public.room_members as member
  where member.room_id = new.room_id
    and member.user_id = new.user_id;

  if not found then
    raise exception 'Join the room before sending messages';
  end if;

  return new;
end;
$$;

revoke execute on function public.set_message_sender() from public, anon, authenticated;

create trigger messages_set_sender
before insert on public.messages
for each row execute function public.set_message_sender();

alter table public.messages enable row level security;

revoke all on public.messages from public, anon, authenticated;
grant select on public.messages to authenticated;
grant insert (room_id, body) on public.messages to authenticated;

create policy messages_read on public.messages
  for select to authenticated
  using (public.is_room_member(room_id));

create policy messages_insert on public.messages
  for insert to authenticated
  with check (user_id = auth.uid() and public.is_room_member(room_id));

alter publication supabase_realtime add table public.messages;

commit;