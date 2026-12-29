"""book.py <book.txt> <a.json> [...]: word errors of transcripts against the book's own text."""
import json,re,sys,difflib
import numpy as np
norm=lambda t: re.findall(r"[a-z0-9]+", t.lower().replace("’","").replace("'","").replace("-"," "))
book=norm(open(sys.argv[1],encoding="utf-8").read())
def errors(ref,hyp):
    ids={}; R=np.array([ids.setdefault(w,len(ids)) for w in ref]); H=np.array([ids.setdefault(w,len(ids)) for w in hyp])
    n=len(H); idx=np.arange(n+1); p=idx.copy()
    for i,r in enumerate(R,1):
        q=np.empty(n+1,int); q[0]=i; q[1:]=np.minimum(p[1:]+1,p[:-1]+(H!=r)); p=np.minimum.accumulate(q-idx)+idx
    return int(p[-1])
hyps={f:norm(json.load(open(f))["text"]) for f in sys.argv[2:]}
f0=max(hyps,key=lambda f:len(hyps[f])); h=hyps[f0]
sm=difflib.SequenceMatcher(None,book,h,autojunk=False)
m=[b for b in sm.get_matching_blocks() if b.size>=8]; a,b=m[0].a,m[-1].a+m[-1].size
for f,h in hyps.items():
    # skip what the reader says before and after the text (title, LibriVox notice)
    k=difflib.SequenceMatcher(None,book[a:b],h,autojunk=False); mm=[x for x in k.get_matching_blocks() if x.size>=8]
    r0=mm[0].a; hh=h[mm[0].b:mm[-1].b+mm[-1].size]; rr=book[a+r0:a+mm[-1].a+mm[-1].size]
    e=errors(rr,hh); print("RESULT",f,e,"errors in",len(rr),"words =",f"{100*e/len(rr):.2f}%",flush=True)
