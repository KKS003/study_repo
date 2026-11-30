import '@fontsource-variable/inter';
import '@fontsource-variable/fraunces';
import '@fontsource-variable/jetbrains-mono';
import './style.css';
import './members.css';
import './chat.css';
import { db, fetchRoom, signIn, syncClock, unwrap } from './supabase.js';
import { mountTimer } from './timer.js';
import { joinMembers, mountMembers } from './members.js';
import { mountChat } from './chat.js';

const $ = (selector) => document.querySelector(selector);
const home = $('#home');
const roomScreen = $('#room');
const nameScreen = $('#name-screen');
const nameInput = $('#display-name');
const create = $('#create');
const copy = $('#copy-invite');
const copyStatus = $('#copy-status');
const loading = $('#loading');
const retry = $('#retry');
const banner = $('#connection-banner');
const nameKey = 'study-room.display-name';

let currentRoute;
let serverNow;
let userId;
let displayName;
let leaveMembers;
let membersCleanup = Promise.resolve();
let loadingSession = false;
let roomLive = null;
let hadLiveRoom = false;
let copyTimeout;

const themePicker = $('#theme');
const root = document.documentElement;

themePicker.value = root.dataset.theme;
root.style.removeProperty('background-color');
root.style.removeProperty('color');
root.style.removeProperty('color-scheme');

themePicker.addEventListener('change', () => {
  root.dataset.theme = themePicker.value;
  const background = getComputedStyle(root).getPropertyValue('--background').trim();
  $('meta[name="theme-color"]').content = background;

  try {
    localStorage.setItem('study-room.theme', themePicker.value);
  } catch {}
});

function report(message = '') {
  const notice = $('#notice');
  notice.textContent = message;
  notice.hidden = !message;
}

function updateConnection() {
  let message = '';

  if (!navigator.onLine) {
    message = 'Connection lost. Reconnecting when you’re back online.';
  } else if (roomLive === false) {
    message = hadLiveRoom
      ? 'Live connection lost. Reconnecting…'
      : 'Connecting to live room updates…';
  }

  banner.textContent = message;
  banner.hidden = !message;
}

function resetCopy() {
  clearTimeout(copyTimeout);
  copy.textContent = 'Copy invite link';
  copyStatus.textContent = '';
}

async function route() {
  currentRoute?.abort();

  if (leaveMembers) {
    membersCleanup = leaveMembers();
    leaveMembers = undefined;
  }

  currentRoute = new AbortController();
  const { signal } = currentRoute;
  const code = location.hash.slice(1).trim().toUpperCase();

  home.hidden = roomScreen.hidden = nameScreen.hidden = true;
  document.title = 'Study Room';
  roomLive = null;
  hadLiveRoom = false;
  resetCopy();
  updateConnection();
  report();

  if (!displayName) {
    nameScreen.hidden = false;
    nameInput.focus();
    return;
  }

  if (!code) {
    home.hidden = false;
    return;
  }

  try {
    report('Opening room…');
    const room = /^[A-Z0-9]{6}$/.test(code) ? await fetchRoom(code) : null;

    if (signal.aborted) return;
    if (!room) throw new Error('Room code does not exist.');

    await joinMembers(room.id, userId, displayName);
    await membersCleanup;
    if (signal.aborted) return;

    if (location.hash !== `#${code}`) history.replaceState(null, '', `#${code}`);

    $('#room-code').textContent = code;
    roomScreen.hidden = false;
    report();

    mountTimer(room, serverNow, signal, report, (connected) => {
      if (signal.aborted) return;
      roomLive = connected;
      if (connected) hadLiveRoom = true;
      updateConnection();
    });

    leaveMembers = mountMembers(room.id, userId, signal, report);
    mountChat(room.id, userId, serverNow, signal);
  } catch (error) {
    if (signal.aborted) return;
    currentRoute.abort();
    document.title = 'Study Room';
    roomLive = null;
    roomScreen.hidden = true;
    home.hidden = false;
    updateConnection();
    report(error.message);
  }
}

$('#name-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const name = nameInput.value.trim();

  if (!name) {
    nameInput.setCustomValidity('Enter a display name.');
    nameInput.reportValidity();
    return;
  }

  try {
    localStorage.setItem(nameKey, name);
    displayName = name;
    void route();
  } catch {
    report('Could not save your display name in this browser.');
  }
});

nameInput.addEventListener('input', () => nameInput.setCustomValidity(''));

$('#join-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const hash = `#${$('#join-code').value.trim().toUpperCase()}`;

  if (location.hash === hash) void route();
  else location.hash = hash;
});

create.addEventListener('click', async () => {
  const { signal } = currentRoute;
  create.disabled = true;
  report();

  try {
    const room = unwrap(await db.rpc('create_room'));
    if (!signal.aborted) location.hash = room.code;
  } catch (error) {
    if (!signal.aborted) report(error.message);
  } finally {
    create.disabled = false;
  }
});

copy.addEventListener('click', async () => {
  const { signal } = currentRoute;

  try {
    await navigator.clipboard.writeText(location.href);
    if (signal.aborted) return;

    clearTimeout(copyTimeout);
    copy.textContent = 'Copied';
    copyStatus.textContent = 'Invite link copied.';
    copyTimeout = setTimeout(resetCopy, 1800);
  } catch {
    if (!signal.aborted) report('Copy the invite link from your address bar.');
  }
});

async function init() {
  if (loadingSession) return;

  loadingSession = true;
  loading.hidden = false;
  retry.hidden = true;
  report();
  updateConnection();

  try {
    if (!db) throw new Error('Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in .env.');

    await signIn();

    const { session } = unwrap(await db.auth.getSession());
    if (!session) throw new Error('Could not start an anonymous session.');

    const clock = await syncClock();
    displayName = localStorage.getItem(nameKey)?.trim().slice(0, 50) ?? '';
    userId = session.user.id;
    serverNow = clock;

    loading.hidden = true;
    window.addEventListener('hashchange', route);
    await route();
  } catch (error) {
    report(error.message);
    retry.hidden = false;
  } finally {
    loading.hidden = true;
    loadingSession = false;
  }
}

retry.addEventListener('click', init);
window.addEventListener('offline', updateConnection);
window.addEventListener('online', () => {
  updateConnection();
  if (!serverNow) void init();
  else if (roomScreen.hidden && displayName && location.hash.length > 1) void route();
});

void init();