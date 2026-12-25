import cv2,sys,subprocess,numpy as np
from scenedetect import ContentDetector,FrameTimecode,detect
src=sys.argv[1]; N=2453
ref=[s.get_frames() for s,_ in detect(src,ContentDetector())]
def full():
    c=cv2.VideoCapture(src)
    while 1:
        ok,f=c.read()
        if not ok:return
        yield cv2.resize(f,(274,154),interpolation=cv2.INTER_LINEAR)
def ff(vf,w,h,post=None):
    p=subprocess.Popen(['ffmpeg','-nostdin','-v','error','-i',src,'-an','-vf',vf,'-fps_mode','passthrough','-pix_fmt','bgr24','-f','rawvideo','-'],stdout=-1)
    while 1:
        b=p.stdout.read(w*h*3)
        if len(b)<w*h*3:return
        f=np.frombuffer(b,np.uint8).reshape(h,w,3); yield post(f) if post else f
def run(g):
    d=ContentDetector();cuts=[];sc=[]
    for i,f in enumerate(g):
        cuts+=[c.get_frames() for c in d.process_frame(FrameTimecode(i,30.0),f)]; sc.append(d._frame_score or 0)
    return cuts,np.array(sc)
base=run(full());print('ref',len(ref)-1,'mine',len(base[0]),base[0]==ref[1:])
l=lambda f:cv2.resize(f,(274,154),interpolation=cv2.INTER_LINEAR)
for n,g in {'area640->274':ff('scale=640:360:flags=area',640,360,l),'neighbor274':ff('scale=274:154:flags=neighbor',274,154),'fast_bilinear274':ff('scale=274:154:flags=fast_bilinear',274,154),'neighbor640->274':ff('scale=640:360:flags=neighbor',640,360,l)}.items():
    c,s=run(g); m=min(len(s),len(base[1]))
    print(n,'cuts',len(c),'missed',sorted(set(base[0])-set(c)),'extra',sorted(set(c)-set(base[0])),'score ratio %.3f'%(np.median(s[1:m]/np.maximum(base[1][1:m],.01))))
print('base scores at cuts',[round(float(base[1][c]),1) for c in base[0]])
