// mkbody.mjs <seconds> <layouts> <out.json> : same request as bench-export.mjs, plus panning keyframes for "pan"
import fs from 'node:fs';
const [sec,lay,out,src='job/src.mp4',W=1920,H=1080,FPS=30]=process.argv.slice(2);const s=+sec, n=s*30, fps=+FPS, tot=Math.round(s*fps);
const L=lay.split(',');const per=Math.round(tot/L.length);
const clips=L.map((l,i)=>({id:'c'+i,sourceStart:i*per,sourceEnd:i==L.length-1?tot:(i+1)*per,layout:l==='pan'?'fill':l,trackedFaceIds:[],manualCrop:null,
 cameraKeyframes:l==='pan'?Array.from({length:Math.ceil(tot/5)},(_,k)=>({frame:k*5,x:0.34+0.2*Math.sin(k/12),y:0,w:0.31640625,h:1})):[]}));
const words="this is a benchmark of the export path with captions on screen the whole time".split(" ");
const captions=Array.from({length:Math.floor(s*3)},(_,i)=>({text:words[i%words.length],startMs:i*333,endMs:i*333+320}));
fs.writeFileSync(out,JSON.stringify({jobId:'job',clipIndex:0,props:{videoUrl:'',durationInFrames:n,fps:30,width:1080,height:1920,hook:process.env.HOOK?{text:"Watch what happens next",position:"top",size:"M",entranceAnimation:"spring",displayDurationSec:4}:null,effects:null,sourceVideoUrl:'/videos/'+src,
subtitles:{captions,position:'bottom',style:{fontFamily:'Arial',fontSize:52,fontColor:'#FFFFFF',highlightColor:'#FFDD00',borderColor:'#000000',borderWidth:3,bgColor:'#000000',bgOpacity:0,animation:'pop',...(process.env.STYLE?JSON.parse(process.env.STYLE):{})}},
framing:{version:3,source:{file:'src.mp4',fps,width:+W,height:+H,durationFrames:tot},faceTracks:[],clips}}}));
