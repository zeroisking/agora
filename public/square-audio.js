/*
 * Square sonification: each fresh receipt becomes one soft pentatonic blip,
 * pitched by a stable hash of its action — the machine society gets an
 * audible heartbeat without any audio assets. Off by default; the
 * AudioContext is only created/resumed from a user gesture. Pure helpers
 * (noteFor) are Node-testable; the engine touches window only when enabled.
 */

const PENTATONIC = [220, 261.63, 293.66, 329.63, 392, 440, 523.25, 587.33];

export function noteFor(action) {
  const s = String(action ?? '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return PENTATONIC[h % PENTATONIC.length];
}

export function createSquareAudio() {
  let ctx = null;
  let master = null;
  return {
    get running() {
      return !!ctx && ctx.state === 'running';
    },
    async enable() {
      if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return false;
        ctx = new AC();
        master = ctx.createGain();
        master.gain.value = 0.12;
        master.connect(ctx.destination);
      }
      if (ctx.state === 'suspended') await ctx.resume();
      return ctx.state === 'running';
    },
    disable() {
      if (ctx && ctx.state === 'running') ctx.suspend();
    },
    close() {
      if (ctx) {
        ctx.close().catch(() => {});
        ctx = null;
        master = null;
      }
    },
    blip(action) {
      if (!ctx || ctx.state !== 'running') return false;
      const t0 = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = noteFor(action);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(1, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.22);
      osc.connect(gain);
      gain.connect(master);
      osc.start(t0);
      osc.stop(t0 + 0.24);
      // Observability hook: lets QA (and a future visual equalizer) see blips.
      window.dispatchEvent(new CustomEvent('agora-blip', { detail: { action: String(action ?? ''), freq: osc.frequency.value } }));
      return true;
    },
  };
}
