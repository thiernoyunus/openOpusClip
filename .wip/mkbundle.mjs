import {createRequire} from 'node:module';
const r=createRequire('/home/user/hunt/wt-export/render-service/package.json');
const {bundle}=r('@remotion/bundler');
console.log(await bundle({entryPoint:'/home/user/hunt/wt-export/remotion/src/index.ts',outDir:'/home/user/hunt/export/bundle2'}));
