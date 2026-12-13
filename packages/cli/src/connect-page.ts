import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/** Static UI only. Browser data and actions still use the authenticated MCP gate. */
export const CONNECT_PAGE = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect a login · HyperCrawl</title>
<style>
body{font:16px system-ui;margin:24px auto;max-width:1000px;padding:0 16px;background:#10141d;color:#eef2f8}
input,select,button{font:inherit;padding:10px;margin:4px 0;border-radius:6px;max-width:100%;box-sizing:border-box}
input{width:100%}button{cursor:pointer}img{max-width:100%;border:1px solid #617085;cursor:crosshair}
label{display:block;margin-top:12px}#status{white-space:pre-wrap}fieldset{border:1px solid #617085;margin:16px 0}
</style>
<h1>Connect a login</h1>
<p>Sign into the site in HyperCrawl's browser. Save the login so your agents can reuse it. You can use this page from your phone.</p>
<label>HyperCrawl API key <input id="key" type="password" autocomplete="off"></label>
<label>Site URL <input id="url" type="url" placeholder="https://www.linkedin.com/"></label>
<button id="start">Open browser</button> <button id="close" disabled>Close browser</button>
<p id="status" role="status">Enter your existing HyperCrawl API key and the site URL.</p>
<div id="controls" hidden>
<p>Tap the browser image to click. Choose a field below to enter your login or verification code.</p>
<img id="screen" alt="Your HyperCrawl browser">
<fieldset><legend>Enter text in the browser</legend>
<label>Field <select id="field"></select></label>
<label>Text <input id="entry" type="password" autocomplete="off"></label>
<button id="type">Enter text</button> <button id="enter">Press Enter</button> <button id="tab">Press Tab</button>
</fieldset>
<button id="up">Scroll up</button> <button id="down">Scroll down</button> <button id="refresh">Refresh view</button>
<label>Save login for domain <input id="domain" placeholder="linkedin.com"></label>
<button id="save">Save login and close</button>
<p>Only this site's cookies enter your encrypted tenant store. Your agents receive save metadata. Complete site challenges yourself. This browser closes after 20 minutes.</p>
</div>
<script>
const el=id=>document.getElementById(id);let sessionId=null,seq=0,busy=false,deadline=0;
const status=s=>{el('status').textContent=s};
async function rpc(name,args){
 const response=await fetch('/mcp',{method:'POST',headers:{'Authorization':'Bearer '+el('key').value,'Content-Type':'application/json','Accept':'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:++seq,method:'tools/call',params:{name,arguments:args}})});
 if(!response.ok)throw Error('HyperCrawl request failed ('+response.status+'). Check your API key and permissions.');
 const raw=await response.text();const line=raw.split(String.fromCharCode(10)).find(s=>s.startsWith('data: '));const payload=JSON.parse(line?line.slice(6):raw);
 if(payload.error||payload.result?.isError)throw Error('HyperCrawl could not complete this action.');
 return payload.result;
}
function resultText(r){return r.content?.find(c=>c.type==='text')?.text||''}
async function view(){
 if(!sessionId)return;
 let snapshot,shot;for(let attempt=0;attempt<4;attempt++){try{snapshot=JSON.parse(resultText(await rpc('hypercrawl_browser',{action:'read_page',sessionId})));shot=await rpc('hypercrawl_browser',{action:'screenshot',sessionId});break}catch(error){if(attempt===3)throw error;await new Promise(resolve=>setTimeout(resolve,250))}}
 el('field').replaceChildren();
 for(const item of snapshot.elements||[]){if(!/textbox|combobox/.test(item.role))continue;const option=document.createElement('option');option.value=item.ref;option.textContent=item.name||item.role;el('field').append(option)}
 const png=shot.content?.find(c=>c.type==='image');
 if(!png)throw Error('The browser image is unavailable.');el('screen').src='data:image/png;base64,'+png.data;
 status('Browser: '+snapshot.url);
}
async function action(fn){if(busy)return;busy=true;document.body.setAttribute('aria-busy','true');for(const field of document.querySelectorAll('button,input,select'))field.disabled=true;try{await fn()}catch(error){status(error.message)}finally{busy=false;document.body.removeAttribute('aria-busy');for(const field of document.querySelectorAll('button,input,select'))field.disabled=field.id==='close'&&!sessionId}}
async function close(){if(!sessionId)return;const id=sessionId;await rpc('hypercrawl_browser',{action:'close',sessionId:id});sessionId=null;el('controls').hidden=true;el('close').disabled=true;status('Browser closed.');}
el('start').onclick=()=>action(async()=>{
 if(sessionId)await close();const url=new URL(el('url').value);if(url.protocol!=='https:')throw Error('Use an HTTPS site URL.');
 const opened=JSON.parse(resultText(await rpc('hypercrawl_browser',{action:'open',url:url.href,headless:true})));
 if(!opened.sessionId)throw Error('HyperCrawl could not open the browser.');sessionId=opened.sessionId;deadline=Date.now()+20*60*1000;
 el('domain').value=url.hostname.replace(/^www\\./,'');el('controls').hidden=false;el('close').disabled=false;await view();
});
el('close').onclick=()=>action(close);el('refresh').onclick=()=>action(view);
el('screen').onclick=event=>action(async()=>{const r=el('screen').getBoundingClientRect();await rpc('hypercrawl_browser',{action:'click',sessionId,x:(event.clientX-r.left)*el('screen').naturalWidth/r.width,y:(event.clientY-r.top)*el('screen').naturalHeight/r.height});await view()});
el('type').onclick=()=>action(async()=>{const ref=el('field').value;if(!ref)throw Error('Choose a browser field.');const value=el('entry').value;el('entry').value='';await rpc('hypercrawl_browser',{action:'type',sessionId,ref,text:value});await view()});
for(const [id,key] of [['enter','Enter'],['tab','Tab']])el(id).onclick=()=>action(async()=>{await rpc('hypercrawl_browser',{action:'key',sessionId,key});await view()});
for(const direction of ['up','down'])el(direction).onclick=()=>action(async()=>{await rpc('hypercrawl_browser',{action:'scroll',sessionId,direction});await view()});
el('save').onclick=()=>action(async()=>{const saved=JSON.parse(resultText(await rpc('hypercrawl_auth',{action:'save',sessionId,domain:el('domain').value})));if(!saved.cookieCount)throw Error('No login was saved. Finish signing in first.');await close();status('Saved '+saved.cookieCount+' cookies for '+saved.domain+'. Your agents can now test the saved login.');el('key').value=''});
setInterval(()=>{if(sessionId&&Date.now()>deadline&&!busy)void action(close)},1000);
</script></html>`;

const hash = (value: string) => createHash("sha256").update(value).digest("base64");
export function serveConnectPage(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method !== "GET" || (req.url ?? "").split("?")[0] !== "/connect") return false;
  const script = CONNECT_PAGE.match(/<script>([\s\S]*?)<\/script>/)![1]!;
  const style = CONNECT_PAGE.match(/<style>([\s\S]*?)<\/style>/)![1]!;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'sha256-${hash(script)}'; style-src 'sha256-${hash(style)}'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
  res.end(CONNECT_PAGE);
  return true;
}
