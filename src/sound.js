const toggle = document.querySelector('#sound-enabled');
const volume = document.querySelector('#sound-volume');
const hint = document.querySelector('#sound-hint');
const enabledKey = 'study-room.sound-enabled';
const volumeKey = 'study-room.sound-volume';
const AudioEngine = window.AudioContext ?? window.webkitAudioContext;

let audio;

function readSetting(key, fallback) {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function saveSetting(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

function playTone(frequency, destination, start, length, peak) {
  const tone = audio.createOscillator();
  const envelope = audio.createGain();

  tone.type = 'sine';
  tone.frequency.setValueAtTime(frequency, start);
  envelope.gain.setValueAtTime(0.0001, start);
  envelope.gain.exponentialRampToValueAtTime(peak, start + 0.025);
  envelope.gain.exponentialRampToValueAtTime(0.0001, start + length);
  tone.connect(envelope).connect(destination);
  tone.start(start);
  tone.stop(start + length);
  return { tone, envelope };
}

export function mountSound(signal) {
  toggle.checked = readSetting(enabledKey, 'true') === 'true';

  const savedVolume = Number(readSetting(volumeKey, '65'));
  volume.value = Number.isFinite(savedVolume)
    ? Math.max(0, Math.min(100, savedVolume))
    : 65;

  let requestingAudio = false;
  let requestedNotifications = false;

  function updateHint() {
    hint.hidden = !AudioEngine || !toggle.checked || audio?.state === 'running';
  }

  async function unlockAudio() {
    if (signal.aborted || !AudioEngine || !toggle.checked || requestingAudio) return;

    if (audio?.state === 'running') {
      updateHint();
      return;
    }

    requestingAudio = true;

    try {
      audio ??= new AudioEngine();
      await audio.resume();
    } catch {
      // Leave the hint visible so another interaction can retry.
    } finally {
      requestingAudio = false;
      if (!signal.aborted) updateHint();
    }
  }

  function onInteraction() {
    void unlockAudio();

    if (!requestedNotifications && 'Notification' in window
      && Notification.permission === 'default') {
      requestedNotifications = true;
      void Notification.requestPermission().catch(() => {});
    }
  }

  document.addEventListener('pointerup', onInteraction, { signal });
  document.addEventListener('keydown', onInteraction, { signal });

  toggle.addEventListener('change', () => {
    saveSetting(enabledKey, String(toggle.checked));
    updateHint();
    if (toggle.checked) void unlockAudio();
  }, { signal });

  volume.addEventListener('input', () => {
    saveSetting(volumeKey, volume.value);
  }, { signal });

  document.addEventListener('visibilitychange', updateHint, { signal });
  updateHint();

  return {
    play(event, phase) {
      if (signal.aborted) return;

      if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
        const title = event === 'start' ? `${phase} timer running` : `${phase} phase complete`;
        try {
          new Notification(title);
        } catch {
          // The room still shows the timer state if desktop notifications are unavailable.
        }
      }

      if (!toggle.checked || audio?.state !== 'running' || volume.valueAsNumber === 0) {
        updateHint();
        return;
      }

      const output = audio.createGain();
      output.gain.value = volume.valueAsNumber / 100;
      output.connect(audio.destination);
      const start = audio.currentTime + 0.02;

      const notes = event === 'start'
        ? [[520, 0, 0.10, 0.16], [780, 0.09, 0.15, 0.17]]
        : [[660, 0, 0.40, 0.20], [440, 0.26, 0.66, 0.19]];

      const voices = notes.map(([frequency, offset, length, peak]) =>
        playTone(frequency, output, start + offset, length, peak));

      voices.at(-1).tone.onended = () => {
        for (const { tone, envelope } of voices) {
          tone.disconnect();
          envelope.disconnect();
        }
        output.disconnect();
      };
    },
  };
}