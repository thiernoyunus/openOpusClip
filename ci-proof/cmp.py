import json,difflib,sys
A,B=(json.load(open(f))["words"] for f in sys.argv[1:3])
s=difflib.SequenceMatcher(None,[w["word"] for w in A],[w["word"] for w in B],autojunk=False); m=s.get_matching_blocks()
d=sorted(abs(A[b.a+i][k]-B[b.b+i][k]) for b in m for i in range(b.size) for k in("start","end"))
print("RESULT words",len(A),len(B),"same",len(d)//2,"time diff median %.3f p99 %.3f max %.2f"%(d[len(d)//2],d[int(len(d)*.99)],d[-1]))
