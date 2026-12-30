# Fill memory until only sys.argv[1] GB is free, then run whole.py's job beside it.
import sys,os,subprocess
sys.path.insert(0,os.getcwd()); import os, transcription as t
free=t._free_memory()/2**30
ballast=[bytearray(os.urandom(2**20)) for _ in range(int((free-float(sys.argv[1]))*1024))]
print("RESULT free before %.1f GB, now %.1f GB"%(free,t._free_memory()/2**30),flush=True)
subprocess.run([sys.executable,"../ci/ci-proof/whole.py",*sys.argv[2:]])
