'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),http=require('node:http'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
const stub={Plugin:class {}, ItemView:class{constructor(leaf){this.app=leaf.app; this.contentEl=leaf.root;}},
  PluginSettingTab:class{},Modal:class{},MarkdownView:class{},setIcon(){},Notice:class{}};
const api=new Function('require','module',source+
  '\nreturn {MarginChat,Panel,parseNote,bodyText,payload,endpoint,secretId,request,exportFiles,prepare,profile};')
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
  assert.equal(n.images.length,0);assert.equal(n.issues.length,3);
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
