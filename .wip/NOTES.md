# NOTES export
- port 3151 = baseline wt-export (runsvc.sh, start.sh). 24 s clip, 720 frames, bench-export.mjs, word captions
- base fill 24s: 35.7 s wall, 69.4 cpu-s (~50 ms/frame wall)
- base fit 24s: 53.5 s wall, 83.4 cpu-s
- prototype: wt-export/render-service/src/fast-export.ts (ffmpeg footage + Chrome draws only distinct caption pictures), run with fast.sh body out [pages]
