import { db, unwrap } from './supabase.js';

const scrollBox = document.querySelector('#chat-scroll');
const list = document.querySelector('#message-list');
const form = document.querySelector('#chat-form');
const input = document.querySelector('#message-body');
const send = form.querySelector('button');
const status = document.querySelector('#chat-status');
const retentionNote = document.querySelector('#retention-note');
const messageFields = 'id,user_id,display_name,body,created_at';

const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
});

function showStatus(message = '') {
  status.textContent = message;
  status.hidden = !message;
}

function formatRetention(seconds) {
  const units = [
    ['day', 86400],
    ['hour', 3600],
    ['minute', 60],
    ['second', 1],
  ];

  for (const [unit, size] of units) {
    if (seconds % size === 0) {
      const amount = seconds / size;
      return `${amount} ${unit}${amount === 1 ? '' : 's'}`;
    }
  }
}

function createMessage(message, userId) {
  const item = document.createElement('li');
  const heading = document.createElement('div');
  const name = document.createElement('strong');
  const time = document.createElement('time');
  const body = document.createElement('p');

  item.className = 'chat-message';
  item.classList.toggle('chat-message-own', message.user_id === userId);
  heading.className = 'chat-message-heading';
  name.textContent = message.display_name;
  time.dateTime = message.created_at;
  time.textContent = timeFormat.format(new Date(message.created_at));
  body.textContent = message.body;

  heading.append(name, time);
  item.append(heading, body);
  return item;
}

export function mountChat(roomId, userId, serverNow, signal) {
  const messages = new Map();
  const nodes = new Map();
  const pendingMessages = new Map();
  let retentionMs;
  let expiryTimeout;
  let historyVersion = 0;
  let sending = false;

  list.replaceChildren();
  input.value = '';
  input.setCustomValidity('');
  send.disabled = true;
  retentionNote.hidden = true;
  showStatus();

  function expiresAt(message) {
    return Date.parse(message.created_at) + retentionMs;
  }

  function render() {
    clearTimeout(expiryTimeout);
    if (signal.aborted || retentionMs === undefined) return;

    const distanceFromBottom = scrollBox.scrollHeight
      - scrollBox.scrollTop
      - scrollBox.clientHeight;
    const followLatest = distanceFromBottom < 24;
    const now = serverNow();
    let nextExpiry = Infinity;

    for (const [id, message] of messages) {
      const deadline = expiresAt(message);

      if (deadline <= now) {
        nodes.get(id)?.remove();
        nodes.delete(id);
        messages.delete(id);
      } else {
        nextExpiry = Math.min(nextExpiry, deadline);
      }
    }

    const ordered = [...messages.values()].sort((first, second) =>
      Date.parse(first.created_at) - Date.parse(second.created_at)
      || first.id.localeCompare(second.id));

    let cursor = list.firstElementChild;

    for (const message of ordered) {
      let node = nodes.get(message.id);
      if (!node) {
        node = createMessage(message, userId);
        nodes.set(message.id, node);
      }

      if (node === cursor) cursor = cursor.nextElementSibling;
      else list.insertBefore(node, cursor);
    }

    if (followLatest) scrollBox.scrollTop = scrollBox.scrollHeight;

    if (Number.isFinite(nextExpiry)) {
      const delay = Math.max(1, Math.min(nextExpiry - serverNow(), 2_147_483_647));
      expiryTimeout = setTimeout(render, delay);
    }
  }

  function mergeMessages(incoming) {
    if (signal.aborted) return;

    if (retentionMs === undefined) {
      for (const message of incoming) pendingMessages.set(message.id, message);
      return;
    }

    const now = serverNow();
    for (const message of incoming) {
      if (expiresAt(message) > now) messages.set(message.id, message);
    }

    render();
  }

  async function loadHistory() {
    const version = ++historyVersion;

    try {
      const seconds = unwrap(await db.rpc('get_message_retention_seconds'));
      if (signal.aborted || version !== historyVersion) return;

      if (!Number.isInteger(seconds) || seconds < 1) {
        throw new Error('Message retention must be a positive number of seconds.');
      }

      retentionMs = seconds * 1000;
      retentionNote.textContent = `Messages disappear after ${formatRetention(seconds)}.`;
      retentionNote.hidden = false;
      send.disabled = sending;

      mergeMessages(pendingMessages.values());
      pendingMessages.clear();

      const rows = unwrap(await db.from('messages')
        .select(messageFields)
        .eq('room_id', roomId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(50));

      if (!signal.aborted && version === historyVersion) mergeMessages(rows);
    } catch (error) {
      if (!signal.aborted && version === historyVersion) {
        showStatus(`Could not load chat. ${error.message}`);
      }
    }
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (sending || retentionMs === undefined) return;

    const draft = input.value;
    const body = draft.trim();

    if (!body) {
      input.setCustomValidity('Enter a message.');
      input.reportValidity();
      return;
    }

    sending = true;
    send.disabled = true;
    showStatus();

    try {
      const saved = unwrap(await db.from('messages')
        .insert({ room_id: roomId, body })
        .select(messageFields)
        .single());

      if (signal.aborted) return;
      if (input.value === draft) input.value = '';
      mergeMessages([saved]);
    } catch (error) {
      if (!signal.aborted) showStatus(`Could not send message. ${error.message}`);
    } finally {
      sending = false;
      if (!signal.aborted) send.disabled = false;
    }
  }, { signal });

  input.addEventListener('input', () => input.setCustomValidity(''), { signal });

  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (!send.disabled) form.requestSubmit();
  }, { signal });

  const channel = db.channel(`study-chat:${roomId}:${crypto.randomUUID()}`)
    .on('postgres_changes', {
      event: 'INSERT',
      schema: 'public',
      table: 'messages',
      filter: `room_id=eq.${roomId}`,
    }, ({ new: message }) => mergeMessages([message]))
    .subscribe((subscriptionStatus) => {
      if (!signal.aborted && subscriptionStatus === 'SUBSCRIBED') {
        // Catch up after a first subscription or a reconnect.
        void loadHistory();
      }
    });

  window.addEventListener('focus', render, { signal });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) render();
  }, { signal });

  signal.addEventListener('abort', () => {
    clearTimeout(expiryTimeout);
    void db.removeChannel(channel);
  }, { once: true });

  void loadHistory();
}