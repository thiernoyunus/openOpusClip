import fs from 'node:fs';import {fastExport,whyNotFast} from '../wt-export/render-service/src/fast-export';
const [body,out,pages='2']=process.argv.slice(2);const p=JSON.parse(fs.readFileSync(body,'utf8')).props;console.log('eligible:',whyNotFast(p)??'yes');
const c0=process.cpuUsage();const T=await fastExport({props:p,sourcePath:'/home/user/hunt/export/out/'+p.sourceVideoUrl.replace('/videos/',''),serveUrl:'/home/user/hunt/export/bundle2',outputLocation:out,pages:+pages,browserExecutable:'/opt/pw-browsers/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell'});
console.log(JSON.stringify(T));process.exit(0);
