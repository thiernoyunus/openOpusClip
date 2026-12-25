"""Framing-only analysis ("Extend a clip") must decide exactly what a full reframe decides."""
import json
import os
import subprocess
from unittest.mock import patch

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
