"""fast.py <repo> <src> <in> <out> <out.json> : one-decode 640px framing analysis (no encode).
Runs main.py's own decision code against a spooled 640px copy of the window."""
import sys,time,os,json,subprocess,tempfile,resource
import numpy as np
def spool(src,a,b,fps,w,h,path):
    s=min(1.0,640/max(w,h)); sw,sh=max(2,int(w*s)),max(2,int(h*s))
    cmd=['ffmpeg','-nostdin','-v','error','-y','-ss','%.6f'%max(0,(a-0.5)/fps),'-i',src,'-an','-frames:v',str(b-a),
         '-vf',f'scale={sw}:{sh}:flags=area','-fps_mode','passthrough','-pix_fmt','bgr24','-f','rawvideo',path]
    subprocess.run(cmd,check=True)
    n=os.path.getsize(path)//(sw*sh*3)
    return np.memmap(path,np.uint8,'r',shape=(n,sh,sw,3))
class Small:
    """frame stand-in carrying the ORIGINAL size, 640px pixels"""
    def __init__(s,px,w,h): s.px=px; s.shape=(h,w,3)
def install(main,frames,a,w,h,total):
    import cv2
    mp=main.get_face_detection(); cache={}
    def faces(fr):
        if fr.n in cache: return [dict(c,box=list(c['box'])) for c in cache[fr.n]]
        res=mp.process(cv2.cvtColor(fr.px,cv2.COLOR_BGR2RGB)); out=[]
        for d in (res.detections or []):
            b=d.location_data.relative_bounding_box
            x,y,ww,hh=int(b.xmin*w),int(b.ymin*h),int(b.width*w),int(b.height*h)
            out.append({'box':[x,y,ww,hh],'score':ww*hh})
        cache[fr.n]=out; return [dict(c,box=list(c['box'])) for c in out]
    main.detect_face_candidates=faces
    class Cap:
        def __init__(s,*x): s.p=0
        def isOpened(s): return True
        def set(s,k,v): s.p=int(v)
        def get(s,k): return {cv2.CAP_PROP_FRAME_WIDTH:w,cv2.CAP_PROP_FRAME_HEIGHT:h,cv2.CAP_PROP_FRAME_COUNT:total}.get(k,0)
        def grab(s): s.p+=1; return s.p-1<a+len(frames)
        def read(s):
            i=s.p-a; s.p+=1
            if i<0 or i>=len(frames): return False,None
            f=Small(np.asarray(frames[i]),w,h); f.n=s.p-1; return True,f
        def release(s): pass
    class CV:
        VideoCapture=Cap
        def __getattr__(s,n): return getattr(cv2,n)
    main.cv2=CV()
def scenes(frames,a,b,fps,orig_w):
    import cv2
    from scenedetect import FrameTimecode,ContentDetector
    from scenedetect.scene_manager import get_scenes_from_cuts,compute_downscale_factor
    f=compute_downscale_factor(orig_w); h,w=frames.shape[1:3]; tw=round(orig_w/f); th=round(tw*h/w)
    d=ContentDetector(); cuts=[]
    for i in range(len(frames)):
        im=cv2.resize(np.asarray(frames[i]),(tw,th),interpolation=cv2.INTER_LINEAR)
        try: cuts+=d.process_frame(FrameTimecode(a+i,fps),im)
        except Exception: cuts+=d.process_frame(a+i,im)
    cuts=[c if isinstance(c,FrameTimecode) else FrameTimecode(c,fps) for c in cuts]
    if not cuts: return []
    return get_scenes_from_cuts(cuts,FrameTimecode(a,fps),FrameTimecode(a+len(frames),fps))
def analyze(main,src,a,b,out,T=None):
    import cv2
    T={} if T is None else T
    c=cv2.VideoCapture(src);w,h,fps,total=int(c.get(3)),int(c.get(4)),c.get(5),int(c.get(7));c.release()
    t=time.perf_counter(); tmp=tempfile.mkdtemp()
    fr=spool(src,a,b,fps,w,h,tmp+'/s.raw'); T['decode640']=time.perf_counter()-t
    t=time.perf_counter(); sc=scenes(fr,a,b,fps,w); T['scenes']=time.perf_counter()-t
    main.detect_scenes=lambda *x,**k:(sc,fps)
    install(main,fr,a,w,h,total)
    # no pixels are composed, encoded or muxed
    main.create_general_frame=lambda f,W,H:np.zeros((1,1,3),np.uint8)
    main.compose_split_frame=lambda f,c_,W,H:np.zeros((1,1,3),np.uint8)
    main.NO_RENDER=True
    t=time.perf_counter()
    main.process_video_to_vertical(src,tmp+'/x.mp4',framing_output_path=out,bake_in_frame=a,bake_out_frame=b)
    T['faces+framing']=time.perf_counter()-t
    os.remove(tmp+'/s.raw'); return T
if __name__=='__main__':
    repo,src,a,b,out=sys.argv[1:6]
    sys.path.insert(0,repo)
    t0=time.perf_counter(); import main; main.get_face_detection(); timp=time.perf_counter()-t0
    cpu=lambda:sum(sum(resource.getrusage(x)[:2]) for x in(resource.RUSAGE_SELF,resource.RUSAGE_CHILDREN))
    c0=cpu();t=time.perf_counter();T=analyze(main,src,int(a),int(b),out)
    print('\n=== FAST wall %.2f cpu %.2f (import %.2f)'%(time.perf_counter()-t,cpu()-c0,timp),T,file=sys.stderr)
