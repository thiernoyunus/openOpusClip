"""Framing-only analysis ("Extend a clip") must decide exactly what a full reframe decides."""
import json
import os
import subprocess
import threading
from unittest.mock import patch

import cv2
import numpy as np
import pytest
from scenedetect import FrameTimecode

import main


def _fake_faces(frame):
    """Two faces whose position depends on the pixels, so a wrong or skipped frame shows up."""
    shift = int(frame[:, :, 0].mean() * 2) % 80
    return [{'box': [40 + shift, 60, 60, 80], 'score': 9000},
            {'box': [400 + shift, 60, 60, 80], 'score': 5000}]


def test_analysis_only_matches_full_reframe_without_making_video(tmp_path):
    source = str(tmp_path / "source.mp4")
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i',
                    'testsrc2=size=640x360:rate=30:duration=3,hue=b=2*sin(3*t)', source], check=True)
    # Window and cuts deliberately off the every-few-frames face-detection grid.
    scenes = [(FrameTimecode(a, 30.0), FrameTimecode(b, 30.0)) for a, b in [(7, 31), (31, 53), (53, 83)]]

    def framing(name, analysis_only):
        out = str(tmp_path / f"{name}.json")
        with patch.object(main, 'detect_scenes', return_value=(scenes, 30.0)), \
                patch.object(main, 'analyze_scenes_strategy', return_value=['TRACK', 'SPLIT', 'GENERAL']), \
                patch.object(main, 'detect_face_candidates', side_effect=_fake_faces):
            main.process_video_to_vertical(
                source, str(tmp_path / f"{name}.mp4"), framing_output_path=out,
                bake_in_frame=7, bake_out_frame=83, analysis_only=analysis_only)
        with open(out) as f:
            return json.load(f)

    full = framing("full", False)
    assert [s['layout'] for s in full['segments']] == ['fill', 'split', 'fit']
    assert full['faceTracks']
    assert framing("light", True) == full
    assert os.path.exists(tmp_path / "full.mp4")
    assert not os.path.exists(tmp_path / "light.mp4")


def _ball_box(frame):
    """Bounding box of the white ball the test clips draw, or None."""
    ys, xs = np.nonzero(frame.min(axis=2) > 150)
    if len(ys) == 0:
        return None
    return [int(xs.min()), int(ys.min()), int(np.ptp(xs)) + 1, int(np.ptp(ys)) + 1]


@pytest.mark.parametrize("size,aspect", [((180, 320), "1:1"), ((180, 390), "9:16"), ((240, 180), "16:9")])
def test_narrow_sources_keep_their_shape_and_follow_the_face(tmp_path, size, aspect):
    """A ball stands in for the face and moves down. It must stay round and in shot."""
    w, h = size
    source = str(tmp_path / "source.mp4")
    encoder = subprocess.Popen(
        ['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-s', f'{w}x{h}',
         '-r', '30', '-i', '-', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', source], stdin=subprocess.PIPE)
    for i in range(90):
        frame = np.full((h, w, 3), 40, np.uint8)
        y = 40 + int((h - 80) * min(i / 60, 1))
        cv2.circle(frame, (w // 2, y), 20, (255, 255, 255), -1)
        encoder.stdin.write(frame.tobytes())
    encoder.stdin.close()
    assert encoder.wait() == 0

    def detect(frame):
        box = _ball_box(frame)
        return [{'box': box, 'score': box[2] * box[3]}] if box else []

    out, framing_path = str(tmp_path / "out.mp4"), str(tmp_path / "framing.json")
    with patch.object(main, 'detect_face_candidates', side_effect=detect), \
            patch.object(main, 'analyze_scenes_strategy', side_effect=lambda _, scenes: ['TRACK'] * len(scenes)):
        main.process_video_to_vertical(source, out, framing_path, aspect_ratio=aspect)

    cap = cv2.VideoCapture(out)
    frames = []
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        frames.append(frame)
    assert len(frames) == 90
    for frame in (frames[0], frames[-1]):
        _, _, ball_w, ball_h = _ball_box(frame)
        assert abs(ball_w / ball_h - 1) < 0.06

    with open(framing_path) as f:
        keyframes = json.load(f)['segments'][0]['cameraKeyframes']
    out_w, out_h = main.ASPECT_PRESETS[aspect]
    for k in keyframes:
        assert abs((k['w'] * w) / (k['h'] * h) - out_w / out_h) < 0.02
        assert k['y'] >= 0 and k['y'] + k['h'] <= 1.0001
    assert keyframes[-1]['y'] > keyframes[0]['y']


def test_a_chatty_encoder_does_not_block_the_render(tmp_path, monkeypatch):
    """FFmpeg's log can outgrow a pipe on a long render, with nobody reading it."""
    source = str(tmp_path / "source.mp4")
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=1',
                    source], check=True)
    popen = subprocess.Popen

    def chatty(command, *args, **kwargs):
        if 'rawvideo' in command:
            command = ['sh', '-c', 'head -c 300000 /dev/zero >&2; exec "$@"', 'sh', *command]
        return popen(command, *args, **kwargs)

    monkeypatch.setattr(main.subprocess, 'Popen', chatty)
    monkeypatch.setattr(main, 'detect_face_candidates', lambda frame: [])
    out = tmp_path / "out.mp4"
    worker = threading.Thread(daemon=True, target=main.process_video_to_vertical,
                              args=(source, str(out), str(tmp_path / "framing.json")))
    worker.start()
    worker.join(60)
    assert not worker.is_alive() and out.exists()
