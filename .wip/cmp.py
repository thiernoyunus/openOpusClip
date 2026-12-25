# cmp.py a b : per-frame PSNR/SSIM (gray + colour) between two exports, best frame offset check
import cv2,sys,numpy as np
a,b=cv2.VideoCapture(sys.argv[1]),cv2.VideoCapture(sys.argv[2]);step=int(sys.argv[3]) if len(sys.argv)>3 else 1
def rd(c):
  o=[];i=0
  while 1:
    ok,f=c.read()
    if not ok:break
    if i%step<3: o.append((i,cv2.resize(f,(540,960),interpolation=cv2.INTER_AREA)))
    i+=1
  return o,i
A,na=rd(a);B,nb=rd(b);B=dict(B);P=[];bad=[];off=0
psnr=lambda x,y:10*np.log10(65025/max(1e-6,((x.astype(float)-y)**2).mean()))
for i,f in A:
  if i%step or i not in B:continue
  p=psnr(f,B[i]);P.append(p)
  n=[psnr(f,B[j]) for j in(i+1,i+2) if j in B]
  if n and max(n)>p+1: off+=1
  if p<30: bad.append((i,round(p,1)))
print(f'frames {na}/{nb} compared {len(P)} psnr mean {np.mean(P):.1f} min {min(P):.1f}; frames that match a later one better: {off}; <30dB: {len(bad)} {bad[:6]}')
