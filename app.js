import {localRequest} from './engine.mjs';
const $=id=>document.getElementById(id);
const COLORS=['#153b65','#205b32'];
const ROLES=['零售商','分销商','制造商'];
let meta=null,state=null,view=1,dual=true,selected=0,busy=false,running=false,loopToken=0,draft=[{},{}];
const num=(v,digits=0)=>Number(v).toLocaleString('zh-CN',{maximumFractionDigits:digits});
const fmt=v=>num(v,state?.config.integer?0:1);
const escape=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const setStatus=(message,bad=false)=>{$('status').textContent=message;$('status').classList.toggle('error',bad)};
const isLive=()=>state&&view===state.period;
const hasHuman=()=>state?.boards.some(b=>b.human.length);
async function request(path,data){ return localRequest(path,data); }
function updatePolicyControls(reset=false){
 const single=$('mode').value==='single';
 const keys=single?['base','sac']:['pout','A','B','C','D'];
 for(const [i,id] of ['a','b'].entries()){
  const p=$('policy-'+id),c=$('control-'+id),prev=p.value,old=c.value;
  p.replaceChildren(...keys.map(k=>new Option(meta?.policies[k]||k,k)));
  p.value=!reset&&keys.includes(prev)?prev:keys[i];
  const controls=[['none','完全自动'],['all','全部人工'],['retailer','接管零售商'],...(!single?[['distributor','接管分销商'],['manufacturer','接管制造商']]:[])];
  c.replaceChildren(...controls.map(([k,t])=>new Option(t,k)));c.value=!reset&&controls.some(([k])=>k===old)?old:'none';
 }
}
function config(){
 return {mode:$('mode').value,rho:Number($('rho').value),periods:Number($('periods-input').value),seed:Number($('seed').value),integer:$('precision').value==='game',
 sides:['a','b'].map(id=>({policy:$('policy-'+id).value,control:$('control-'+id).value}))};
}
function stop(){running=false;loopToken++;refreshControls()}
async function newGame(){
 stop();busy=true;refreshControls();$('new-game').disabled=true;$('config-error').textContent='';setStatus('正在创建相同需求轨迹，载入冻结策略…');
 try{
  state=await request('/api/new',config());view=state.period;draft=[{},{}];initializeDraft();$('settings').close();render();
 }catch(err){$('config-error').textContent=err.message;setStatus('无法创建实验：'+err.message,true)}
 finally{busy=false;$('new-game').disabled=false;refreshControls()}
}
function initializeDraft(){
 if(!state)return;
 for(let i=0;i<2;i++)for(const j of state.boards[i].human){
  if(draft[i][j]===undefined)draft[i][j]=String(Math.round(meta?.mu||20))
 }
}
function refreshControls(){
 const disabled=!state||busy||state.done||!isLive();
 $('step').disabled=disabled;$('play').disabled=disabled||running||hasHuman();$('pause').disabled=!running;
 $('timeline').disabled=!state||busy;$('live').disabled=!state||isLive();
 $('one-view').classList.toggle('selected',!dual);$('dual-view').classList.toggle('selected',dual);
 $('select-a').classList.toggle('selected',selected===0);$('select-b').classList.toggle('selected',selected===1);
 $('report-open').disabled=!state;
 document.querySelectorAll('.submit,.stepper button,.stepper input').forEach(e=>{e.disabled=disabled});
}
async function advance(){
 if(!state||busy||state.done||!isLive())return false;
 initializeDraft();
 // Validate draft before transmitting, including controls on the hidden board.
 const orders=state.boards.map((b,i)=>Object.fromEntries(b.human.map(j=>[String(j),draft[i][j]])));
 for(let i=0;i<2;i++)for(const j of state.boards[i].human){
  if(String(orders[i][j]).trim()===''||!Number.isFinite(Number(orders[i][j]))||Number(orders[i][j])<0||Number(orders[i][j])>100000){
   setStatus('请填写 A/B 场景的有效人工订货量（0–100000）。',true);stop();return false
  }
 }
 busy=true;refreshControls();
 try{
  state=await request('/api/step',{id:state.id,period:state.period,orders});view=state.period;render();
  if(state.done){stop();openReport(true)}
  return true;
 }catch(err){setStatus('推进失败：'+err.message,true);stop();return false}
 finally{busy=false;refreshControls()}
}
async function play(){
 if(!state||state.done||hasHuman()||running||busy||!isLive())return;
 running=true;const token=++loopToken;refreshControls();
 while(running&&token===loopToken){
  if(!await advance())break;
  if(!running||token!==loopToken)break;
  await new Promise(r=>setTimeout(r,Number($('speed').value)));
 }
 if(loopToken===token){running=false;refreshControls()}
}
function showView(period){
 stop();if(!state)return;view=Math.max(1,Math.min(state.period,Number(period)));render();
}
function getFrame(i){return state.boards[i].history[view-1]}
function makeNode(n,idx,pos){
 const isBacklog=n.backlog>1e-8;
 return '<div class="node-tip'+(state.config.mode==='single'?' single-tip':'')+'" style="left:'+pos+'%" title="在期末已完成结算的真实状态"><h3>'+escape(n.name)+'</h3><div class="line"><span>库存</span><strong>'+fmt(n.stock)+'</strong></div><div class="line"><span>欠单</span><strong class="'+(isBacklog?'bad':'')+'">'+fmt(n.backlog)+'</strong></div><div class="line"><span>待收货</span><strong>'+fmt(n.pending)+'</strong></div></div>'
}
function sprite(path,cls,left,title){return '<img class="scene-sprite '+cls+'" alt="" draggable="false" src="./assets/'+path+'.webp" style="left:'+left+'%" title="'+escape(title)+'">'}
function renderBoard(i){
 const b=state.boards[i],f=getFrame(i),single=state.config.mode==='single';
 const seq=single?[0]:[2,1,0],pos=single?[83]:[17,50,83];
 let map=single?'<div class="single-source">上游供应不限</div>':'';
 seq.forEach((j,k)=>{
  const n=f.nodes[j];map+=makeNode(n,j,pos[k]);
  // Sprite counts are visual intensity only; the displayed numeric ledger is exact.
  const stacks=Math.min(4,Math.ceil(n.stock/15));
  for(let x=0;x<stacks;x++)map+=sprite('crates','crate',pos[k]-11+x*4.0,n.name+' 现货 '+fmt(n.stock)+' 箱');
 });
 if(!single){
  for(const [j,left] of [[2,30],[1,61]])if(f.nodes[j].shipment>0){
   map+=sprite('truck','truck',left,ROLES[j]+' 本期发运 '+fmt(f.nodes[j].shipment)+' 箱');
   map+='<div class="truck-tag" style="left:'+(left+6.5)+'%">发运 '+fmt(f.nodes[j].shipment)+'</div>';
  }
 }else if(f.nodes[0].arrival>0){
  map+=sprite('truck','truck',64,'本期到货 '+fmt(f.nodes[0].arrival)+' 箱');
  map+='<div class="truck-tag" style="left:70%">到货 '+fmt(f.nodes[0].arrival)+'</div>';
 }
 const queue=Math.min(5,Math.ceil(Math.max(0,f.nodes[0].backlog)/6));
 for(let k=0;k<queue;k++)map+=sprite('customer','person',91-k*3.1,'零售商未履约 '+fmt(f.nodes[0].backlog)+' 箱（人物为示意）');
 const roleLabel=b.human.length?b.control==='all'?'所有节点由你订货':'接管 '+ROLES[b.human[0]]:'模型自动决策';
 let html='<article class="board '+(i?'b':'a')+'" data-board="'+i+'"><div class="world'+(single?' single-node':'')+'"><div class="ribbon">'+(i?'B':'A')+' · '+escape(b.label)+'</div>'+map+'<span class="scene-hint">货物向下游 →｜待收货含尚未发运订单</span></div><div class="action-row"><div class="action-meta"><strong>'+escape(roleLabel)+'</strong><br><span class="muted">'+(b.human.length?(b.control==='all'?'人工控制全链':escape(b.policy)+' · 未接管节点'):(f.period===1?'等待首期决策':'上期零售订货 '+fmt(f.nodes[0].last_order)+' 箱'))+'</span></div>';
 if(b.human.length){
  html+='<div class="input-row">';
  for(const j of b.human){
    const value=draft[i][j]??'20';html+='<div class="input-group"><label for="o-'+i+'-'+j+'">'+ROLES[j]+'订货量</label><div class="stepper"><button type="button" data-delta="-1" data-i="'+i+'" data-j="'+j+'" aria-label="减少订货量">−</button><input id="o-'+i+'-'+j+'" type="number" min="0" max="100000" step="'+(state.config.integer?'1':'0.1')+'" value="'+escape(value)+'" data-input="1" data-i="'+i+'" data-j="'+j+'" inputmode="decimal"><button type="button" data-delta="1" data-i="'+i+'" data-j="'+j+'" aria-label="增加订货量">+</button></div></div>'
  }
  html+='<button class="primary submit" data-submit="1">提交订单</button></div>'
 }else html+='<span class="signal">● '+(state.done?'本局已结算':isLive()?'等待推进':'历史回放')+'</span>';
 return html+'</div></article>';
}
function chart(el,allSeries,kind,opts={}){
 const w=opts.width||400,h=opts.height||150,mini=opts.mini||false,ml=mini?35:43,mt=8,mr=10,mb=mini?22:28;
 const flat=allSeries.flatMap(s=>s.values.filter(v=>v!==null&&Number.isFinite(v)));
 let lo=Math.min(0,...flat),hi=Math.max(1,...flat);
 const rough=(hi-lo)/3,step=Math.pow(10,Math.floor(Math.log10(rough||1))),nice=[1,2,5,10].find(k=>k*step>=rough)*step;
 hi=Math.ceil(hi/nice)*nice;lo=Math.floor(lo/nice)*nice;
 const x=p=>ml+(w-ml-mr)*(p-1)/Math.max(1,Math.max(view,Math.min(10,state.config.periods))-1);
 const y=v=>mt+(h-mt-mb)*(hi-v)/(hi-lo);
 const axisFmt=v=>Math.abs(v)>=10000?(v/1000).toFixed(0)+'k':num(v,nice<1?2:0);
 let svg='<svg viewBox="0 0 '+w+' '+h+'" role="img" aria-label="'+escape(kind)+'，从第1期到目前选中期次">';
 for(let v=lo;v<=hi+nice/100;v+=nice){let yy=y(v);svg+='<line x1="'+ml+'" y1="'+yy+'" x2="'+(w-mr)+'" y2="'+yy+'" stroke="#d9cdb3" stroke-dasharray="3 3"/><text x="'+(ml-6)+'" y="'+(yy+3)+'" text-anchor="end" font-size="'+(mini?11:10)+'" fill="#555a4c">'+axisFmt(v)+'</text>'}
 for(const t of [...new Set([1,Math.round(Math.max(view,Math.min(10,state.config.periods))/2),Math.max(view,Math.min(10,state.config.periods))])])svg+='<text x="'+x(t)+'" y="'+(h-5)+'" text-anchor="'+(t===1?'start':t===Math.max(view,Math.min(10,state.config.periods))?'end':'middle')+'" font-size="10" fill="#555a4c">'+t+'</text>';
 svg+='<line x1="'+ml+'" y1="'+(h-mb)+'" x2="'+(w-mr)+'" y2="'+(h-mb)+'" stroke="#887d63"/>';
 for(const s of allSeries){let d='',active=false;for(let j=0;j<s.values.length;j++){const v=s.values[j];if(v===null||!Number.isFinite(v)){active=false;continue}d+=(active?'L':'M')+x(j+1).toFixed(1)+' '+y(v).toFixed(1)+' ';active=true}
 svg+='<path d="'+d+'" fill="none" stroke="'+s.color+'" stroke-width="'+(mini?1.9:2.5)+'" stroke-linecap="round" stroke-linejoin="round"/>';
 const j=s.values.findLastIndex(v=>v!==null&&Number.isFinite(v));if(j>=0)svg+='<circle cx="'+x(j+1)+'" cy="'+y(s.values[j])+'" r="'+(mini?2:3)+'" fill="'+s.color+'"><title>'+escape(s.label)+' 第'+(j+1)+'期 '+fmt(s.values[j])+'</title></circle>';
 }
 el.innerHTML=svg+'</svg>';
}
function series(key){return state.boards.map((b,i)=>({label:b.label,color:COLORS[i],values:b.history.slice(0,view).map(key)}))}
function renderAnalytics(){
 const a=getFrame(0),b=getFrame(1);
 $('costs').innerHTML=state.boards.map((x,i)=>'<div class="cost-row"><div class="cost-label color-'+(i?'b':'a')+'" title="'+escape(x.label)+'">'+(i?'B':'A')+' · '+escape(x.label)+'</div><div class="cost-value color-'+(i?'b':'a')+'">'+fmt(getFrame(i).cum_cost)+' <small>成本单位</small></div></div>').join('')+
 '<div class="compare">'+(a.cum_cost===b.cum_cost?'两边累计成本相同':a.cum_cost===0?'A 成本为 0，暂不计算相对差值':(b.cum_cost<=a.cum_cost?'↓ B 较 A 降低 ':'↑ B 较 A 增加 ')+num(Math.abs(b.cum_cost-a.cum_cost)/a.cum_cost*100,1)+'%')+'</div>';
 chart($('cost-chart'),series(f=>f.cum_cost),'累计总成本',{width:400,height:150});
 chart($('order-chart'),series(f=>f.orders?f.orders[0]:null),'零售商订货量',{width:450,height:90,mini:true});
 chart($('stock-chart'),series(f=>f.nodes[0].stock),'零售商现货库存',{width:450,height:90,mini:true});
 $('legend').innerHTML=state.boards.map((b,i)=>'<span title="'+escape(b.label)+'"><i style="background:'+COLORS[i]+'"></i>'+(i?'B':'A')+' · '+escape(b.label)+'</span>').join('');
}
function render(){
 if(!state)return;
 $('period').textContent=view;$('total').textContent=' / '+state.config.periods+' 期';$('demand').textContent=fmt(getFrame(0).demand);
 $('timeline').max=state.period;$('timeline').value=view;
 $('boards').classList.toggle('single',!dual);$('single-tabs').hidden=dual;
 $('boards').innerHTML=(dual?[0,1]:[selected]).map(renderBoard).join('');
 renderAnalytics();refreshControls();
 const conf=state.config;
 setStatus((isLive()?(state.done?'本局已结算':'当前为已结算期末状态，下单后推进下一期'):'正在回放第 '+view+' 期；回到最新期可继续经营')+' · '+(conf.integer?'整数箱演示':'连续值研究演示')+' · ρ = '+conf.rho+' · 两边需求完全一致');
 $('footer-info').textContent='补货提前期 '+meta.lead+' 期 · 持有费 '+meta.holding+' / 欠交费 '+meta.backlog+' · 网页端独立种子流，非正式验收实验';
}
function variance(arr){if(arr.length<2)return null;const m=arr.reduce((a,b)=>a+b,0)/arr.length;return arr.reduce((a,b)=>a+(b-m)**2,0)/arr.length}
function openReport(final=false){
 if(!state)return;stop();
 $('report-title').textContent=state.done&&view===state.period?'经营结算':'经营报告';
 $('report-subtitle').textContent='第 1–'+view+' 期 · ρ = '+state.config.rho+' · '+(state.config.integer?'整数箱演示':'连续值演示')+' · 相同需求轨迹';
 let report='<div class="report-grid">';
 for(let i=0;i<2;i++){
  const b=state.boards[i],f=getFrame(i),h=f.cum_holding.reduce((a,b)=>a+b,0),bo=f.cum_backlog.reduce((a,b)=>a+b,0),share=f.cum_cost?h/f.cum_cost*100:0;
  report+='<section class="report-stat"><h3 class="color-'+(i?'b':'a')+'">'+(i?'B':'A')+' · '+escape(b.label)+'</h3><strong>'+fmt(f.cum_cost)+'</strong> 成本单位<p>期均成本 '+num(f.cum_cost/view,2)+' · 持有费 '+fmt(h)+' · 欠交费 '+fmt(bo)+'</p><div class="cost-bar" aria-label="持有费与欠交费比例"><div class="hold-bar" style="width:'+share+'%"></div><div class="back-bar" style="width:'+(f.cum_cost?100-share:0)+'%"></div></div><small>金色＝持有费，红色＝欠交费</small></section>'
 }
 report+='</div><h3 class="section-title">累计成本曲线</h3><div id="report-chart" class="report-chart"></div><h3 class="section-title">各企业成本与订单波动</h3><div class="report-table-wrap"><table class="report-table"><thead><tr><th>场景</th><th>企业</th><th>持有费</th><th>欠交费</th><th>期均总成本</th><th>期均欠单</th><th>订单方差 / 终端需求方差</th></tr></thead><tbody>';
 for(let i=0;i<2;i++){
  const b=state.boards[i],f=getFrame(i),hist=b.history.slice(0,view),valid=hist.filter(x=>x.orders!==null),vd=variance(valid.map(x=>x.demand));
  for(let j=0;j<f.nodes.length;j++){
   const vq=variance(valid.map(x=>x.orders[j])),ratio=vd>0&&vq!==null?num(vq/vd,2):'—',avgb=hist.reduce((v,x)=>v+x.nodes[j].backlog,0)/view;
   report+='<tr><td>'+(i?'B':'A')+'</td><td>'+ROLES[j]+'</td><td>'+fmt(f.cum_holding[j])+'</td><td>'+fmt(f.cum_backlog[j])+'</td><td>'+num((f.cum_holding[j]+f.cum_backlog[j])/view,2)+'</td><td>'+num(avgb,2)+'</td><td>'+ratio+'</td></tr>'
  }
 }
 report+='</tbody></table></div><p class="report-note">订单方差比使用已提交订单的期次，并与同期间终端需求方差比较；需求方差为零或样本不足时不定义。总成本包含持有费、欠交费，不额外增加运输费用。对局是短期独立演示，不代表模型长期验收结果。</p>';
 $('report-body').innerHTML=report;chart($('report-chart'),series(f=>f.cum_cost),'累计成本曲线',{width:900,height:210});if(!$('report').open)$('report').showModal();
}
function download(data,type,name){const url=URL.createObjectURL(new Blob([data],{type}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),2000)}
function csvExport(){
 if(!state)return;const rows=[['side','policy','control','rho','integer','period','node','demand','request','order','stock','due_backlog','pending','arrival','shipment','holding','backlog_cost','cum_chain_cost']];
 state.boards.forEach((b,i)=>b.history.forEach(f=>f.nodes.forEach((n,j)=>rows.push([i?'B':'A',b.policy,b.control,state.config.rho,state.config.integer,f.period,n.name,f.demand,n.request,f.orders?.[j]??'',n.stock,n.backlog,n.pending,n.arrival,n.shipment,n.holding,n.backlog_cost,f.cum_cost]))));
 const esc=x=>'"'+String(x).replaceAll('"','""')+'"';download('\ufeff'+rows.map(r=>r.map(esc).join(',')).join('\r\n'),'text/csv;charset=utf-8','beer-town-'+state.config.seed+'.csv')
}
$('mode').addEventListener('change',()=>updatePolicyControls(true));
$('config-form').addEventListener('submit',e=>{e.preventDefault();if(!busy)newGame()});
$('settings-open').onclick=()=>{stop();if(!busy)$('settings').showModal()};
$('one-view').onclick=()=>{dual=false;render()};$('dual-view').onclick=()=>{dual=true;render()};
$('select-a').onclick=()=>{selected=0;render()};$('select-b').onclick=()=>{selected=1;render()};
$('step').onclick=()=>advance();$('play').onclick=play;$('pause').onclick=stop;
$('timeline').addEventListener('input',e=>showView(e.target.value));$('live').onclick=()=>showView(state?.period||1);
$('report-open').onclick=()=>openReport();$('csv-export').onclick=csvExport;$('json-export').onclick=()=>{if(state)download(JSON.stringify({...state,metadata:meta},null,2),'application/json','beer-town-'+state.config.seed+'.json')};
document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>$(b.dataset.close).close());
$('boards').addEventListener('input',e=>{let t=e.target;if(t.dataset.input)draft[Number(t.dataset.i)][Number(t.dataset.j)]=t.value});
$('boards').addEventListener('click',e=>{
 const t=e.target.closest('button');if(!t)return;
 if(t.dataset.submit){advance();return}
 if(t.dataset.delta){const i=Number(t.dataset.i),j=Number(t.dataset.j);const value=Math.max(0,Math.min(100000,(Number(draft[i][j])||0)+Number(t.dataset.delta)));draft[i][j]=String(value);$('o-'+i+'-'+j).value=value}
});
async function init(){try{meta=await request('/api/meta');updatePolicyControls(true);await newGame()}catch(e){setStatus('连接失败：'+e.message+'。请按 README 从原项目环境启动。',true)}}
refreshControls();init();
