// Match alerts: a bubble "pop" when a round ends and a bell "ding" when a map ends.
// Sounds are synthesized with the Web Audio API (no audio files). Off by default; the
// choice is remembered. Browsers only allow audio after a click, so the toggle is the unlock.
(function () {
  var KEY = "sound";
  var on = false;
  try { on = localStorage.getItem(KEY) === "1"; } catch (e) { /* storage may be blocked */ }
  var ctx = null, master = null;

  // Schedules one sound on any audio context (live, or offline for rendering previews).
  function voice(c, out, kind, t) {
    var o, g;
    if (kind === "pop") {
      // Bubble: a very short upward chirp with a fast decay.
      o = c.createOscillator(); g = c.createGain();
      o.type = "sine";
      o.frequency.setValueAtTime(380, t);
      o.frequency.exponentialRampToValueAtTime(1250, t + 0.07);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.9, t + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.13);
      o.connect(g); g.connect(out);
      o.start(t); o.stop(t + 0.16);
      return;
    }
    // Bell: a bright strike (G5) with inharmonic overtones that die away faster than the base.
    [[1, 0.55, 1.7], [2.76, 0.28, 1.1], [5.4, 0.14, 0.7], [8.93, 0.07, 0.4]].forEach(function (p) {
      o = c.createOscillator(); g = c.createGain();
      o.type = "sine";
      o.frequency.value = 784 * p[0];
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(p[1], t + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, t + p[2]);
      o.connect(g); g.connect(out);
      o.start(t); o.stop(t + p[2] + 0.05);
    });
  }

  function ensure() {
    if (!ctx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = 0.35;
      master.connect(ctx.destination);
    }
    if (ctx.state === "suspended") ctx.resume();
    return true;
  }

  function play(kind, delay) {
    if (!on || !ensure()) return;
    voice(ctx, master, kind, ctx.currentTime + (delay || 0));
  }

  function label(btn) {
    btn.textContent = on ? "🔔 Sound on" : "🔕 Sound off";
    btn.setAttribute("aria-pressed", String(on));
    btn.title = on ? "Round pop and map bell are on. Click to mute." : "Play a pop when a round ends and a bell when a map ends.";
  }

  window.SOUND = {
    voice: voice,
    pop: function () { play("pop"); },
    bell: function () { play("bell"); },
    isOn: function () { return on; },
  };

  document.addEventListener("DOMContentLoaded", function () {
    var buttons = document.querySelectorAll("[data-sound-toggle]");
    buttons.forEach(function (btn) {
      label(btn);
      btn.addEventListener("click", function () {
        on = !on;
        try { localStorage.setItem(KEY, on ? "1" : "0"); } catch (e) { /* ignore */ }
        buttons.forEach(label);
        if (on) { play("pop"); play("bell", 0.45); } // short preview of both sounds
      });
    });
  });
  // A page reload with sound already on starts with a suspended context; the first click unlocks it.
  document.addEventListener("pointerdown", function () { if (on) ensure(); }, { once: true });
})();
