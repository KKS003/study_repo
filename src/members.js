import { db, unwrap } from './supabase.js';

const list = document.querySelector('#member-list');
const topicForm = document.querySelector('#topic-form');
const topicInput = document.querySelector('#topic');
const topicStatus = document.querySelector('#topic-status');

export async function joinMembers(roomId, userId, displayName) {
  unwrap(await db.from('room_members').upsert(
    { room_id: roomId, user_id: userId, display_name: displayName },
    { onConflict: 'room_id,user_id', defaultToNull: false },
  ));
}

export function mountMembers(roomId, userId, signal, report) {
  let members = [];
  let online = {};
  let requestVersion = 0;
  let savedTopic = '';
  let draft = null;
  let debounce;
  let writing = false;

  list.replaceChildren();
  topicInput.value = '';
  topicInput.disabled = true;
  topicStatus.textContent = '';

  function render() {
    list.replaceChildren(...members.map((member) => {
      const row = document.createElement('li');
      const dot = document.createElement('span');
      const name = document.createElement('strong');
      const isOnline = Boolean(online[member.user_id]?.length);

      row.classList.toggle('offline', !isOnline);
      dot.className = 'presence-dot';
      dot.setAttribute('role', 'img');
      dot.setAttribute('aria-label', isOnline ? 'Online' : 'Offline');
      dot.title = isOnline ? 'Online' : 'Offline';

      name.textContent = member.display_name + (member.user_id === userId ? ' (you)' : '');
      row.append(dot, name);

      if (member.topic) {
        const topic = document.createElement('p');
        topic.className = 'member-topic';
        topic.textContent = member.topic;
        row.append(topic);
      }

      return row;
    }));
  }

  async function refresh() {
    const version = ++requestVersion;

    try {
      const rows = unwrap(await db.from('room_members')
        .select('user_id,display_name,topic')
        .eq('room_id', roomId)
        .order('display_name'));

      if (signal.aborted || version !== requestVersion) return;

      members = rows;
      savedTopic = rows.find((member) => member.user_id === userId)?.topic ?? '';
      if (draft === null) topicInput.value = savedTopic;
      topicInput.disabled = false;
      render();
    } catch (error) {
      if (!signal.aborted) report(`Could not load members. ${error.message}`);
    }
  }

  async function saveTopic() {
    clearTimeout(debounce);
    if (writing || draft === null) return;

    const value = draft;

    if (value === savedTopic) {
      draft = null;
      if (!signal.aborted) topicInput.value = value;
      return;
    }

    writing = true;
    if (!signal.aborted) topicStatus.textContent = 'Saving…';

    try {
      unwrap(await db.from('room_members').update({ topic: value })
        .eq('room_id', roomId)
        .eq('user_id', userId)
        .select('topic')
        .single());

      savedTopic = value;

      if (draft === value) {
        draft = null;
        if (!signal.aborted) {
          topicInput.value = value;
          topicStatus.textContent = 'Saved';
        }
      }

      if (!signal.aborted) void refresh();
    } catch (error) {
      if (!signal.aborted) topicStatus.textContent = `Could not save topic. ${error.message}`;
    } finally {
      writing = false;
      if (draft !== null && draft !== value) void saveTopic();
    }
  }

  topicInput.addEventListener('input', () => {
    draft = topicInput.value.trim();
    topicStatus.textContent = '';
    clearTimeout(debounce);
    debounce = setTimeout(saveTopic, 400);
  }, { signal });

  topicInput.addEventListener('blur', saveTopic, { signal });

  topicForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void saveTopic();
  }, { signal });

  const memberFilter = {
    schema: 'public',
    table: 'room_members',
    filter: `room_id=eq.${roomId}`,
  };

  function onMemberChange() {
    if (!signal.aborted) void refresh();
  }

  const changes = db.channel(`study-members:${roomId}:${crypto.randomUUID()}`)
    .on('postgres_changes', { ...memberFilter, event: 'INSERT' }, onMemberChange)
    .on('postgres_changes', { ...memberFilter, event: 'UPDATE' }, onMemberChange)
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') onMemberChange();
    });

  const presence = db.channel(`study-presence:${roomId}`, {
    config: { private: true, presence: { key: userId } },
  });

  presence.on('presence', { event: 'sync' }, () => {
    if (signal.aborted) return;
    online = presence.presenceState();
    render();
  }).subscribe(async (status) => {
    if (signal.aborted) return;

    if (status === 'SUBSCRIBED') {
      try {
        const result = await presence.track({ online: true });
        if (result !== 'ok' && !signal.aborted) report('Could not publish online status.');
      } catch (error) {
        if (!signal.aborted) report(`Could not publish online status. ${error.message}`);
      }
    }

    if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
      online = {};
      render();
    }
  });

  window.addEventListener('focus', refresh, { signal });
  window.addEventListener('online', refresh, { signal });
  signal.addEventListener('abort', () => void saveTopic(), { once: true });
  void refresh();

  return () => Promise.allSettled([
    db.removeChannel(changes),
    db.removeChannel(presence),
  ]);
}