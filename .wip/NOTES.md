# clips NOTES (resumed 12-25)
Prior run (clips/e, patched=#219+#221 baseline, src36 30s window all-TRACK 5 scenes): wall 53.98 cpu 109.2
Rerun uncontended: prof.py wt-clips src36 90 990 patched: wall 31.76 cpu 93.94 (pipe.write 10.2, detect_scenes 5.1, grab 4.3, faces 3.4, static plan 2.9, read 2.0, strategy 1.4)
decode: 2.605 wall 5.962 user 0.318 sys
decode+crop+scale: 3.560 wall 6.953 user 0.242 sys
PROTOTYPE fast.py (one ffmpeg decode to 640px spool, all decisions from it, no encode): same window: wall 4.37 cpu 8.77 (decode 3.07, scenes .38, faces+framing .90) vs 31.76/93.94 => 7.3x wall, 10.7x cpu; cmp.py o_pat/f.json f_fast.json
+unsharp+eq: 11.123 wall 20.946 user 0.408 sys
/home/user/hunt/clips/cuts.py:4: DeprecationWarning: get_frames() is deprecated, use the `frame_num` property instead.
  ref=[s.get_frames() for s,_ in detect(src,ContentDetector())]
/home/user/hunt/clips/cuts.py:20: DeprecationWarning: get_frames() is deprecated, use the `frame_num` property instead.
  cuts+=[c.get_frames() for c in d.process_frame(FrameTimecode(i,30.0),f)]; sc.append(d._frame_score or 0)
ref 9 mine 9 True
/home/user/hunt/clips/cuts.py:20: DeprecationWarning: get_frames() is deprecated, use the `frame_num` property instead.
  cuts+=[c.get_frames() for c in d.process_frame(FrameTimecode(i,30.0),f)]; sc.append(d._frame_score or 0)
area640->274 cuts 8 missed [1133] extra [] score ratio 0.943
/home/user/hunt/clips/cuts.py:20: DeprecationWarning: get_frames() is deprecated, use the `frame_num` property instead.
  cuts+=[c.get_frames() for c in d.process_frame(FrameTimecode(i,30.0),f)]; sc.append(d._frame_score or 0)
neighbor274 cuts 10 missed [] extra [316] score ratio 0.996
/home/user/hunt/clips/cuts.py:20: DeprecationWarning: get_frames() is deprecated, use the `frame_num` property instead.
  cuts+=[c.get_frames() for c in d.process_frame(FrameTimecode(i,30.0),f)]; sc.append(d._frame_score or 0)
fast_bilinear274 cuts 10 missed [] extra [316] score ratio 0.964
/home/user/hunt/clips/cuts.py:20: DeprecationWarning: get_frames() is deprecated, use the `frame_num` property instead.
  cuts+=[c.get_frames() for c in d.process_frame(FrameTimecode(i,30.0),f)]; sc.append(d._frame_score or 0)
neighbor640->274 cuts 8 missed [1133] extra [] score ratio 0.973
base scores at cuts [56.7, 45.1, 52.0, 27.1, 54.2, 32.1, 55.4, 55.2, 107.2]
