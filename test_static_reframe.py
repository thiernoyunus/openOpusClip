"""Checks for the single-speaker fast path's pre-pass (main.py plan_static_reframe):
it may stop reading a clip early, but only once the answer can only be no."""
import numpy as np

import main

FRAMES = 400  # sampled every 10 frames: 40 planned samples


def plan(monkeypatch, face_x):
    """Run the pre-pass on a fake 1920x1080 clip. face_x(sample index) gives the
    face's left edge, or None for no face. Returns (plan, frames read, detections)."""
    count = {'frames': 0, 'detections': 0}

    class Capture:
        def __init__(self, path):
            pass

        def grab(self):
            count['frames'] += 1
            return count['frames'] <= FRAMES

        def read(self):
            return self.grab(), np.zeros((2, 2, 3), np.uint8)

        def release(self):
            pass

    def detect(frame):
        x = face_x(count['detections'])
        count['detections'] += 1
        return [] if x is None else [{'box': [x, 300, 200, 200], 'score': 40000}]

    monkeypatch.setattr(main.cv2, 'VideoCapture', Capture)
    monkeypatch.setattr(main, 'detect_face_candidates', detect)
    result = main.plan_static_reframe(
        'clip.mp4', [(0, FRAMES)], ['TRACK'], 1920, 1080, 1080, 1920)
    return result, count['frames'], count['detections']


def test_a_still_speaker_is_read_to_the_end_and_gets_the_fixed_crop(monkeypatch):
    # 13 of 40 samples without a face is the most the two-thirds rule allows.
    result, _, detections = plan(
        monkeypatch, lambda i: None if i < 13 else 900 + (i % 2) * 100)
    crop, recorder, votes, keyframes = result
    assert detections == 40
    assert crop == (796, 0, 1403, 1080)
    assert [len(t['samples']) for t in recorder.tracks.values()] == [27]
    assert votes == {0: {0: 27}}
    assert keyframes == {0: [{'frame': 0, 'x': 0.4146, 'y': 0.0, 'w': 0.3161, 'h': 1.0}]}


def test_reading_stops_when_the_speaker_leaves_the_safe_zone(monkeypatch):
    result, frames, detections = plan(monkeypatch, lambda i: 900 if i < 5 else 1100)
    assert result is None
    assert (frames, detections) == (51, 6)


def test_reading_stops_when_too_many_samples_have_no_face(monkeypatch):
    result, frames, detections = plan(monkeypatch, lambda i: None)
    assert result is None
    assert (frames, detections) == (131, 14)
