# The app's own call, start to end.
import sys,os,time,json
sys.path.insert(0,os.getcwd()); import transcription as t
g=t._free_memory if hasattr(t,"_free_memory") else None
if g: t._free_memory=lambda:(print("RESULT free at the check %.1f GB"%(g()/2**30),flush=True),2**45 if os.environ.get("FORCE") else g())[1]
b=time.time(); r=t._transcribe_cohere(sys.argv[1],sys.argv[2])
try:
    import resource; m=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss//1024
except ImportError:
    import psutil; m=psutil.Process().memory_info().peak_wset//2**20
i=t._load_cohere_torch.cache_info() if hasattr(t._load_cohere_torch,"cache_info") else ""
print("RESULT",os.path.basename(os.getcwd()),sys.argv[2],"%.1f s"%(time.time()-b),"peakMB",m,"words",sum(len(s["words"]) for s in r["segments"]),flush=True)
json.dump(r,open(sys.argv[3],"w"))
