"""Real finish runs through the real app: normal, empty file, delete clip, delete project, replace source, many waiting."""
import json, os, shutil, subprocess, sys, threading, time, asyncio
sys.path.insert(0, os.getcwd())
import app, main
from fastapi.testclient import TestClient
root = os.path.abspath("Vidéos de Zoë 日本"); shutil.rmtree(root, ignore_errors=True); os.makedirs(root)
app.OUTPUT_DIR = root
for r in app.app.router.routes:
    if getattr(r, "path", "") == "/videos": r.app.directory = root; r.app.all_directories = [root]
seed = os.path.join(root, "seed"); os.makedirs(seed)
src = os.path.join(seed, "t_clip_1_source.mp4")
subprocess.run(["ffmpeg","-y","-v","error","-f","lavfi","-i","testsrc2=s=1920x1080:r=30000/1001:d=8","-f","lavfi","-i","sine=d=8","-c:v","libx264","-preset","ultrafast","-c:a","aac",src],check=True)
main.process_video_to_vertical(src, os.path.join(seed,"t_clip_1.mp4"), os.path.join(seed,"t_clip_1.framing.json"), analysis_only=True, finish_plan_path=os.path.join(seed,"t_clip_1.finish.json"))
json.dump({"shorts":[{"start":0,"end":20,"video_title_for_youtube_short":"x"}],"transcript":{"segments":[]}}, open(os.path.join(seed,"t_metadata.json"),"w"))
c = TestClient(app.app, raise_server_exceptions=False)
def job(name): shutil.copytree(seed, os.path.join(root,name)); return os.path.join(root,name)
def get(name, out): out.append(c.get(f"/videos/{name}/t_clip_1.mp4"))
def start(name):
    out=[]; t=threading.Thread(target=get,args=(name,out)); t.start()
    while not app._finishing["process"]: time.sleep(.05)
    d=os.path.join(root,name)
    while not any("_temp_" in f and os.path.getsize(os.path.join(d,f)) > 0 for f in os.listdir(d)) and app._finishing["process"]: time.sleep(.05)
    assert app._finishing["process"], "finished before it could be tested"
    return t,out
bad=0
def check(what, ok, more=""):
    global bad; bad += not ok; print("OK  " if ok else "FAIL", what, more, flush=True)
d=job("a"); open(os.path.join(d,"t_clip_1.mp4"),"wb").close(); t0=time.time(); r=c.get("/videos/a/t_clip_1.mp4")
check("empty file is remade", r.status_code==200 and len(r.content)>10000, f"{len(r.content)} bytes {time.time()-t0:.1f}s, folder {sorted(os.listdir(d))}")
d=job("b"); t,out=start("b"); t0=time.time(); r=c.delete("/api/jobs/b"); s=time.time()-t0; t.join(60)
check("delete project during a run", r.json().get("removed") and not os.path.exists(d), f"{s:.1f}s {r.json()} download said {out[0].status_code}")
d=job("c"); app.jobs["c"]={"status":"completed","logs":[],"output_dir":d,"result":{"clips":[{"video_url":"/videos/c/t_clip_1.mp4"}]}}; t,out=start("c"); t0=time.time(); r=c.delete("/api/jobs/c/clips/0").json(); s=time.time()-t0; t.join(60)
check("delete clip during a run", not [f for f in os.listdir(d) if "_clip_1" in f], f"{s:.1f}s {r} left {os.listdir(d)} download said {out[0].status_code}")
d=job("d"); t,out=start("d"); src=os.path.join(d,"t_clip_1_source.mp4"); new=os.path.join(d,"new.mp4"); shutil.copy(src,new)
try: os.replace(new,src); print("     replacing the source without waiting: works here")
except OSError as e: print("     replacing the source without waiting:", type(e).__name__)
if not os.path.exists(new): shutil.copy(src,new)
with app._finish_lock: os.replace(new,src)
t.join(60); check("extend waits for the run", out[0].status_code==200)
for i in range(12): job(f"m{i}")
outs=[]; ts=[threading.Thread(target=get,args=(f"m{i}",outs)) for i in range(12)]
async def many():
    tasks=[asyncio.create_task(app._finished_clip_file(os.path.join(root,f"m{i}","t_clip_1.mp4"))) for i in range(12)]
    await asyncio.sleep(1); t0=time.time(); await asyncio.to_thread(lambda:0); w=time.time()-t0
    check("12 downloads waiting, other work starts at once", w<1, f"{w*1000:.0f} ms")
    for x in tasks: x.cancel()
    app._stop_finishing(root)
asyncio.run(many())
app._finish_pool.shutdown(cancel_futures=True); left=app._finishing["process"]; check("nothing left running", left is None)
sys.exit(bad)
