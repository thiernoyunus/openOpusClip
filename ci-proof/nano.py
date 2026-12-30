import sys,os,time,json,psutil
sys.path.insert(0,os.getcwd())
import torch, transcription as t
wav,dt,out=sys.argv[1:4]
repo=t.COHERE_MODELS[os.environ.get("M","cohere-nano")]
b=time.time(); p,m=t._load_cohere_torch(repo)
if dt!="asis": m.to(getattr(torch,dt))
l=time.time()-b
a=t._load_audio_16k(wav)
b=time.time(); c=time.process_time(); w=t._cohere_words_torch(repo,a)
print("RESULT",os.environ.get("TAG",""),dt,m.dtype,"load %.1f"%l,"audio %.0fs wall %.1f cpu %.0f"%(len(a)/16000,time.time()-b,time.process_time()-c),"peakMB",getattr(psutil.Process().memory_info(),"peak_wset",0)//2**20,"words",len(w),torch.backends.cpu.get_cpu_capability(),flush=True)
json.dump({"text":" ".join(x["word"] for x in w),"words":w},open(out,"w"))
