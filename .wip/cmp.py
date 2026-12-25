import json,sys
a,b=[json.load(open(p)) for p in sys.argv[1:3]]
sa,sb=a['segments'],b['segments']
k=lambda S:[(s['startFrame'],s['endFrame'],s['layout'],len(s['trackedFaceIds'])) for s in S]
print('segments same:',k(sa)==k(sb),len(sa),len(sb), 'ids same:',[s['trackedFaceIds'] for s in sa]==[s['trackedFaceIds'] for s in sb])
if k(sa)!=k(sb): print(k(sa),'\n',k(sb))
W=a['source']['width'];da={x['frame']:x['x'] for s in sa for x in s['cameraKeyframes']};db={x['frame']:x['x'] for s in sb for x in s['cameraKeyframes']}
d=sorted(abs(da[f]-db[f])*W for f in da if f in db)
if d: print('camera x px: frames',len(da),len(db),'median %.1f p95 %.1f max %.1f'%(d[len(d)//2],d[int(len(d)*.95)],d[-1]))
n=lambda F:(len(F['faceTracks']),sum(len(t['samples']) for t in F['faceTracks']))
print('tracks,samples',n(a),n(b))
