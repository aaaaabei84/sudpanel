(()=>{
  const defaults={schemaVersion:1,mode:'dark',backgroundA:'#93c5fd',backgroundB:'#f9a8d4',accent:'#2563eb',surfaceOpacity:62,blur:20,radius:24,shadow:45,reducedEffects:false};
  const clone=x=>JSON.parse(JSON.stringify(x));
  const f=window.appearanceFixture={loadToken:crypto.randomUUID(),saved:JSON.parse(sessionStorage.getItem('__appearance_saved')||'null')||{revision:7,configured:true,settings:defaults,background:null},reads:0,puts:0,requests:[],unexpected:[],submitted:[],saveMode:'normal',holdGet:sessionStorage.getItem('__appearance_hold_get')==='true',holdPut:false,getGates:[],putGates:[],monitorReads:0,monitorIndex:8,baseTime:Date.now()-2000,workspaces:{},images:JSON.parse(sessionStorage.getItem('__appearance_images')||'{}'),imageReads:[],holdImageLoads:false,imageGates:[]};
  const persist=()=>sessionStorage.setItem('__appearance_saved',JSON.stringify(f.saved));
  f.external=value=>{f.saved={...f.saved,revision:f.saved.revision+1,configured:true,settings:{...f.saved.settings,...value}};persist()};
  f.imageHash=async dataUrl=>{const bytes=Uint8Array.from(atob(dataUrl.split(',')[1]),x=>x.charCodeAt(0));return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('')};
  f.storeImage=async dataUrl=>{const sha256=await f.imageHash(dataUrl),contentType=dataUrl.match(/^data:([^;]+);/)[1];f.images[sha256]={contentType,base64:dataUrl.split(',')[1]};sessionStorage.setItem('__appearance_images',JSON.stringify(f.images));return{sha256,contentType}};
  f.ready=(async()=>{const c=document.createElement('canvas');c.width=640;c.height=400;const x=c.getContext('2d'),g=x.createLinearGradient(0,0,640,400);g.addColorStop(0,'#164e63');g.addColorStop(.5,'#89c2b2');g.addColorStop(1,'#f1c88a');x.fillStyle=g;x.fillRect(0,0,640,400);x.fillStyle='#f8fafc';for(let i=0;i<9;i++)x.fillRect(i*83,40+i*29,27,160);const png=c.toDataURL('image/png');x.fillStyle='#11283f';x.fillRect(220,150,160,90);const jpeg=c.toDataURL('image/jpeg',.9);f.synthetic={png,jpeg,pngMeta:await f.storeImage(png),jpegMeta:await f.storeImage(jpeg)}})();
  f.seedVisualImage=async()=>{await f.ready;f.saved.background=f.synthetic.pngMeta;persist()};
  f.imageResponse=hash=>{f.imageReads.push(hash);const image=f.saved.background?.sha256===hash&&f.images[hash];return image?{status:200,contentType:image.contentType,base64:image.base64}:{status:404,contentType:'text/plain',base64:btoa('FIXTURE_IMAGE_NOT_FOUND')}};
  const imageSrc=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src');Object.defineProperty(HTMLImageElement.prototype,'src',{...imageSrc,set(value){if(f.holdImageLoads&&String(value).startsWith('blob:')){const image=this;f.imageGates.push(()=>imageSrc.set.call(image,value));return}imageSrc.set.call(this,value)}});
  f.releaseImages=()=>{f.holdImageLoads=false;f.imageGates.splice(0).forEach(resolve=>resolve())};
  f.releaseGets=()=>{f.holdGet=false;sessionStorage.removeItem('__appearance_hold_get');f.getGates.splice(0).forEach(resolve=>resolve())};
  f.releasePuts=()=>{f.holdPut=false;f.putGates.splice(0).forEach(resolve=>resolve())};
  const reply=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}});
  const sample=index=>({index,sample:{tsMillis:f.baseTime+index*250,pssKb:(256+index)*1024,rssKb:(512+index)*1024,cpuPercent:80+index,cpuCores:8,threadCount:30,wsThreadCount:2,netConnections:3,javaHeapKb:16*1024,nativeHeapKb:64*1024,graphicsKb:32*1024,codeKb:8*1024,privateOtherKb:16*1024,systemKb:24*1024,quality:{intervalMs:250,offsetMs:index*250,durationMs:100,sources:{cpu:{status:'OK',source:'MOCK'},pss:{status:'OK',source:'MOCK'}}}}});
  window.fetch=async(input,init)=>{
    const url=new URL(typeof input==='string'?input:input.url,location.href),p=url.pathname,m=(init?.method||'GET').toUpperCase();
    f.requests.push({p,m});
    if(url.origin!==location.origin||!p.startsWith('/api/')){f.unexpected.push({p,m});throw Error('FIXTURE_BLOCKED_EXTERNAL_OR_NON_API')}
    if(p==='/api/appearance'&&m==='GET'){
      f.reads++;await f.ready;const snapshot=clone(f.saved);
      if(f.holdGet)await new Promise(resolve=>f.getGates.push(resolve));
      return reply(snapshot);
    }
    if(p==='/api/appearance'&&m==='PUT'){
      f.puts++;const body=JSON.parse(init.body||'{}');f.submitted.push(clone(body));
      if(f.holdPut)await new Promise(resolve=>f.putGates.push(resolve));
      if(f.saveMode==='500')return reply({message:'MOCK_APPEARANCE_SAVE_FAILED'},500);
      if(body.expectedRevision!==f.saved.revision)return reply({message:'MOCK_APPEARANCE_CONFLICT：已被另一个窗口修改，请重新加载'},409);
      let background=f.saved.background||null;
      if(body.background?.action==='REPLACE')background=await f.storeImage(body.background.dataUrl);
      else if(body.background?.action==='REMOVE')background=null;
      f.saved={revision:f.saved.revision+1,configured:true,settings:clone(body.settings),background};persist();return reply(clone(f.saved));
    }
    if(p==='/api/appearance/background'&&m==='GET'){await f.ready;const r=f.imageResponse(url.searchParams.get('sha256'));return new Response(Uint8Array.from(atob(r.base64),x=>x.charCodeAt(0)),{status:r.status,headers:{'Content-Type':r.contentType,'Cache-Control':'no-store'}})}
    if(/^\/api\/apitest\/workspaces\/[0-9a-f-]{36}$/.test(p)){
      const id=p.split('/').at(-1),stored=f.workspaces[id]||{id,revision:0,content:null,updatedAt:null};
      if(m==='GET')return reply(stored);
      if(m==='PUT'){const body=JSON.parse(init.body||'{}');if(body.expectedRevision!==stored.revision)return reply({message:'MOCK_WORKSPACE_CONFLICT'},409);f.workspaces[id]={id,revision:stored.revision+1,content:body.content,updatedAt:new Date().toISOString()};return reply(f.workspaces[id])}
    }
    if(m!=='GET'){f.unexpected.push({p,m});return reply({message:'FIXTURE_REJECTS_NON_APPEARANCE_OR_DRAFT_WRITE'},409)}
    if(p==='/api/apitest/cases')return reply(Array.from({length:180},(_,i)=>({id:i+1,name:'测试接口 '+(i+1),method:'GET',url:'https://example.invalid/'+i,groupId:Math.floor(i/10)+1,enabled:true})));if(p==='/api/apitest/case-groups')return reply(Array.from({length:18},(_,i)=>({id:i+1,name:'接口组 '+(i+1),envId:1,caseCount:10})));if(p==='/api/meta')return reply({name:'sud-panel',version:'appearance-isolated'});
    if(p==='/api/devices')return reply([{serial:'MOCK-APPEARANCE-DEVICE',model:'Fixture Device',status:'device'}]);
    if(p==='/api/monitor'){
      f.monitorReads++;f.monitorIndex++;
      return reply({sessionId:'appearance-running-monitor',status:'RUNNING',device:'MOCK-APPEARANCE-DEVICE',packageName:'com.example.appearance',pid:12345,sampleIntervalMs:250,startedAt:new Date(f.baseTime).toISOString(),updatedAt:new Date().toISOString(),message:'MOCK_RUNNING',recordSampleCount:f.monitorIndex,recordStartedAt:new Date(f.baseTime).toISOString(),recordDurationMs:f.monitorIndex*250,recordCapacity:120000,liveSampling:{streamId:'appearance-running-monitor',state:'SAMPLING',sampleIntervalMs:250,capacity:300,totalSamples:f.monitorIndex,evictedSamples:0,samples:Array.from({length:8},(_,i)=>sample(f.monitorIndex-8+i))}});
    }
    if(p==='/api/monitor/options')return reply({defaultPackage:'com.example.appearance',packages:['com.example.appearance']});
    if(p==='/api/monitor/records')return reply({records:[],total:0,offset:0,limit:20});
    if(p==='/api/apitest/envs')return reply([{id:1,name:'Mock Environment',isDefault:true,sortOrder:0}]);
    if(p==='/api/apitest/sign')return reply({enabled:false,appId:null,nonce:null,mgId:null,secretSaved:false,ready:false});
    if(p==='/api/apitest/vars')return reply({base:[{name:'base',value:'https://example.invalid'}],header:[],body:[]});
    if(p==='/api/apitest/capabilities')return reply({methods:['GET','POST'],bodyTypes:['NONE','JSON','RAW'],authTypes:['NONE','INHERIT'],systemVariables:[],assertionOps:[],extractorSources:[]});
    if(p==='/api/apitest/case-groups/ungrouped-environment')return reply({envId:null});
    if(['/api/apitest/case-groups','/api/apitest/codes','/api/apitest/codes/scopes','/api/apitest/scenarios','/api/apitest/execs/recent'].includes(p))return reply([]);
    if(['/api/perf/button-groups','/api/perf/games','/api/perf/runs','/api/perf/runs/active','/api/apitest/cases','/api/apitest/batches','/api/runs','/api/points','/api/configs'].includes(p))return reply([]);
    if(p==='/api/perf/runs/page')return reply({items:[],hasMore:false,nextCursor:null});
    if(p==='/api/perf/ai-room'||p==='/api/perf/options')return reply({});
    f.unexpected.push({p,m});return reply({message:'UNHANDLED_FIXTURE '+p},404);
  };
  window.WebSocket=class{constructor(){f.unexpected.push({p:'WebSocket',m:'CONNECT'});throw Error('FIXTURE_BLOCKED_WEBSOCKET')}};
  window.EventSource=class{constructor(){f.unexpected.push({p:'EventSource',m:'CONNECT'});throw Error('FIXTURE_BLOCKED_EVENTSOURCE')}};
  window.addEventListener('unhandledrejection',event=>f.unexpected.push({p:'unhandledrejection',m:String(event.reason)}));
})()