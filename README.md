# 🥊 PUNCH IT!

A webcam fitness game: upload a photo of anything you want to punch, then follow
the cues ("RIGHT KICK!") and actually punch/kick the air. The camera tracks your
body with MediaPipe pose detection and the boss takes damage when you land the
right move in time.

## Run it

Camera access needs a local server (not `file://`):

```sh
cd punch-it
python3 -m http.server 8000
```

Then open <http://localhost:8000> in Chrome/Edge/Safari and allow camera access.

## How to play

1. Upload a photo — it becomes the boss.
2. Pick a level (only Level 1 is unlocked at first; win to unlock the next).
3. You get a **10-second countdown** to step back and get your whole body in
   frame (the status line confirms when you're fully tracked). Hit **"I'm ready"**
   to start early.
4. The boss flies across the hill like a bird. A cue tells you the strike
   ("RIGHT KICK!") — land it **before the boss flies off the screen**. Combos
   deal bonus damage; higher levels send it across faster.
5. Knock the boss's HP to zero before the round timer ends.

## Controls / fallback

No camera? Keyboard works: `A` / `S` = left/right punch, `Z` / `X` = left/right kick.

## Tuning detection

Open **🎯 Practice & calibrate** from the menu. It shows your skeleton plus a
live "speed" and "reach/height" bar for each of the four strikes, with a yellow
line marking the threshold each must cross. Throw real punches/kicks and watch
which bars do (or don't) reach the line, then drag the **sensitivity slider**
until all four register cleanly. The setting is saved and used in real fights.

How detection works now (in `app.js`):

- Each limb runs a small state machine: it must be in a "ready" pose, cross both
  a **speed** and a **position** threshold to fire one strike, then return to
  ready before it can fire again — so one motion = one hit.
- Punch = wrist moving fast + arm extended + hand up in the strike zone (not
  hanging at your side). Kick = ankle moving fast + foot raised toward hip height.
- Landmarks are lightly smoothed to reduce jitter.

If the slider isn't enough, the raw thresholds live in the `BASE` object near the
top of `app.js`.

Progress, your photo, and your sensitivity setting are saved in `localStorage`.
