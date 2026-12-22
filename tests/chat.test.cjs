'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),http=require('node:http'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
const stub={Plugin:class {}, ItemView:class{constructor(leaf){this.app=leaf.app; this.contentEl=leaf.root;}},
  PluginSettingTab:class{},Modal:class{},MarkdownView:class{},setIcon(){},Notice:class{}};
const api=new Function('require','module',source+
  '\nreturn {MarginChat,Panel,parseNote,bodyText,payload,endpoint,secretId,request,exportFiles,prepare,profile,imageURL,imageLookup,publicAddress,downloadImage,Preview,loadPictures,imageSession,sessionImage,rememberImage,imageSummary};')
  (id=>id==='obsidian'?stub:require(id),{});
const note={basename:'样本',path:'notes/test.md',extension:'md'};
const a={path:'img/截图 1.png',extension:'png',stat:{mtime:1}};
const b={path:'img/img(2).jpg',extension:'jpg',stat:{mtime:2}};
const app={metadataCache:{getFirstLinkpathDest(link,src){
  assert.equal(src,note.path);
  return [a,b].find(f=>f.path===link || '../'+f.path===link || f.path.split('/').pop()===link);
}},vault:{getAbstractFileByPath(id){return [a,b].find(f=>f.path===id);},getResourcePath(f){return f.path;}}};
const raw='---\nprivate: omit\n---\n先 ![[截图 1.png|300]]\n后 ![B](../img/img(2).jpg "title")\n再 ![](img/截图%201.png)';
test('wiki, encoded spaces, markdown parentheses, dimensions and deduplication',()=>{
  const n=api.parseNote(app,note,raw);
  assert.equal(n.images.length,2);assert.deepEqual(n.issues,[]);
  assert.equal(api.bodyText(n),'# 样本\n\n先 【图 1】\n后 【图 2 · B】\n再 【图 1】');
  n.images[0].enabled=false;assert.match(api.bodyText(n),/图 1 · 未附/);
});
test('code, comments and unsupported embeds',()=>{
  const n=api.parseNote(app,note,'%%hidden%%\n<!--omit-->\n~~~js\n![[截图 1.png]]\n~~~\n' +
   '\x60![[截图 1.png]]\x60\n![x](https://example.invalid/r.png?token=secret) ![[a.pdf]] ![[失踪.jpg]]');
  assert.equal(n.images.length,1);assert.equal(n.images[0].path,'example.invalid');assert.equal(n.issues.length,2);
  assert.doesNotMatch(api.bodyText(n),/hidden|omit|secret/);
});
test('changed files fail closed and excluded images are never read',async()=>{
  const n=api.parseNote(app,note,raw);
  n.images[0].mtime=0;
  const run=()=>api.prepare(app,n,false,new AbortController().signal,()=>{});
  await assert.rejects(run,/已变化/);n.images.forEach(i=>i.enabled=false);
  assert.deepEqual((await run()).pictures,[]);
});
const bundle={text:'资料',pictures:[{number:2,url:'data:image/png;base64,YWJj'}]};
test('responses and chat payloads carry one image per request and preserve question order',()=>{
  for(const proto of ['responses','chat']){
    const p=api.payload({api:proto,model:'test'},bundle,[{role:'user',content:'第一问'},{role:'assistant',content:'第一答'}],'追问');
    const turns=p.input||p.messages.slice(1);
    assert.equal(turns[2].content,'追问');assert.equal(turns[1].content,'第一答');
    assert.equal(turns[0].content[2].type,proto==='responses'?'input_image':'image_url');
    assert.equal(JSON.stringify(p).split('base64').length,2);
  }
});
test('endpoint validation and key separation',()=>{
  assert.equal(api.endpoint('https://example.org/v1/chat/completions/'),'https://example.org/v1');
  assert.notEqual(api.secretId('https://a.test/v1'),api.secretId('https://b.test/v1'));
  for(const url of ['http://example.com','https://a:b@host','file:///a','https://test.com/?key=abc'])assert.throws(()=>api.endpoint(url));
});
test('export writes numbered files locally',async t=>{
  const dir=await api.exportFiles(bundle,'问题');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  assert.deepEqual(fs.readdirSync(dir).sort(),['00-note.txt','Fig-02.png']);
  assert.match(fs.readFileSync(path.join(dir,'00-note.txt'),'utf8'),/问题[\s\S]*资料/);
  assert.equal(fs.readFileSync(path.join(dir,'Fig-02.png'),'utf8'),'abc');
});
async function server(t,handler){
  const srv=http.createServer(handler);
  await new Promise(ok=>srv.listen(0,'127.0.0.1',ok));
  t.after(()=>{srv.closeAllConnections();srv.close();});
  return 'http://127.0.0.1:'+srv.address().port+'/v1';
}
test('loopback transport, SSE split across chunks, JSON fallback, list and failures',async t=>{
  const base=await server(t,(req,res)=>{
    if(req.url==='/v1/models')return res.end('{"data":[{"id":"model-a"}]}');
    if(req.headers.authorization==='Bearer fail'){res.statusCode=401;return res.end('{"error":{"message":"bad key"}}');}
    if(req.headers.authorization==='Bearer json')return res.end('{"choices":[{"message":{"content":"普通"}}]}');
    res.setHeader('Content-Type','text/event-stream');
    if(req.url==='/v1/responses'){
      res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"图');
      return setImmediate(()=>res.end('一"}\n\ndata: {"type":"response.completed"}\n\n'));
    }
    res.write('data: {"choices":[{"delta":{"content":"图二"}}]}\r\n\r\n');
    res.end(req.headers.authorization==='Bearer cut'?'':'data: [DONE]\n\n');
  });
  const run=(apiName,key='',body={})=>api.request({base,api:apiName},key,body,new AbortController().signal,()=>{});
  assert.deepEqual(await run('chat','',null),['model-a']);
  assert.equal(await run('responses'),'图一');assert.equal(await run('chat'),'图二');
  assert.equal(await run('chat','json'),'普通');await assert.rejects(run('chat','fail'),/401/);
  await assert.rejects(run('chat','cut'),/中断/);
});
test('stopping an outstanding request',async t=>{
  const ctrl=new AbortController();
  const base=await server(t,()=>ctrl.abort());
  await assert.rejects(api.request({base,api:'chat'},'',{},ctrl.signal,()=>{}),{name:'AbortError'});
});
class NodeStub{
  constructor(){this.children=[];this.classList={add(){}};this.ownerDocument={createElement:()=>new NodeStub()};this.value='';this.style={};}
  appendChild(v){this.children.push(v);}
  replaceChildren(){this.children=[];}
  setAttribute(name,value){this[name]=value;}
  get firstElementChild(){return this.children.at(0);}
  get lastElementChild(){return this.children.at(-1);}
  focus(){}
}
test('sidebar captures current text after focus change and holds context on follow-up',async t=>{
  const calls=[];
  const base=await server(t,(req,res)=>{
    let data='';req.on('data',c=>data+=c);req.on('end',()=>{
      calls.push(JSON.parse(data));res.end('{"choices":[{"message":{"content":"收到"}}]}');
    });
  });
  const plugin=new api.MarginChat();
  const view=new stub.MarkdownView();view.file=note;view.getViewData=()=>raw;
  plugin.app={...app,secretStorage:{getSecret(){return null;}},workspace:{
    getActiveViewOfType:()=>null,getActiveFile:()=>note,getLeavesOfType:()=>[{view}]}};
  plugin.settings={provider:'custom',profiles:{custom:{base,model:'vision',api:'chat'}}};
  const panel=new api.Panel({app:plugin.app,root:new NodeStub()},plugin);
  await panel.onOpen();assert.equal(panel.note.images.length,2);
  panel.note.images.forEach(i=>i.enabled=false);
  panel.input.value='提问';await panel.execute(false);
  view.getViewData=()=>'其他笔记';
  panel.input.value='追问';await panel.execute(false);
  assert.equal(calls.length,2);assert.equal(panel.history.length,4);
  assert.doesNotMatch(JSON.stringify(calls[1]),/其他笔记/);
  assert.match(JSON.stringify(calls[1]),/未附/);
  await panel.onClose();assert.equal(panel.bundle,null);
});
test('local image pipeline scales, numbers and releases bitmap resources',async t=>{
  const restore=(name,value)=>{const old=global[name];global[name]=value;t.after(()=>{if(old===undefined)delete global[name];else global[name]=old;});};
  const labels=[],sizes=[];let closed=0;
  restore('createImageBitmap',async()=>({width:4096,height:2048,close(){closed++;}}));
  restore('document',{createElement(){return {
    getContext(){return {fillRect(){},fillText(text){labels.push(text);},drawImage(){}};},
    toDataURL(mime){sizes.push([this.width,this.height]);return 'data:'+mime+';base64,YWJj';}
  };}});
  const vault={...app.vault,readBinary:async()=>new ArrayBuffer(5)};
  const n=api.parseNote(app,note,raw);
  const run=web=>api.prepare({...app,vault},n,web,new AbortController().signal,()=>{});
  const original=await run(false);
  assert.equal(original.pictures.length,2);
  assert.deepEqual(labels,[]);assert.deepEqual(sizes[0],[2048,1024]);
  n.images[0].enabled=false;
  const exported=await run(true);
  assert.equal(exported.pictures[0].number,2);assert.deepEqual(labels,['FIG. 02']);
  assert.deepEqual(sizes[2],[2048,1068]);assert.equal(closed,3);
});
test('an HTTP redirect does not forward the authorization header',async t=>{
  let hits=0;
  const target=await server(t,(_req,res)=>{hits++;res.end();});
  const base=await server(t,(_req,res)=>{res.writeHead(307,{Location:target});res.end();});
  await assert.rejects(api.request({base,api:'chat'},'unit-test',{},new AbortController().signal,()=>{}),/307/);
  assert.equal(hits,0);
});

test('mixed remote embeds preserve signed queries, alt text and stable numbering',()=>{
  const n=api.parseNote(app,note,'![图解](https://media.example/image?sig=A%2FB%3D&format=jpg&name=large) '+
    '![[截图 1.png]] <img data-src="//cdn.example/path?a=1&amp;b=2" alt="页面图"> '+
    '![[https://cdn.example/path?a=1&b=2|200]] ![图解](https://media.example/image?sig=A%2FB%3D&format=jpg&name=large#v2)');
  assert.equal(n.images.length,3);assert.deepEqual(n.issues,[]);
  assert.equal(n.images[0].remote,'https://media.example/image?sig=A%2FB%3D&format=jpg&name=large');
  assert.equal(n.images[2].remote,'https://cdn.example/path?a=1&b=2');
  assert.equal(api.bodyText(n),'# 样本\n\n【图 1 · 图解】 【图 2】 【图 3 · 页面图】 【图 3】 【图 1 · 图解】');
});
test('remote image rules apply to IP literals, DNS answers and redirect targets',async t=>{
  for(const s of ['http://127.1/','http://[::1]/','http://[::ffff:7f00:1]/','file:///tmp/a.png','http://192.168.1.2','http://169.254.169.254','https://user:pass@site.example/img','https://localhost./']){
    assert.throws(()=>api.imageURL(s));
  }
  assert.throws(()=>api.imageURL('http://cdn.example/img',new URL('https://cdn.example/image')));
  const dns=require('node:dns');
  t.mock.method(dns,'lookup',(_host,_options,cb)=>cb(null,[{address:'10.0.0.2',family:4},{address:'1.1.1.1',family:4}]));
  const list=await new Promise((ok,fail)=>api.imageLookup('cdn.example',{all:true},(e,a)=>e?fail(e):ok(a)));
  assert.deepEqual(list,[{address:'1.1.1.1',family:4}]);
});
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
// Only the test transport remaps the fake CDN to a local HTTP fixture.
async function imageFixture(t,handler){
  const calls=[];
  const base=await server(t,(req,res)=>{calls.push(req.url);handler(req,res);});
  const get=http.get;
  const intercept=(url,options,cb)=>{
    assert.equal(options.lookup,api.imageLookup);assert.equal(options.agent,false);
    assert.deepEqual(Object.keys(options.headers).sort(),['Accept','User-Agent']);
    const testUrl=new URL(base);testUrl.pathname=url.pathname;testUrl.search=url.search;
    return get(testUrl,{signal:options.signal,headers:options.headers,agent:false},cb);
  };
  t.mock.method(http,'get',intercept);t.mock.method(require('https'),'get',intercept);
  return calls;
}
function canvasStub(t){
  const saved=[global.document,global.createImageBitmap];
  global.document={createElement:()=>({
    getContext:()=>({fillRect(){},fillText(){},drawImage(){}}),
    toDataURL:()=>'data:image/png;base64,'+png.toString('base64')
  })};
  global.createImageBitmap=async blob=>{
    assert.equal(blob.type,'image/png');assert.deepEqual(Buffer.from(await blob.arrayBuffer()),png);
    return {width:1,height:1,close(){}};
  };
  t.after(()=>{[global.document,global.createImageBitmap]=saved;});
}
const processNote=(n,web=false)=>api.prepare(app,n,web,new AbortController().signal,()=>{});
test('seven external images export and send in order, one request per source per snapshot',async t=>{
  canvasStub(t);
  const calls=await imageFixture(t,(req,res)=>{
    if(req.url==='/img/2'){res.writeHead(302,{Location:'/image?format=png&sig=a%2Bb'});return res.end();}
    setTimeout(()=>res.end(png),req.url==='/img/1'?35:0);
  });
  const input=Array.from({length:7},(_,i)=>'![](https://cdn.example/img/'+(i+1)+')').join(' ');
  const n=api.parseNote(app,note,input);
  assert.equal(calls.length,0);
  const archive=await processNote(n,true);
  assert.deepEqual(archive.pictures.map(p=>p.number),[1,2,3,4,5,6,7]);
  const dir=await api.exportFiles(archive,'');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  assert.equal(fs.readdirSync(dir).length,8);
  assert.equal(fs.readFileSync(path.join(dir,'Fig-07.png')).compare(png),0);
  const chat=await processNote(n);
  for(const apiName of ['responses','chat']){
    const body=JSON.stringify(api.payload({model:'vision',api:apiName},chat,[],'分析'));
    assert.equal(body.match(/data:image\/png;base64/g).length,7);
    assert.doesNotMatch(body,/cdn\.example|已跳过/);
  }
  assert.equal(calls.length,8);assert.ok(calls.includes('/image?format=png&sig=a%2Bb'));
});
test('partial failure blocks submission, preserves successful files, retry fetches only the failed image',async t=>{
  canvasStub(t);let first=true;
  const calls=await imageFixture(t,(req,res)=>{
    if(req.url==='/2'&&first){first=false;res.writeHead(403);return res.end();}
    res.end(png);
  });
  const n=api.parseNote(app,note,'![](https://cdn.example/1) ![](https://cdn.example/2) ![](https://cdn.example/3)');
  n.images[2].enabled=false;
  await assert.rejects(processNote(n),/图 2.*403/);
  assert.ok(n.images[0].cached);assert.match(n.images[1].error,/403/);
  const result=await processNote(n,true);
  assert.deepEqual(result.pictures.map(x=>x.number),[1,2]);assert.equal(n.images[1].error,'');
  assert.deepEqual(calls.sort(),['/1','/2','/2']);
});
test('rejects HTML responses, oversized files and unsafe redirects',async t=>{
  const calls=await imageFixture(t,(req,res)=>{
    if(req.url==='/html')return res.end('<html>Sign in</html>');
    if(req.url==='/size')res.writeHead(200,{'Content-Length':'60000000'});
    else res.writeHead(302,{'Location':'http://127.0.0.1/hidden'});
    res.end();
  });
  const down=key=>api.downloadImage('https://cdn.example/'+key,new AbortController().signal);
  await assert.rejects(down('html'),/有效图片/);
  await assert.rejects(down('size'),/40 MiB/);
  await assert.rejects(down('hop'),/内网/);
  assert.equal(calls.length,3);
});
test('a manually selected image can replace a protected link or file URI without remote access',async t=>{
  canvasStub(t);
  const n=api.parseNote(app,note,'![](file:///folder/private.png) ![](https://cdn.example/protected)');
  for(const item of n.images)item.replacement=new Blob([png],{type:'image/png'});
  const result=await processNote(n);
  assert.equal(result.pictures.length,2);assert.doesNotMatch(result.text,/private|protected/);
});

test('sidebar sends seven actual image parts on first turn and follow-up via both protocols',async t=>{
  canvasStub(t);
  const calls=await imageFixture(t,(_req,res)=>res.end(png));
  const wire=[];
  const base=await server(t,(req,res)=>{
    let raw='';
    req.on('data',chunk=>raw+=chunk);
    req.on('end',()=>{
      wire.push({path:req.url,body:JSON.parse(raw)});
      res.setHeader('Content-Type','application/json');
      res.end(req.url.endsWith('/responses')?'{"output_text":"已收到"}':'{"choices":[{"message":{"content":"已收到"}}]}');
    });
  });
  const plugin=new api.MarginChat(),view=new stub.MarkdownView();
  view.file=note;view.getViewData=()=>Array.from({length:7},(_,i)=>
    '![](https://media.example/img?id='+i+'&signature=SECRET%2B)').join(' ');
  plugin.app={...app,secretStorage:{getSecret(){return 'unit-test-model-key';}},workspace:{
    getActiveViewOfType:()=>view,getActiveFile:()=>note,getLeavesOfType:()=>[{view}]}};
  for(const mode of ['responses','chat']){
    plugin.settings={provider:'custom',profiles:{custom:{base,model:'vision',api:mode}}};
    const panel=new api.Panel({app:plugin.app,root:new NodeStub()},plugin);
    await panel.onOpen();
    assert.equal(calls.length,mode==='responses'?0:7);
    for(const question of ['逐图讲解','图 4 的结论是什么？']){
      panel.input.value=question;
      await panel.execute(false);
      assert.equal(calls.length,7);
      assert.equal(panel.log.children.at(-2).lastElementChild.title,'附图 7 张');
      const req=wire.at(-1);
      const resp=mode==='responses';
      assert.equal(req.path,resp?'/v1/responses':'/v1/chat/completions');
      assert.doesNotMatch(JSON.stringify(req.body),/media\.example|signature=|SECRET/);
      const turns=resp?req.body.input:req.body.messages.slice(1);
      assert.equal(turns.length,question==='逐图讲解'?1:3);
      assert.ok(JSON.stringify(turns.at(-1)).includes(question));
      const parts=turns[0].content;
      const pictures=parts.filter(p=>p.type===(resp?'input_image':'image_url'));
      assert.equal(pictures.length,7);
      pictures.forEach((p,i)=>{
        assert.equal(parts[parts.indexOf(p)-1].text,'图 '+(i+1));
        const value=resp?p.image_url:p.image_url.url;
        assert.equal(value,'data:image/png;base64,'+png.toString('base64'));
      });
    }
    await panel.onClose();
  }
  assert.equal(wire.length,4);
});

function noteHost(images=[],match=async()=>undefined,source=note.path){
  const view={file:{path:source},contentEl:{
    ownerDocument:{defaultView:{caches:{match}}},querySelectorAll:()=>images
  }};
  return {...app,workspace:{getLeavesOfType:()=>[{view}]}};
}
const displayed=src=>({complete:true,src,currentSrc:src,naturalWidth:1600,naturalHeight:900,width:80,height:45});
const makeNote=(host,urls)=>api.parseNote(host,note,urls.map(url=>'![]('+url+')').join(' '));
const getPictures=(host,n,web=false,signal=new AbortController().signal)=>api.prepare(host,n,web,signal,()=>{});
test('readable current note wins over memory; displayed and Cache Storage hits make zero network calls',async t=>{
  canvasStub(t);
  const calls=await imageFixture(t,(_req,res)=>res.end(png));
  const urls=Array.from({length:7},(_,i)=>'https://cdn.example/view?q='+i);
  const lookups=[];
  const host=noteHost(urls.slice(0,4).map(displayed),async key=>{lookups.push(key);return new Response(png);});
  const n=makeNote(host,urls);
  api.rememberImage(api.imageSession(host),urls[0],'unusable-old-content');
  const preview=await api.loadPictures(host,n,false,new AbortController().signal,()=>{},true);
  assert.deepEqual(preview.failures,[]);
  assert.deepEqual(lookups,urls.slice(4));
  assert.deepEqual(n.images.map(i=>i.origin),[...Array(4).fill('笔记已显示'),...Array(3).fill('应用缓存')]);
  const exported=await getPictures(host,n,true);
  const chat=await getPictures(host,n);
  assert.equal(exported.pictures.length,7);assert.equal(chat.pictures.length,7);
  assert.equal(api.imageSummary(n),'复用 7 · 下载 0');
  assert.equal(calls.length,0);
});
test('tainted canvas tries application cache, then downloads only the missing image',async t=>{
  canvasStub(t);
  const calls=await imageFixture(t,(_req,res)=>res.end(png));
  const create=global.document.createElement;
  global.document.createElement=()=>{
    const c=create();const ctx=c.getContext();let tainted=false;
    ctx.drawImage=img=>{tainted=!!img.currentSrc;};
    c.getContext=()=>ctx;
    const read=c.toDataURL;
    c.toDataURL=()=>{if(tainted)throw new DOMException('blocked','SecurityError');return read();};
    return c;
  };
  const urls=['https://cdn.example/visible','https://cdn.example/missing'];
  const host=noteHost(urls.map(displayed),async k=>k===urls[0]?new Response(png):new Response('invalid'));
  const n=makeNote(host,urls);
  await getPictures(host,n);
  assert.deepEqual(calls,['/missing']);
  assert.equal(n.images[0].origin,'应用缓存');assert.equal(n.images[1].origin,'联网下载');
  assert.equal(api.imageSummary(n),'复用 1 · 下载 1');
});
test('only-cache misses do not make requests; cancelled or hidden images are not loaded',async t=>{
  canvasStub(t);
  const calls=await imageFixture(t,(_req,res)=>res.end(png));
  const urls=['https://cdn.example/photo?token=a','https://cdn.example/photo?token=b'];
  const host=noteHost([displayed(urls[0]),{...displayed(urls[1]),complete:false}]);
  const n=makeNote(host,urls);n.cacheOnly=true;
  await assert.rejects(getPictures(host,n),/图 2.*仅用缓存/);
  assert.equal(calls.length,0);
  n.images[1].enabled=false;
  assert.equal((await getPictures(host,n,true)).pictures.length,1);
  n.images[1].enabled=true;n.cacheOnly=false;
  await getPictures(host,n);assert.deepEqual(calls,['/photo?token=b']);
  const unrelated=noteHost([displayed(urls[0])],undefined,'another.md');
  const u=makeNote(unrelated,[urls[0]]);u.cacheOnly=true;
  await assert.rejects(getPictures(unrelated,u),/仅用缓存/);
  assert.equal(calls.length,1);
});
test('session cache separates query strings, app instances, replacements and fresh numbering',async t=>{
  canvasStub(t);
  const calls=await imageFixture(t,(_req,res)=>res.end(png));
  const host=noteHost(),other=noteHost();
  const urls=['https://cdn.example/img?sig=A','https://cdn.example/img?sig=B'];
  const initial=makeNote(host,urls);
  initial.images[1].replacement=new Blob([png],{type:'image/png'});
  initial.images[1].substituted=true;
  await getPictures(host,initial);
  const reversed=makeNote(host,[...urls].reverse());
  const out=await getPictures(host,reversed,true);
  assert.equal(reversed.images[1].origin,'会话缓存');assert.equal(out.pictures[1].number,2);
  assert.deepEqual(calls,['/img?sig=A','/img?sig=B']);
  const copy=makeNote(other,urls);copy.cacheOnly=true;
  await assert.rejects(getPictures(other,copy),/仅用缓存/);
  const state=api.imageSession(host);
  state.images.get(urls[0]).expires=Date.now()-1;
  assert.equal(api.sessionImage(state,urls[0]),undefined);
  for(let i=0;i<150;i++)api.rememberImage(state,'key'+i,'data');
  assert.equal(state.images.size,128);assert.equal(state.bytes,128*4);
});
test('overlapping preview and export share an image request, cancellation is per caller',async t=>{
  canvasStub(t);
  let finish,started;
  const pending=new Promise(ok=>started=ok);
  const calls=await imageFixture(t,(_req,res)=>{finish=()=>res.end(png);started();});
  const host=noteHost(),urls=['https://cdn.example/shared'];
  const ctrl=new AbortController();
  const preview=getPictures(host,makeNote(host,urls),false,ctrl.signal);
  const exported=getPictures(host,makeNote(host,urls),true);
  await pending;
  ctrl.abort();finish();
  await assert.rejects(preview,{name:'AbortError'});
  assert.equal((await exported).pictures.length,1);
  assert.deepEqual(calls,['/shared']);
  assert.equal(api.imageSession(host).pending.size,0);
});

test('waits for an already loading visible image without initiating another load',async t=>{
  canvasStub(t);
  const calls=await imageFixture(t,(_req,res)=>res.end(png));
  const key='https://cdn.example/slow';
  const img=Object.assign(new EventTarget(),displayed(key),{complete:false,isConnected:true,getClientRects:()=>[{}]});
  const host=noteHost([img]),n=makeNote(host,[key]);
  const pending=getPictures(host,n);
  setImmediate(()=>{img.complete=true;img.dispatchEvent(new Event('load'));});
  assert.equal((await pending).pictures.length,1);
  assert.equal(n.images[0].origin,'笔记已显示');
  assert.equal(calls.length,0);
});
