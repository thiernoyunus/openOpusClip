import os, sys, time, subprocess, platform
sys.path.insert(0, os.getcwd()); 
import ctranslate2, torch, transcription as t, main
print("RESULT cpus", os.cpu_count(), platform.processor(), "| torch", torch.__version__, "sees a card:", torch.cuda.is_available(), "| app picks", t._faster_whisper_device(), flush=True)
import urllib.request
urllib.request.urlretrieve("https://raw.githubusercontent.com/ggerganov/whisper.cpp/master/samples/jfk.wav","jfk.wav")  # public domain, 11 s
subprocess.run(["ffmpeg","-y","-v","error","-stream_loop","-1","-i","jfk.wav","-t","120","-ac","1","-ar","16000","a.wav"],check=True)
subprocess.run(["ffmpeg","-y","-v","error","-f","lavfi","-i","testsrc2=s=1920x1080:r=30:d=80","-f","lavfi","-i","sine=d=80","-c:v","libx264","-preset","ultrafast","-c:a","aac","v.mp4"],check=True)
clip="v.mp4"
for m in ("base","small","large-v3-turbo"):
    t.ensure_model_downloaded("faster-whisper", m); a=time.time(); t._load_faster_whisper(m,"cpu","int8"); b=time.time()
    r=t._transcribe_faster_whisper("a.wav",m); c=time.time()
    print(f"RESULT {m}: 120 s of talk in {c-b:.1f} s, so 1 hour = {(c-b)*30/60:.0f} min (load {b-a:.1f} s, {len(r['text'].split())} words)", flush=True)
a=time.time(); subprocess.run(main._cut_command(clip,40,76,"src.mp4"),check=True,stderr=subprocess.DEVNULL); b=time.time()
main.process_video_to_vertical("src.mp4","x.mp4","f.json",analysis_only=True,bake_in_frame=90,bake_out_frame=990); c=time.time()
print(f"RESULT one 30 s clip: cut {b-a:.1f} s, framing {c-b:.1f} s", flush=True)
