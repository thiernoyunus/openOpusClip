"""prof.py <repo> <src> <in> <out> <outdir> [patched] : per-phase timing of process_video_to_vertical"""
import sys,time,os,resource,collections,subprocess,json
repo,src,a,b,out=sys.argv[1:6]; patched='patched' in sys.argv
sys.path.insert(0,repo); os.makedirs(out,exist_ok=True)
import main,cv2
T=collections.defaultdict(float);N=collections.Counter()
def wrap(mod,name,label=None):
    f=getattr(mod,name); label=label or name
    def w(*x,**k):
        t=time.perf_counter()
        try:return f(*x,**k)
        finally:T[label]+=time.perf_counter()-t;N[label]+=1
    setattr(mod,name,w)
if patched:
    def rlc(command,label,output_path=None,check=False,**k):
        p=subprocess.run(command,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
        if p.returncode and check: raise RuntimeError(p.stderr[-800:])
        return p
    main.run_logged_command=rlc
    va=main.video_codec_args
    def vca(q='intermediate',keyframe_interval=None):
        r=va(q,keyframe_interval)
        return [{'medium':'veryfast','18':'17'}.get(x,x) for x in r] if q=='final' else r
    main.video_codec_args=vca
o=main.run_logged_command
def r2(cmd,label,*x,**k):
    t=time.perf_counter()
    try:return o(cmd,label,*x,**k)
    finally:T['ff:'+label]+=time.perf_counter()-t
main.run_logged_command=r2
for n in ['detect_scenes','analyze_scenes_strategy','plan_static_reframe','detect_face_candidates','create_general_frame','compose_split_frame','process_video_to_vertical']:
    if hasattr(main,n): wrap(main,n)
VC=cv2.VideoCapture
class Cap:
    def __init__(s,*x): s.c=VC(*x)
    def read(s):
        t=time.perf_counter();r=s.c.read();T['cap.read']+=time.perf_counter()-t;N['cap.read']+=1;return r
    def grab(s):
        t=time.perf_counter();r=s.c.grab();T['cap.grab']+=time.perf_counter()-t;N['cap.grab']+=1;return r
    def __getattr__(s,n):return getattr(s.c,n)
main.cv2.VideoCapture=Cap
P=subprocess.Popen
class W:
    def __init__(s,f):s.f=f
    def write(s,b):
        t=time.perf_counter();r=s.f.write(b);T['pipe.write']+=time.perf_counter()-t;N['pipe.write']+=1;return r
    def __getattr__(s,n):return getattr(s.f,n)
class PP(P):
    def __init__(s,*x,**k):
        P.__init__(s,*x,**k)
        if s.stdin and not isinstance(s.stdin,W): s.stdin=W(s.stdin)
main.subprocess.Popen=PP
cpu=lambda:sum(sum(resource.getrusage(w)[:2]) for w in(resource.RUSAGE_SELF,resource.RUSAGE_CHILDREN))
main.get_face_detection()
c0=cpu();t=time.perf_counter()
main.process_video_to_vertical(src,out+'/o.mp4',framing_output_path=out+'/f.json',framing_source_override=None,bake_in_frame=int(a),bake_out_frame=int(b))
print('\n=== wall %.2f cpu %.2f'%(time.perf_counter()-t,cpu()-c0),file=sys.stderr)
for k,v in sorted(T.items(),key=lambda x:-x[1]):print('%8.2fs %6d %s'%(v,N[k],k),file=sys.stderr)
d=json.load(open(out+'/f.json'));print([(s['startFrame'],s['endFrame'],s['layout']) for s in d['segments']],file=sys.stderr)
