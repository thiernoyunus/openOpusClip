import sys,time,json,resource,os
sys.path.insert(0,os.getcwd()); import transcription as t
wav,m,out=sys.argv[1:4]; first=[]
b=time.time(); r=t._transcribe_faster_whisper(wav,m,on_segment=lambda s: first or first.append(time.time()-b))
print("RESULT",out,"wall",round(time.time()-b,1),"first",round(first[0],1),"cpu",round(time.process_time(),0),"peakMB",resource.getrusage(resource.RUSAGE_SELF).ru_maxrss//1024,"words",sum(len(s["words"]) for s in r["segments"]),file=sys.stderr)
json.dump(r,open(out,"w"))
