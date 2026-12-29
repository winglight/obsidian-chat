'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),http=require('node:http'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
// Inject a window only in the loopback tests. Production never selects Node fetch.
const testWindow={fetch:globalThis.fetch};
let imageTransport;
const stub={requestUrl:params=>imageTransport(params),Plugin:class {}, ItemView:class{constructor(leaf){this.app=leaf.app; this.contentEl=leaf.root;}},
  PluginSettingTab:class{},Modal:class{},MarkdownView:class{},setIcon(){},Notice:class{}};
const api=new Function('require','module','window',source+
  '\nreturn {MarginChat,Panel,parseNote,bodyText,payload,endpoint,secretId,request,clipText,copyBundle,writeClip,sheetPNG,messageMarkdown,prepare,profile,imageURL,publicAddress,downloadImage,Preview,loadPictures,imageSession,sessionImage,rememberImage,imageSummary,imageReport};')
  (id=>id==='obsidian'?stub:require(id),{},testWindow);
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
    assert.equal(turns[2].content.at(-1).text,'用户提问\n追问');assert.equal(turns[1].content,'第一答');
    assert.equal(turns[2].content[2].type,proto==='responses'?'input_image':'image_url');
    assert.equal(JSON.stringify(p).split('base64').length,2);
  }
});
test('endpoint validation and key separation',()=>{
  assert.equal(api.endpoint('https://example.org/v1/chat/completions/'),'https://example.org/v1');
  assert.notEqual(api.secretId('https://a.test/v1'),api.secretId('https://b.test/v1'));
  for(const url of ['http://example.com','https://a:b@host','file:///a','https://test.com/?key=abc'])assert.throws(()=>api.endpoint(url));
});
test('clipboard text contains question and note but never contains image data or files',()=>{
  const text=api.clipText(bundle,'问题');
  assert.match(text,/问题[\s\S]*资料/);assert.doesNotMatch(text,/base64/);
  assert.doesNotMatch(source,/mkdtemp|writeFile|exportFiles|\.tmpdir\(/);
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
  addEventListener(type,fn){this['listener'+type]=fn;}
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
  assert.doesNotMatch(JSON.stringify(calls[1]),/图 1 · 未附|样本/);assert.match(JSON.stringify(calls[1]),/提问.*收到.*追问/);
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
  assert.equal(exported.pictures[0].number,2);assert.deepEqual(labels,[]);
  assert.deepEqual(sizes[2],[2048,1024]);assert.equal(closed,3);
});
test('an HTTP redirect does not forward the authorization header',async t=>{
  let hits=0;
  const target=await server(t,(_req,res)=>{hits++;res.end();});
  const base=await server(t,(_req,res)=>{res.writeHead(307,{Location:target});res.end();});
  await assert.rejects(api.request({base,api:'chat'},'unit-test',{},new AbortController().signal,()=>{}),/跳转/);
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
test('remote image rules apply to IP literals, hostnames and exposed redirect targets',async t=>{
  for(const s of ['http://127.1/','http://[::1]/','http://[::ffff:7f00:1]/','file:///tmp/a.png','http://192.168.1.2','http://169.254.169.254','https://user:pass@site.example/img','https://localhost./']){
    assert.throws(()=>api.imageURL(s));
  }
  assert.throws(()=>api.imageURL('http://cdn.example/img',new URL('https://cdn.example/image')));
  assert.throws(()=>api.imageURL('https://router.internal/image'));
  assert.throws(()=>api.imageURL('https://printer.local/image'));
});
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
// Only the test transport remaps the fake CDN to a local HTTP fixture.
async function imageFixture(t,handler){
  const calls=[];
  const base=await server(t,(req,res)=>{calls.push(req.url);handler(req,res);});
  imageTransport=async param=>{
    assert.deepEqual(Object.keys(param).sort(),['method','throw','url']);
    assert.equal(param.method,'GET');assert.equal(param.throw,false);
    const url=new URL(param.url);
    const testUrl=new URL(base);testUrl.pathname=url.pathname;testUrl.search=url.search;
    const res=await fetch(testUrl,{redirect:'manual'});
    const headers=Object.fromEntries(res.headers);
    if(Number(headers['content-length'])>40*1024*1024){
      await res.body.cancel();
      return {headers,status:res.status};
    }
    return {headers,status:res.status,arrayBuffer:await res.arrayBuffer()};
  };
  t.after(()=>{imageTransport=undefined;});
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
test('seven external images copy and send in order, one request per source per snapshot',async t=>{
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
  assert.match(api.clipText(archive,''),/图 7/);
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

test('seven images only on first turn and explicit reattachment via both protocols',async t=>{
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
    for(const [i,question] of ['逐图讲解','图 4 的结论是什么？','重看原图','只追问'].entries()){
      assert.equal(panel.attachmentBar.hidden,false);
      assert.equal(panel.reattachBtn.disabled,i===0);
      if(i===2){
        await panel.reattachBtn.onclick();
        assert.equal(panel.reattach,true);
        assert.equal(panel.reattachBtn['aria-pressed'],'true');
      }
      panel.input.value=question;
      await panel.execute(false);
      assert.equal(calls.length,7);
      assert.equal(panel.reattach,false);
      assert.equal(panel.reattachBtn.disabled,false);
      assert.equal(panel.reattachBtn['aria-pressed'],'false');
      assert.equal(panel.reattachBtn.lastElementChild.textContent,'本轮附原文和图片');
      const attached=panel.log.children.at(-2).lastElementChild.title==='附图 7 张';
      assert.equal(attached,i%2===0);
      const req=wire.at(-1);
      const resp=mode==='responses';
      assert.equal(req.path,resp?'/v1/responses':'/v1/chat/completions');
      assert.doesNotMatch(JSON.stringify(req.body),/media\.example|signature=|SECRET/);
      const turns=resp?req.body.input:req.body.messages.slice(1);
      assert.equal(turns.length,i*2+1);
      assert.ok(JSON.stringify(turns.at(-1)).includes(question));
      if(i%2){
        assert.doesNotMatch(JSON.stringify(req.body),/data:image|样本|图 7/);continue;
      }
      const parts=turns.at(-1).content;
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
  assert.equal(wire.length,8);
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
  assert.equal(api.imageSummary(n),'复用 7 · 原生请求 0');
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
  assert.equal(n.images[0].origin,'应用缓存');assert.equal(n.images[1].origin,'Obsidian 请求');
  assert.equal(api.imageSummary(n),'复用 1 · 原生请求 1');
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

function nativeApi(requestUrl){
  return new Function('require','module','window',source+
    '\nreturn {Panel,MarginChat,prepare,loadPictures,imageSummary,withDeadline};')
    (id=>id==='obsidian'?{...stub,requestUrl}:require(id),{},testWindow);
}
const mediaUrls=Array.from({length:8},(_,i)=>'https://pbs.twimg.com/media/chart'+i+'?format=png&name=large');
function clippedHost(t,urls,fetch){
  canvasStub(t);
  const make=global.document.createElement;
  global.document.createElement=()=>{
    const c=make(),ctx=c.getContext();
    ctx.getImageData=()=>{throw new DOMException('cross origin','SecurityError');};
    c.getContext=()=>ctx;
    return c;
  };
  const host=noteHost(urls.map(displayed)),win=host.workspace.getLeavesOfType()[0].view.contentEl.ownerDocument.defaultView;
  win.fetch=fetch;
  return {host,win};
}
test('all image hosts default to native requests after cache miss, progress follows completions',async t=>{
  const urls=mediaUrls.map((url,i)=>i%2?url:url.replace('pbs.twimg.com','other.example'));
  let browsers=0;
  const seen=[],events=[],complete=[];
  const {host}=clippedHost(t,urls,async()=>{browsers++;throw Error();});
  const x=nativeApi(async param=>{
    assert.deepEqual(param,{method:'GET',url:param.url,throw:false});
    seen.push(param.url);
    if(param.url===urls[0])await new Promise(ok=>setTimeout(ok,20));
    return {status:200,arrayBuffer:png};
  });
  const n=makeNote(host,urls);
  const b=await x.prepare(host,n,false,new AbortController().signal,s=>events.push(s),
    i=>complete.push({i,ready:n.images.filter(x=>x.cached).length}));
  assert.equal(b.pictures.length,8);
  assert.deepEqual(b.pictures.map(x=>x.number),[1,2,3,4,5,6,7,8]);
  assert.ok(n.images.every(i=>i.trace.includes('跨域限制，无法读取画面')&&i.origin==='Obsidian 请求'));
  assert.deepEqual(seen.sort(),urls.slice().sort());
  assert.equal(api.imageSummary(n),'复用 0 · 原生请求 8');
  assert.ok(events[0].startsWith('就绪 0/8'));assert.equal(events.at(-1),'就绪 8/8');
  assert.equal(complete.length,8);assert.ok(complete.every((x,i)=>x.ready>=i+1));
  assert.ok(Array.from({length:8},(_,i)=>events.some(s=>s.startsWith('就绪 '+(i+1)+'/8'))).every(Boolean));
  assert.notEqual(complete[0].i,0);
  assert.equal((await getPictures(host,n,true)).pictures.length,8);
  assert.equal(seen.length,8);assert.equal(browsers,0);
});
test('unreadable canvas uses Obsidian requestUrl for all eight images; no Node direct, only first turn includes all eight',async t=>{
  const direct=await imageFixture(t,(_,res)=>res.end(png));
  const {host}=clippedHost(t,mediaUrls,async()=>{throw new TypeError('Failed to fetch');});
  const native=[],sent=[];
  let release;
  const gate=new Promise(ok=>release=ok);
  const x=nativeApi(async param=>{
    native.push(param.url);assert.deepEqual(Object.keys(param).sort(),['method','throw','url']);
    if(param.url===mediaUrls[7])await gate;
    return {status:200,arrayBuffer:Uint8Array.from(png).buffer};
  });
  const base=await server(t,(req,res)=>{
    let raw='';req.on('data',c=>raw+=c);
    req.on('end',()=>{sent.push(JSON.parse(raw));res.end('{"output_text":"测试回答"}');});
  });
  const plugin=new x.MarginChat();
  plugin.app=host;host.secretStorage={getSecret(){return 'test-key';}};
  plugin.capture=()=>makeNote(host,mediaUrls);
  plugin.settings={provider:'custom',profiles:{custom:{base,model:'test',api:'responses'}}};
  const panel=new x.Panel({app:host,root:new NodeStub()},plugin);
  await panel.onOpen();
  panel.input.value='说明图片';
  const run=panel.execute(false);
  try{
    for(let i=0;i<100&&!panel.summary.textContent.includes('7/8');i++)await new Promise(ok=>setTimeout(ok,2));
    assert.match(panel.summary.textContent,/7\/8/);
    assert.match(panel.status.textContent,/就绪 7\/8.*Obsidian 请求/);
    assert.equal(panel.tiles[0].children[0].src,'data:image/png;base64,'+png.toString('base64'));
    assert.equal(sent.length,0);
  }finally{release();await run;}
  panel.input.value='追问第 8 张';await panel.execute(false);
  assert.equal(sent.length,2);
  assert.equal(sent[0].input[0].content.filter(p=>p.type==='input_image').length,8);
  assert.doesNotMatch(JSON.stringify(sent[1]),/input_image|base64|样本/);
  assert.equal(native.length,8);assert.equal(direct.length,0);
  assert.ok(panel.note.images.every(i=>i.origin==='Obsidian 请求'));
  await panel.onClose();
});
test('cache-only blocks both Chromium and native network access, incl. on a tainted image',async t=>{
  let tries=0;
  const {host}=clippedHost(t,mediaUrls,async()=>{tries++;return new Response(png);});
  const x=nativeApi(async()=>{tries++;return {status:200,arrayBuffer:png};});
  const n=makeNote(host,mediaUrls);n.cacheOnly=true;
  await assert.rejects(x.prepare(host,n,false,new AbortController().signal,()=>{}),/8 张.*仅用缓存/);
  assert.equal(tries,0);
});
test('failure of requestUrl is visible and does not trigger Node on pbs.twimg.com',async t=>{
  const direct=await imageFixture(t,(_,res)=>res.end(png));
  const {host}=clippedHost(t,mediaUrls,async()=>{throw Error('Failed to fetch');});
  const x=nativeApi(async()=>{throw Error('net::ERR_PROXY_CONNECTION_FAILED');});
  const n=makeNote(host,mediaUrls),events=[];
  await assert.rejects(x.prepare(host,n,false,new AbortController().signal,s=>events.push(s)),/8 张图未就绪.*Obsidian ERR_PROXY_CONNECTION_FAILED/);
  assert.equal(direct.length,0);assert.equal(events.at(-1),'就绪 0/8 · 失败 8');
  assert.ok(n.images.every(i=>!i.cached&&i.elapsed>=0));
});
test('native request is not counted as a cache hit; late response ignored after stop',async t=>{
  const direct=await imageFixture(t,(_,res)=>res.end(png));
  const {host}=clippedHost(t,mediaUrls,async()=>{throw Error();});
  let started,finish;
  const waiting=new Promise(ok=>started=ok);
  const x=nativeApi(({url})=>url===mediaUrls[0]?{status:200,arrayBuffer:png}:
    new Promise(done=>{finish=done;started();}));
  const ctrl=new AbortController(),n=makeNote(host,mediaUrls.slice(0,1));
  await x.prepare(host,n,false,ctrl.signal,()=>{});
  assert.equal(n.images[0].origin,'Obsidian 请求');
  assert.match(x.imageSummary(n),/复用 0.*原生请求 1/);
  const later=makeNote(host,[mediaUrls[1]]);
  const result=x.prepare(host,later,false,ctrl.signal,()=>{});
  await waiting;ctrl.abort();
  await assert.rejects(result,{name:'AbortError'});
  finish({status:200,arrayBuffer:png});await new Promise(ok=>setImmediate(ok));
  assert.ok(!later.images[0].cached);assert.equal(direct.length,0);
  await assert.rejects(x.withDeadline(new AbortController().signal,5,()=>new Promise(()=>{})),/超时/);
});

test('image diagnostics omit path, signed parameters, arbitrary error text and note contents',()=>{
  const n=makeNote(app,['https://pbs.twimg.com/media/PRIVATE?token=SECRET&format=png']);
  Object.assign(n.images[0],{error:'net::ERR_PROXY_CONNECTION_FAILED https://cdn.example/PRIVATE?token=SECRET',
    trace:['跨域限制，无法读取画面'],elapsed:120});
  const message=api.imageReport(n);
  assert.match(message,/图 1.*pbs\.twimg\.com.*跨域限制.*120 ms.*ERR_PROXY_CONNECTION_FAILED/);
  assert.doesNotMatch(message,/PRIVATE|SECRET|token|样本|test\.md|https:/);
});
test('asynchronous canvas encoding avoids synchronous conversion',async t=>{
  canvasStub(t);
  const create=global.document.createElement;
  global.document.createElement=()=>{
    const c=create();c.toBlob=(done,type)=>setImmediate(()=>done(new Blob([png],{type})));
    c.toDataURL=()=>{throw Error('unexpected sync encoding');};return c;
  };
  const url=mediaUrls[0],host=noteHost([displayed(url)]),n=makeNote(host,[url]);
  n.cacheOnly=true;
  const result=await getPictures(host,n,true);
  assert.equal(result.pictures[0].url,'data:image/png;base64,'+png.toString('base64'));
});

function modelFixture(remote,win){
  return new Function('require','module','window',source+
    '\nreturn {request,proxyReport,MarginChat,Panel,Config};')(id=>{
      if(id==='obsidian')return stub;
      if(id==='electron')return {};
      if(id==='@electron/remote'&&remote)return remote;
      if(['http','https','node:http','node:https','dns'].includes(id))assert.fail('unexpected direct client');
      return require(id);
    },{},win);
}
test('desktop session routes model list and both protocols through a loopback fixture; sidebar updates before EOF',async t=>{
  const calls=[],checks=[];
  let release;
  const proxy=await server(t,(req,res)=>{
    let body='';
    req.setEncoding('utf8');
    req.on('data',chunk=>body+=chunk);
    req.on('end',()=>{
      calls.push({target:req.url,method:req.method,auth:req.headers.authorization,body});
      if(req.method==='GET')return res.end('{"data":[{"id":"vision"}]}');
      const responses=req.url.endsWith('/responses');
      const delta=text=>'data: '+JSON.stringify(responses?{type:'response.output_text.delta',delta:text}:
        {choices:[{delta:{content:text}}]})+'\n\n';
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.write(delta('第一段'));
      release=()=>res.end(delta('第二段')+(responses?'data: {"type":"response.completed"}\n\n':'data: [DONE]\n\n'));
    });
  });
  const session={resolveProxy:async url=>{
    checks.push(url);
    return url.endsWith('/models')?'PROXY hidden.example:8888; DIRECT':'SOCKS5 hidden.example:1080';
  }};
  // Adapt Electron's event API to a controlled HTTP endpoint. No public network.
  const net={request(opts){
    assert.equal(opts.session,session);assert.equal(opts.redirect,'error');assert.equal(opts.useSessionCookies,false);
    const req=http.request(proxy,{method:opts.method,path:opts.url});
    return req;
  }};
  const x=modelFixture({net,getCurrentWebContents:()=>({session})});
  const base='https://provider.example/v1',cfg={base,model:'vision',api:'chat'};
  const report=await x.proxyReport(cfg);
  assert.match(report,/PROXY → DIRECT.*SOCKS5/);assert.doesNotMatch(report,/hidden|8888/);
  assert.deepEqual(checks,[base+'/models',base+'/chat/completions']);assert.equal(calls.length,0);
  assert.deepEqual(await x.request(cfg,'fixture-key',null,new AbortController().signal),['vision']);
  for(const api of ['chat','responses']){
    const plugin=new x.MarginChat();
    plugin.app={secretStorage:{getSecret:()=> 'fixture-key'}};
    plugin.capture=()=>null;
    plugin.settings={provider:'custom',profiles:{custom:{...cfg,api}}};
    const panel=new x.Panel({app:plugin.app,root:new NodeStub()},plugin);
    await panel.onOpen();
    panel.input.value='问题';release=null;
    const submitted=panel.execute(false);
    try{
      for(let i=0;i<200&&panel.status.textContent!=='回答中…';i++)await new Promise(ok=>setTimeout(ok,5));
      assert.equal(panel.log.lastElementChild.lastElementChild.lastElementChild.textContent,'第一段');
      assert.equal(panel.history.length,0);
      assert.ok(JSON.parse(calls.at(-1).body).stream);
    }finally{
      if(release)release();else panel.run?.abort();
      await submitted;
    }
    assert.equal(panel.history.at(-1).content,'第一段第二段');
    await panel.onClose();
  }
  assert.deepEqual(calls.map(c=>c.target),[base+'/models',base+'/chat/completions',base+'/responses']);
  assert.deepEqual(calls.map(c=>c.method),['GET','POST','POST']);
  assert.ok(calls.every(c=>c.auth==='Bearer fixture-key'));
});
test('Electron chunks can split UTF-8; abort and proxy errors never replay a POST',async()=>{
  const {EventEmitter}=require('node:events');
  let requests=0,aborts=0,fallback=0;
  const net={request(){
    requests++;
    const req=new EventEmitter();
    req.setHeader=()=>{};req.write=()=>{};req.abort=()=>aborts++;
    req.end=()=>queueMicrotask(()=>{
      if(requests===2)return req.emit('error',Error('ERR_PROXY_CONNECTION_FAILED'));
      const res=Object.assign(new EventEmitter(),{statusCode:200,headers:{'content-type':['text/event-stream']}});
      req.emit('response',res);
      const packet=Buffer.from('data: {"choices":[{"delta":{"content":"图片🌄"}}]}\n\n');
      for(const byte of packet)res.emit('data',Uint8Array.of(byte));
      res.emit('data',packet);res.emit('end');
    });
    return req;
  }};
  const x=modelFixture({net},{fetch:()=>{fallback++;throw Error();}});
  const ctrl=new AbortController(),updates=[];
  const ask=(signal,fn)=>x.request({base:'https://provider.example/v1',api:'chat'},'fake',{},signal,fn);
  await assert.rejects(ask(ctrl.signal,text=>{updates.push(text);ctrl.abort();}),{name:'AbortError'});
  assert.deepEqual(updates,['图片🌄']);assert.equal(aborts,1);
  await assert.rejects(ask(new AbortController().signal,()=>{}),/ERR_PROXY_CONNECTION_FAILED/);
  assert.equal(requests,2);assert.equal(fallback,0);
});
test('without remote access the window stream is used directly, and no Node fetch is selected',async()=>{
  const cfg={base:'https://provider.example/v1',api:'responses'};
  let finish;
  const win={fetch:async(url,options)=>{
    assert.equal(options.redirect,'error');assert.equal(options.credentials,'omit');
    assert.equal(url,cfg.base+'/responses');
    return new Response(new ReadableStream({start(c){
      c.enqueue(Buffer.from('data: {"type":"response.output_text.delta","delta":"已收到"}\n\n'));
      finish=()=>{c.enqueue(Buffer.from('data: {"type":"response.completed"}\n\n'));c.close();};
    }}),{headers:{'Content-Type':'text/event-stream'}});
  }};
  const x=modelFixture(null,win);
  assert.match(await x.proxyReport(cfg),/无法查询/);
  const updates=[];
  const result=await x.request(cfg,'fake',{},new AbortController().signal,text=>{updates.push(text);finish();});
  assert.deepEqual(updates,['已收到']);assert.equal(result,'已收到');
  await assert.rejects(modelFixture(null).request(cfg,'fake',{},new AbortController().signal,()=>{}),/系统网络接口/);
});
test('proxy button checks both current URLs, without credentials, model requests or exposing proxy details',async()=>{
  const checked=[];
  const session={resolveProxy:async url=>{
    checked.push(url);
    return url.endsWith('/models')?'DIRECT':'HTTPS gateway.invalid:8080';
  }};
  const x=modelFixture({getCurrentWebContents:()=>({session}),net:{request(){assert.fail('network call');}}});
  const base='https://provider.example/v1';
  const dialog=new x.Config({getKey:()=> 'private-key',settings:{provider:'custom',profiles:{custom:{base,api:'responses'}}}});
  dialog.titleEl=new NodeStub();dialog.contentEl=new NodeStub();
  dialog.onOpen();
  const buttons=dialog.contentEl.children.flatMap(node=>node.children);
  await buttons.find(node=>node.title==='检查代理').onclick();
  assert.deepEqual(checked,[base+'/models',base+'/responses']);
  const text=dialog.contentEl.children.map(n=>n.textContent).join(' ');
  assert.match(text,/模型列表 DIRECT.*对话 HTTPS/);assert.doesNotMatch(text,/private-key|gateway\.invalid|8080/);
  dialog.onClose();
});

test('stateless context is limited, server retention requires opt-in and only sends the new question',()=>{
  const cfg={api:'responses',model:'vision'};
  const turns=Array.from({length:20},(_,i)=>({role:i%2?'assistant':'user',content:'轮次'+i}));
  const empty={text:'',pictures:[]};
  const local=api.payload(cfg,empty,turns,'再问','resp_unused');
  assert.equal(local.store,false);assert.equal(local.input.length,17);
  assert.equal(local.input[0].content,'轮次4');
  assert.ok(!local.previous_response_id);
  const remote=api.payload({...cfg,continueOnServer:true},empty,turns,'再问','resp_user');
  assert.deepEqual(remote.input,[{role:'user',content:'再问'}]);
  assert.equal(remote.previous_response_id,'resp_user');assert.equal(remote.store,true);
  assert.equal(api.profile({provider:'openai',profiles:{}}).continueOnServer,false);
});
test('opt-in Responses sidebar chains SSE and JSON IDs and forgets them on reset',async t=>{
  const bodies=[];
  const base=await server(t,(req,res)=>{
    let raw='';req.on('data',c=>raw+=c);req.on('end',()=>{
      bodies.push(JSON.parse(raw));
      if(bodies.length===1){
        res.setHeader('Content-Type','text/event-stream');
        res.end('data: {"type":"response.created","response":{"id":"resp_sse"}}\n\ndata: {"type":"response.output_text.delta","delta":"第一答"}\n\ndata: {"type":"response.completed"}\n\n');
      }else res.end('{"id":"resp_json","output_text":"续答"}');
    });
  });
  const plugin=new api.MarginChat();
  plugin.app={secretStorage:{getSecret:()=>''}};plugin.capture=()=>api.parseNote(app,note,'独有原文');
  plugin.settings={provider:'custom',profiles:{custom:{base,model:'vision',api:'responses',continueOnServer:true}}};
  const panel=new api.Panel({app:plugin.app,root:new NodeStub()},plugin);
  await panel.onOpen();
  for(const question of ['第一问','第二问','第三问']){
    panel.input.value=question;await panel.execute(false);
  }
  assert.equal(bodies[0].store,true);assert.match(JSON.stringify(bodies[0]),/独有原文/);
  assert.equal(bodies[1].previous_response_id,'resp_sse');assert.equal(bodies[2].previous_response_id,'resp_json');
  assert.deepEqual(bodies[1].input,[{role:'user',content:'第二问'}]);
  panel.reset(plugin.capture());panel.input.value='新会话';await panel.execute(false);
  assert.equal(bodies[3].previous_response_id,undefined);
  await panel.onClose();
});
test('markdown preserves tables and Mermaid, adapts math, and keeps plugin code inert',()=>{
  const input=['**粗体**','|a|b|','|---|---|','|1|2|','\\(R^2\\)','\\[x+y\\]',
    '~~~mermaid','graph LR','A --> B','~~~','~~~dataviewjs','alert(1)','~~~',
    '![tracking](https://cdn.example/pixel)','<img src="url">'].join('\n');
  const result=api.messageMarkdown(input);
  assert.match(result,/\*\*粗体\*\*\n\|a\|b\|/);assert.match(result,/\$R\^2\$\n\$\$x\+y\$\$/);
  assert.match(result,/~~~mermaid\ngraph LR\nA --> B/);assert.doesNotMatch(result,/dataviewjs|<img/);
  assert.match(result,/\\!\[tracking/);
  assert.doesNotMatch(api.messageMarkdown(input,true),/~~~mermaid/);
});
test('messages render via Obsidian with original Markdown copied and components released',async()=>{
  const painted=[],active=new Set();let copied;
  class Widget extends NodeStub{
    constructor(){super();this.ownerDocument={createElement:()=>new Widget()};this.classList.remove=()=>{};}
    querySelectorAll(){return [];}
    replaceChildren(...nodes){this.children=nodes;}
    remove(){}
  }
  const obsidian={...stub,Component:class{},MarkdownRenderer:{async render(app,md,node,path,child){
    assert.ok(active.has(child));painted.push(md);node.textContent='RENDERED';
  }}};
  const Panel=new Function('module','require','navigator',source+'\nreturn Panel;')({},
    id=>id==='obsidian'?obsidian:require(id),{clipboard:{writeText:value=>copied=value}});
  const panel=new Panel({app,root:new Widget()},{});
  panel.log=new Widget();panel.addChild=c=>{active.add(c);return c;};panel.removeChild=c=>active.delete(c);
  const m=panel.bubble('AI','…'),raw='**加粗** \\(R^2\\)\n~~~mermaid\ngraph LR\nA-->B\n~~~';
  await m.view.set(raw,true);
  assert.equal(painted.length,1);assert.match(painted[0],/\$R\^2\$/);
  assert.equal(m.card.lastElementChild.lastElementChild.textContent,'RENDERED');
  await m.card.firstElementChild.lastElementChild.onclick();assert.equal(copied,raw);
  assert.equal(active.size,1);panel.clearMessages();assert.equal(active.size,0);
});
test('clipboard writes one mixed item with all eight labels and the original question, text-only notes skip canvas',async()=>{
  const labels=[],writes=[];let closed=0;
  const ctx={measureText:()=>({width:15}),fillRect(){},scale(){},drawImage(){},fillText:s=>labels.push(s)};
  const doc={createElement:()=>({getContext:()=>ctx,toBlob:cb=>cb(new Blob([png],{type:'image/png'}))})};
  const nav={clipboard:{write:items=>writes.push(items),writeText:text=>writes.push(text)}};
  const copy=new Function('module','require','document','navigator','ClipboardItem','createImageBitmap',
    source+'\nreturn copyBundle;')({},id=>id==='obsidian'?stub:require(id),doc,nav,
      class {constructor(data){this.data=data;}},async()=>({width:960,height:500,close(){closed++;}}));
  const pictures=Array.from({length:8},(_,i)=>({number:i+1,url:'data:image/png;base64,'+png.toString('base64')}));
  const ctrl=new AbortController();
  const result=await copy({text:'笔记',pictures},'问题',ctrl.signal);
  assert.equal(result.short,false);assert.equal(writes[0].length,1);
  const item=writes[0][0].data;
  assert.match(await item['text/plain'].text(),/问题[\s\S]*笔记/);
  assert.equal(item['image/png'].type,'image/png');
  assert.deepEqual(labels.filter(x=>/^图 \d+$/.test(x)),pictures.map(x=>'图 '+x.number));
  assert.equal(closed,16);
  await copy({text:'只复制文字',pictures:[]},'',ctrl.signal);assert.equal(writes[1],'只复制文字');
  ctrl.abort();await assert.rejects(copy({text:'不能写入',pictures:[]},'',ctrl.signal),{name:'AbortError'});
  assert.equal(writes.length,2);
});
test('sidebar copy requires no API key, keeps the draft and never submits a model request',async()=>{
  const writes=[];
  const Panel=new Function('module','require','navigator',source+'\nreturn Panel;')({},
    id=>id==='obsidian'?stub:require(id),{clipboard:{writeText:t=>writes.push(t)}});
  const plugin={settings:{provider:'openai',profiles:{}},capture:()=>api.parseNote(app,note,'复制原文'),
    getKey(){throw Error('unexpected model access');}};
  const panel=new Panel({app,root:new NodeStub()},plugin);
  await panel.onOpen();panel.input.value='请分析';
  assert.equal(panel.copyBtn.title,'复制正文、输入框中的问题及配图，不生成文件');
  await panel.copyBtn.onclick();
  assert.equal(writes.length,1);assert.match(writes[0],/请分析[\s\S]*复制原文/);
  assert.equal(panel.history.length,0);assert.equal(panel.input.value,'请分析');
  assert.equal(panel.bundle,null);assert.equal(panel.run,null);
  await panel.onClose();
});

test('preset OpenAI protocol and continuation are selectable, persist through save, and reach the request configuration',async()=>{
  const x=modelFixture(null);
  const saved=[];
  const plugin={
    settings:{provider:'openai',profiles:{openai:{model:'vision'}}},
    app:{secretStorage:{setSecret(){assert.fail('existing key should be retained');}}},
    getKey:()=> 'existing-key',
    async saveData(next){saved.push(next);},notifyPanels(){}
  };
  const open=()=>{
    const dialog=new x.Config(plugin);
    dialog.titleEl=new NodeStub();dialog.contentEl=new NodeStub();
    dialog.close=()=>dialog.onClose();
    dialog.onOpen();
    return dialog;
  };
  const control=(dialog,label)=>dialog.contentEl.children.find(el=>el.firstElementChild?.textContent===label)?.lastElementChild;
  const save=dialog=>dialog.contentEl.children.flatMap(node=>node.children).find(node=>node.title==='保存').onclick();
  let dialog=open();
  let protocol=control(dialog,'接口协议'),retain=control(dialog,'服务端续聊');
  assert.equal(protocol.value,'responses');
  assert.notEqual(protocol.disabled,true);
  assert.equal(retain.disabled,false);
  assert.equal(retain.value,'off');
  retain.value='on';
  await save(dialog);
  assert.equal(api.profile(plugin.settings).continueOnServer,true);
  assert.equal(api.profile(plugin.settings).api,'responses');
  dialog=open();protocol=control(dialog,'接口协议');retain=control(dialog,'服务端续聊');
  assert.equal(retain.value,'on');
  protocol.value='chat';protocol.onchange();
  assert.equal(retain.disabled,true);
  assert.equal(retain.value,'off');
  await save(dialog);
  const cfg=api.profile(plugin.settings);
  assert.equal(cfg.api,'chat');assert.equal(cfg.continueOnServer,false);
  assert.equal(cfg.base,'https://api.openai.com/v1');
  assert.ok(api.payload(cfg,{text:'',pictures:[]},[],'hello').messages);
  dialog=open();protocol=control(dialog,'接口协议');retain=control(dialog,'服务端续聊');
  assert.equal(protocol.value,'chat');
  protocol.value='responses';protocol.onchange();
  assert.equal(retain.disabled,false);assert.equal(retain.value,'off');
  retain.value='on';
  await save(dialog);
  const next=api.profile(plugin.settings);
  assert.equal(next.api,'responses');assert.equal(next.continueOnServer,true);
  assert.equal(api.payload(next,{text:'',pictures:[]},[],'hello').store,true);
  assert.equal(saved.length,3);
});

test('provider defaults are preserved with old settings and explicit protocols override each default',()=>{
  for(const [id,defaultApi] of [['openai','responses'],['gemini','chat'],['ollama','chat'],['custom','chat']]){
    assert.equal(api.profile({provider:id,profiles:{}}).api,defaultApi);
    for(const protocol of ['chat','responses']){
      const cfg=api.profile({provider:id,profiles:{[id]:{api:protocol,continueOnServer:true}}});
      assert.equal(cfg.api,protocol);
      assert.equal(cfg.continueOnServer,protocol==='responses');
    }
  }
});

function editableHost(plugin,original){
  let contents=original,activeFile=note,active=null,views,reads=0;
  const view=new stub.MarkdownView();
  view.file=note;view.getViewData=()=>original;
  view.getMode=()=> 'source';
  view.editor={getValue(){reads++;return contents;}};
  views=[{view}];
  const host={...app,vault:{...app.vault},secretStorage:{getSecret:()=>''},workspace:{
    getActiveViewOfType:()=>active,getActiveFile:()=>activeFile,getLeavesOfType:()=>views,
    getMostRecentLeaf:()=>({view:active||view})
  }};
  plugin.app=host;plugin.lastMarkdownView=view;
  return {host,view,edit:value=>contents=value,reads:()=>reads,setActive:value=>active=value,
    setFile:value=>activeFile=value,setViews:value=>views=value};
}
function copyFixture(t){
  const writes=[],labels=[];
  const ctx={measureText:()=>({width:15}),fillRect(){},scale(){},drawImage(){},fillText:s=>labels.push(s)};
  const doc={createElement:()=>({getContext:()=>ctx,toBlob:cb=>cb(new Blob([png],{type:'image/png'}))})};
  const nav={clipboard:{write:items=>writes.push(items[0].data),writeText:text=>writes.push(text)}};
  const hits=[];
  const obsidian={...stub,requestUrl:async ({url})=>{
    hits.push(url);return /\/bad-/.test(url)?{status:403}:{status:200,arrayBuffer:png};
  }};
  const x=new Function('require','module','window','document','navigator','ClipboardItem','createImageBitmap',
    source+'\nreturn {Panel,MarginChat};')(id=>id==='obsidian'?obsidian:require(id),{},testWindow,doc,nav,
      class{constructor(data){this.data=data;}},async()=>({width:20,height:20,close(){}}));
  return {...x,writes,labels,hits};
}
const editUrls=Array.from({length:14},(_,i)=>'https://pbs.twimg.com/media/'+(i<8?'good-':'bad-')+(i+1)+'?format=png');
const editMarkdown=(text,urls)=>text+'\n'+urls.map(url=>'![]('+url+')').join('\n');

test('refresh and copy use unsaved editor text: 14 images, 6 failures, delete/reorder and reuse 8 good images',async t=>{
  const x=copyFixture(t);
  const plugin=new x.MarginChat();
  const h=editableHost(plugin,editMarkdown('应删正文',editUrls));
  plugin.settings={provider:'openai',profiles:{}};
  const panel=new x.Panel({app:h.host,root:new NodeStub()},plugin);
  await panel.onOpen();panel.input.value='我的草稿';
  assert.equal(panel.note.images.length,14);
  await panel.copyBtn.onclick();
  assert.equal(x.writes.length,0);
  assert.equal(x.hits.length,14);
  assert.equal(panel.note.images.filter(i=>i.error).length,6);
  assert.match(panel.status.textContent,/6 张图未就绪/);
  const remaining=editUrls.slice(0,8).reverse();
  h.edit(editMarkdown('修改后的正文',remaining));
  panel.note.cacheOnly=true;
  // Exercise the actual toolbar click while the sidebar (not editor) has focus.
  const refresh=panel.context.firstElementChild.children.find(node=>node.title==='重新载入当前笔记');
  assert.ok(refresh);await refresh.onclick();
  assert.equal(panel.input.value,'我的草稿');
  assert.equal(panel.note.images.length,8);
  assert.equal(panel.note.cacheOnly,true);
  assert.deepEqual(panel.note.images.map(i=>i.remote),remaining);
  assert.deepEqual(panel.note.images.map(i=>i.cached.number),[1,2,3,4,5,6,7,8]);
  assert.equal(panel.note.images.filter(i=>i.error).length,0);
  assert.equal(panel.tiles.length,8);
  assert.match(panel.summary.textContent,/复用 8 · 原生请求 0/);
  await panel.copyBtn.onclick();
  assert.equal(x.hits.length,14);assert.equal(x.writes.length,1);
  assert.match(await x.writes[0]['text/plain'].text(),/我的草稿[\s\S]*修改后的正文/);
  assert.doesNotMatch(await x.writes[0]['text/plain'].text(),/应删正文|图 9/);
  assert.deepEqual(x.labels.filter(v=>/^图 \d+$/.test(v)),remaining.map((_,i)=>'图 '+(i+1)));
  await panel.onClose();
});

test('copy automatically reads the attached note without refresh, drops deleted links, preserves exclusions and never copies another tab',async t=>{
  const x=copyFixture(t);
  const plugin=new x.MarginChat(),h=editableHost(plugin,editMarkdown('旧内容',editUrls));
  plugin.settings={provider:'openai',profiles:{}};
  const panel=new x.Panel({app:h.host,root:new NodeStub()},plugin);
  await panel.onOpen();
  await panel.copyBtn.onclick();
  assert.equal(x.writes.length,0);
  panel.note.images[0].enabled=false;
  const other=new stub.MarkdownView();other.file={...note,basename:'另一笔记',path:'other.md'};
  other.getViewData=()=> '不得复制的其他笔记';other.editor={getValue:other.getViewData};
  h.setActive(other);h.setFile(other.file);h.setViews([{view:other},{view:h.view}]);
  h.edit(editMarkdown('本笔记最新', [editUrls[1],editUrls[0]]));
  await panel.copyBtn.onclick();
  assert.equal(x.hits.length,14);assert.equal(x.writes.length,1);
  assert.equal(panel.note.source,note.path);
  assert.equal(panel.note.images.length,2);
  assert.deepEqual(panel.note.images.map(i=>i.enabled),[true,false]);
  assert.equal(panel.note.images[0].cached.number,1);
  assert.match(await x.writes[0]['text/plain'].text(),/本笔记最新[\s\S]*图 2 · 未附/);
  assert.doesNotMatch(await x.writes[0]['text/plain'].text(),/旧内容|不得复制的其他笔记/);
  // Deleting everything in the editor must not fall back to the stale saved file.
  h.edit('');
  await panel.copyBtn.onclick();
  assert.equal(x.writes[1],'# 样本\n\n');
  assert.equal(panel.note.images.length,0);assert.equal(x.hits.length,14);
  await panel.onClose();
});

test('capture uses the last edited pane of a split note, active editor when available, and reading view in preview',()=>{
  const plugin=new api.MarginChat(),h=editableHost(plugin,'旧保存内容');
  h.edit('新编辑内容');
  const stale=new stub.MarkdownView();stale.file={...note};stale.getViewData=()=> '旧分栏';
  stale.editor={getValue:stale.getViewData};
  h.setViews([{view:stale},{view:h.view}]);
  assert.match(api.bodyText(plugin.capture(true)),/新编辑内容/);
  h.host.workspace.activeEditor={file:{...note},editor:{getValue:()=> '活跃编辑器内容'}};
  assert.match(api.bodyText(plugin.capture(true)),/活跃编辑器内容/);
  h.setActive(h.view);h.view.getMode=()=> 'preview';
  assert.match(api.bodyText(plugin.capture(true)),/旧保存内容/);
  h.setActive(null);h.host.workspace.activeEditor=null;h.view.getMode=()=> 'source';
  h.setFile(null);
  assert.match(api.bodyText(plugin.capture(true)),/新编辑内容/);
});

test('copy preserves explicitly selected text, refresh converts to full note, closed note reads latest saved contents',async t=>{
  const x=copyFixture(t),plugin=new x.MarginChat();
  const h=editableHost(plugin,'完整正文');
  plugin.settings={provider:'openai',profiles:{}};
  const panel=new x.Panel({app:h.host,root:new NodeStub()},plugin);
  await panel.onOpen();
  panel.reset(api.parseNote(h.host,note,'手动选择的一段',true));
  h.edit('修改后的全文');
  await panel.copyBtn.onclick();
  assert.match(x.writes[0],/手动选择的一段/);
  assert.doesNotMatch(x.writes[0],/修改后的全文/);
  await panel.refreshContext();
  assert.equal(panel.note.selection,false);
  assert.match(api.bodyText(panel.note),/修改后的全文/);
  h.setViews([]);h.host.workspace.getMostRecentLeaf=()=>null;
  h.host.vault.getAbstractFileByPath=path=>path===note.path?note:null;
  h.host.vault.read=async file=>{assert.equal(file,note);return '关闭后保存的正文';};
  await panel.copyBtn.onclick();
  assert.match(x.writes[1],/关闭后保存的正文/);
  assert.doesNotMatch(x.writes[1],/修改后的全文/);
  await panel.onClose();
});

test('first send uses live editor, copy after a successful chat updates context but only explicit reattachment sends it again',async t=>{
  const sent=[];
  const base=await server(t,(req,res)=>{
    let data='';req.on('data',c=>data+=c);req.on('end',()=>{
      sent.push(JSON.parse(data));res.end(JSON.stringify({id:'resp_'+sent.length,output_text:'收到'}));
    });
  });
  const x=copyFixture(t),plugin=new x.MarginChat();
  const h=editableHost(plugin,editMarkdown('旧正文',[editUrls[0],editUrls[13]]));
  plugin.settings={provider:'custom',profiles:{custom:{base,model:'vision',api:'responses',continueOnServer:true}}};
  const panel=new x.Panel({app:h.host,root:new NodeStub()},plugin);
  await panel.onOpen();
  h.edit(editMarkdown('首轮正文',[editUrls[0]]));
  panel.input.value='首问';await panel.execute(false);
  assert.equal(sent.length,1);assert.deepEqual(x.hits,[editUrls[0]]);
  assert.match(JSON.stringify(sent[0]),/首轮正文/);
  assert.equal(panel.responseId,'resp_1');
  const oldBundle=panel.bundle;
  h.edit(editMarkdown('新改正文',[editUrls[1]]));
  await panel.copyBtn.onclick();
  assert.match(await x.writes[0]['text/plain'].text(),/新改正文/);
  assert.equal(panel.history.length,2);assert.equal(panel.responseId,'resp_1');
  assert.equal(oldBundle.pictures.length,1);assert.match(oldBundle.text,/首轮正文/);
  assert.equal(panel.bundle,null);assert.equal(panel.reattach,false);
  panel.input.value='普通追问';await panel.execute(false);
  assert.equal(sent[1].previous_response_id,'resp_1');
  assert.deepEqual(sent[1].input,[{role:'user',content:'普通追问'}]);
  assert.deepEqual(x.hits,[editUrls[0],editUrls[1]]);
  h.edit(editMarkdown('再次修改正文',[editUrls[1]]));
  const refresh=panel.context.firstElementChild.children.find(node=>node.title==='重新载入本对话笔记');
  assert.ok(refresh);await refresh.onclick();
  assert.equal(panel.history.length,4);assert.equal(panel.reattach,true);
  panel.input.value='按新资料问';await panel.execute(false);
  assert.equal(sent[2].previous_response_id,'resp_2');
  assert.match(JSON.stringify(sent[2]),/再次修改正文/);
  assert.equal(sent[2].input[0].content.filter(i=>i.type==='input_image').length,1);
  assert.deepEqual(x.hits,[editUrls[0],editUrls[1]]);
  assert.equal(panel.reattach,false);
  await panel.onClose();
});
