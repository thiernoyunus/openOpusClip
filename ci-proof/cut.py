# Time the app's own cut command for three clips, as the job runs it.
import sys, os, time, subprocess, tempfile
sys.path.insert(0, os.getcwd())
import main
from ffmpeg_utils import video_codec_args
src, out = sys.argv[1:]
t = time.time(); size = 0
for k, (a, b) in enumerate(((2, 18), (18, 34), (32, 50))):
    p = os.path.join(out, f"{k}.mp4")
    subprocess.run(main._cut_command(src, a, b, p), check=True, capture_output=True)
    size += os.path.getsize(p)
print("RESULT", os.path.basename(os.getcwd()), "%.1f s, %.1f MB" % (time.time() - t, size / 1e6), flush=True)
