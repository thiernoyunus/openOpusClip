import sys,os,time,json
sys.path.insert(0,os.getcwd())
import mlx.core as mx, transcription as t
from mlx.utils import tree_flatten
import collections
fmt,wav,out=sys.argv[1:4]; eng=os.environ.get("M","cohere-nano"); repo=t.COHERE_MODELS[eng]
info=mx.device_info() if hasattr(mx,"device_info") else mx.metal.device_info()
b=time.time(); m=t._load_cohere_mlx(repo)
if fmt!="asis": m.set_dtype(getattr(mx,fmt))
mx.eval(m.parameters()); l=time.time()-b
a=t._load_audio_16k(wav); t._cohere_words_mlx(repo,a[:16000*20])
for _ in range(2):
    b=time.time(); w=t._cohere_words_mlx(repo,a)
    print("RESULT",info.get("device_name"),eng,fmt,dict(collections.Counter(str(v.dtype) for _,v in tree_flatten(m.parameters()))),"load %.1f"%l,"audio %.0f wall %.1f"%(len(a)/16000,time.time()-b),"words",len(w),"peakGB %.1f"%(mx.get_peak_memory()/2**30),flush=True)
json.dump({"text":" ".join(str(x["word"]).strip() for x in w),"words":w},open(out,"w"))
