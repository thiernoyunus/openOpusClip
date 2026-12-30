import sys,os,time
sys.path.insert(0,os.getcwd())
import torch,transcription as t
b=time.time(); r=[t._float32_is_faster() for _ in range(8)]
print("RESULT float32 faster:",r,"%.3f s each"%((time.time()-b)/8),"free GB %.1f"%(t._free_memory()/2**30))
