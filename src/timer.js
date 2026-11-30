import { db, fetchRoom, unwrap } from './supabase.js';
import { mountSound } from './sound.js';

const phaseLabel = document.querySelector('#phase');
const countdown = document.querySelector('#countdown');
const statusLabel = document.querySelector('#timer-status');
const durations = document.querySelector('#durations');
const buttons = [...document.querySelectorAll('[data-action]')];
const start = document.querySelector('[data-action="start"]');

function show(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function runKey(room) {
  if (room.status !== 'running') return null;
  return `${room.phase}:${Date.parse(room.phase_started_at)}`;
}

export function mountTimer(initial, serverNow, signal, report, setConnected) {
  const alerts = mountSound(signal);
  let room = initial;
  let revision = 0;
  let subscription = 0;
  let pending = false;
  let live = false;
  let liveRun = runKey(initial);
  let observedRun;
  let endedRun;

  function render() {
    const study = room.phase === 'study';
    const phase = study ? 'Study' : 'Break';
    const duration = 60 * (study ? room.study_minutes : room.break_minutes);
    const running = room.status === 'running';
    const paused = room.status === 'paused';
    const remaining = running
      ? Math.max(0, Math.min(duration, Math.ceil(
          (Date.parse(room.phase_started_at) + duration * 1000 - serverNow()) / 1000,
        )))
      : room.paused_remaining_seconds ?? duration;
    const finished = running && remaining === 0;
    const key = runKey(room);

    if (running && remaining > 0) observedRun = key;

    if (finished && observedRun === key && endedRun !== key) {
      endedRun = key;
      alerts.play('end', phase);
    }

    const time = [Math.floor(remaining / 60), remaining % 60]
      .map((part) => String(part).padStart(2, '0'))
      .join(':');

    show(phaseLabel, phase);
    show(countdown, time);
    show(statusLabel, finished
      ? `${phase} complete. Start the ${study ? 'break' : 'study phase'} when ready.`
      : { idle: 'Ready to start', running: 'In progress', paused: 'Paused' }[room.status]);
    show(start, finished ? 'Start next phase' : paused ? 'Resume' : 'Start');

    const title = `${time} · ${phase}`;
    if (document.title !== title) document.title = title;

    for (const button of buttons) {
      const action = button.dataset.action;
      button.disabled = pending
        || (action === 'start' && running && !finished)
        || (action === 'pause' && (!running || finished));
    }

    for (const field of durations.elements) field.disabled = pending;
  }

  function apply(next) {
    if (next.study_minutes !== room.study_minutes || next.break_minutes !== room.break_minutes) {
      durations.elements.study.value = next.study_minutes;
      durations.elements.rest.value = next.break_minutes;
    }

    room = next;
    render();
  }

  async function refresh(primeSubscription) {
    const request = ++revision;

    try {
      const next = await fetchRoom(initial.code);
      if (signal.aborted) return;

      if (request === revision) {
        if (next) apply(next);
        else report('Room code does not exist.');
      }

      if (next && primeSubscription === subscription && navigator.onLine) {
        liveRun = runKey(room);
        live = true;
        setConnected(true);
      }
    } catch (error) {
      if (!signal.aborted && request === revision) report(error.message);
    }
  }

  async function mutate(rpc, values = {}) {
    if (pending) return;

    pending = true;
    const request = revision;
    report('');
    render();

    try {
      const next = unwrap(await db.rpc(rpc, { room_code: initial.code, ...values }));
      if (signal.aborted) return;
      if (request === revision) apply(next);
      void refresh();
    } catch (error) {
      if (!signal.aborted) report(error.message);
    } finally {
      pending = false;
      if (!signal.aborted) render();
    }
  }

  for (const button of buttons) {
    button.addEventListener('click', () => mutate(`timer_${button.dataset.action}`), { signal });
  }

  durations.addEventListener('submit', (event) => {
    event.preventDefault();
    void mutate('update_durations', {
      study_minutes: durations.elements.study.valueAsNumber,
      break_minutes: durations.elements.rest.valueAsNumber,
    });
  }, { signal });

  durations.elements.study.value = initial.study_minutes;
  durations.elements.rest.value = initial.break_minutes;

  setConnected(false);

  let subscribed = false;

  const channel = db.channel(`timer:${initial.id}:${crypto.randomUUID()}`)
    .on('postgres_changes', {
      event: 'UPDATE',
      schema: 'public',
      table: 'rooms',
      filter: `id=eq.${initial.id}`,
    }, ({ new: next }) => {
      if (signal.aborted) return;

      const key = runKey(next);

      // Start alerts only come from live changes. RPC responses and snapshots are silent.
      if (live && navigator.onLine && key && key !== liveRun) {
        alerts.play('start', next.phase === 'study' ? 'Study' : 'Break');
      }

      liveRun = key;
      revision++;
      apply(next);
    })
    .subscribe((status) => {
      if (signal.aborted) return;

      subscribed = status === 'SUBSCRIBED';
      live = false;
      const generation = ++subscription;
      setConnected(false);
      if (subscribed) void refresh(generation);
    });

  function refreshOnReturn() {
    render();
    if (!navigator.onLine) return;
    void refresh(subscribed && !live ? subscription : undefined);
  }

  window.addEventListener('focus', refreshOnReturn, { signal });
  window.addEventListener('online', refreshOnReturn, { signal });
  window.addEventListener('offline', () => {
    live = false;
    subscription++;
    setConnected(false);
  }, { signal });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshOnReturn();
  }, { signal });

  const interval = setInterval(render, 150);
  signal.addEventListener('abort', () => {
    clearInterval(interval);
    void db.removeChannel(channel);
  }, { once: true });

  render();
}