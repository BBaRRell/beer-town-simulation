/*
 Beer Town Web runtime.
 Inference-only port of the original Python inventory control project:
 InventoryBatch, ChainBatch, ConditionalLeastSquares, LocalOrderUpTo,
 frozen SAC, SharedActor, LocalState/DemandStatistics, recurrent GRU Execution.
 Float32 checkpoint parameters retained; numerical differences vs PyTorch are
 tested on fixed demand paths. No training, network calls, or fabricated agents.
*/
const F=Math.fround, MU=20, SIG=3, LEAD=2,HOLD=1,BACK=9, BASE=45.4371628146209403;
const names=['零售商','分销商','制造商'];
const labels={sac:'SAC · 动态基库存',base:'经典基库存',pout:'Local POUT · 传统补货',A:'MAPPO · 全局协同',B:'Matched MAPPO · 全局信息',C:'Local MAPPO · 局部信息',D:'Local GRU-MAPPO · 历史记忆'};
const sum=a=>a.reduce((s,v)=>s+v,0), z=n=>Array(n).fill(0), clamp=(x,a,b)=>Math.max(a,Math.min(b,x)), sigmoid=x=>1/(1+Math.exp(-x));
const half=x=>Math.sign(x)*Math.floor(Math.abs(x)+.5);
const role=i=>[0,1,2].map(j=>i===j?1:0);
const toF=a=>a.map(F), tanh=a=>a.map(x=>F(Math.tanh(x))), silu=a=>a.map(x=>F(x*sigmoid(x)));
export function decodeModels(raw){
 const m={};
 for(const [name,rec] of Object.entries(raw)){
   const actor={};
   for(const [k,v] of Object.entries(rec.actor)){
      const bytes=Uint8Array.from(atob(v.data),c=>c.charCodeAt(0));
      const view=new DataView(bytes.buffer);
      const a=new Float32Array(bytes.byteLength/4);
      for(let i=0;i<a.length;i++)a[i]=view.getFloat32(i*4,true);
      if(v.shape.reduce((a,b)=>a*b,1)!==a.length)throw Error('权重形状不符：'+k);
      actor[k]={shape:v.shape,data:a};
   }
   m[name]={actor,config:rec.config,sha256:rec.sha256};
 }
 return m;
}
function linear(a,w,b){
 const [nout,nin]=w.shape;
 if(a.length!==nin)throw Error('网络输入维度不符');
 const out=z(nout);
 for(let i=0;i<nout;i++){let v=b?b.data[i]:0;for(let j=0;j<nin;j++)v+=w.data[i*nin+j]*a[j];out[i]=F(v)}
 return out;
}
function layer(a,net,key){return linear(a,net[key+'.weight'],net[key+'.bias'])}
class CLS {
 constructor(n){this.prev=z(n);this.cross=z(n);this.square=z(n)}
 observe(a){for(let i=0;i<a.length;i++){const x=a[i]-MU;this.cross[i]+=this.prev[i]*x;this.square[i]+=this.prev[i]**2;this.prev[i]=x}}
 features(){const precision=this.square.map(x=>x+2*SIG**2);return [this.cross.map((x,i)=>x/precision[i]),precision.map(x=>SIG/Math.sqrt(x))]}
}
class DemandStats{
 constructor(){this.age=0;this.previous=z(2);this.meanLag=z(2);this.meanNext=z(2);this.ssLag=z(2);this.ssNext=z(2);this.cross=z(2);this.current=z(3);this.retail=new CLS(1)}
 observe(request){
  const next=request.slice(1),pairs=Math.max(this.age-1,1),valid=this.age>=2;
  for(let i=0;i<2;i++){
    const dx=valid?this.previous[i]-this.meanLag[i]:0,dy=valid?next[i]-this.meanNext[i]:0;
    this.meanLag[i]+=dx/pairs;this.meanNext[i]+=dy/pairs;
    this.ssLag[i]+=dx*(this.previous[i]-this.meanLag[i]);
    this.ssNext[i]+=dy*(next[i]-this.meanNext[i]);this.cross[i]+=dx*(next[i]-this.meanNext[i]);
  }
  this.previous=next;this.current=request.slice();this.retail.observe([request[0]]);this.age++;
 }
 features(){
  const count=Math.max(this.age-2,1),variance=this.ssLag.map((x,i)=>Math.max((x+this.ssNext[i])/(2*count),SIG**2));
  const precision=this.ssLag.map((x,i)=>x+2*variance[i]);const [r,u]=this.retail.features();
  const x=[(this.current[0]-MU)/SIG,...variance.map((v,i)=>this.age>1?(this.current[i+1]-MU)/Math.sqrt(v):0)];
  const rho=[r[0],...this.cross.map((c,i)=>c/precision[i])].map(x=>clamp(x,-.99,.99));
  const unc=[u[0],...variance.map((v,i)=>Math.sqrt(v/precision[i]))];
  return x.map((v,i)=>toF([v,rho[i],unc[i],v*rho[i],v*rho[i]**2,v*rho[i]**3]));
 }
}
class Inventory{
 constructor(paths){this.paths=paths;this.period=1;this.inventory=2*MU-paths[0];this.arrival=0;this.pipeline=0;this.estimator=new CLS(1);this.estimator.observe([this.demand])}
 get demand(){return this.paths[this.period-1]}
 get position(){return this.inventory+this.pipeline}
 costs(){return [[HOLD*Math.max(0,this.inventory)],[BACK*Math.max(0,-this.inventory)]]}
 advance(q){this.arrival=this.pipeline;this.pipeline=q[0];this.period++;this.inventory+=this.arrival-this.demand;this.estimator.observe([this.demand])}
}
class Chain{
 constructor(paths){this.paths=paths;this.period=0;this.stock=Array(3).fill(2*MU);this.backlog=z(3);this.unshipped=z(3);this.shipment=z(3);this.last_order=z(3);this.estimator=new CLS(1);this.settle(z(3))}
 get demand(){return this.paths[this.period-1]}
 settle(order){
  this.period++;const oldU=this.unshipped.slice();
  this.arrival=[this.shipment[1],this.shipment[2],this.last_order[2]];
  this.available=this.stock.map((s,i)=>s+this.arrival[i]);
  this.request=[this.demand,order[0],order[1]];
  const reverse=Math.max(-this.demand,0),canceled=Math.min(this.backlog[0],reverse),returned=reverse-canceled;
  const oldNeed=[this.backlog[0]-canceled,oldU[1],oldU[2]],newNeed=this.request.map(x=>Math.max(x,0));
  const available=this.available.slice();available[0]+=returned;
  const oldShip=oldNeed.map((x,i)=>Math.min(x,available[i])),newShip=newNeed.map((x,i)=>Math.min(x,available[i]-oldShip[i]));
  this.shipment=oldShip.map((x,i)=>x+newShip[i]);this.stock=available.map((x,i)=>x-this.shipment[i]);
  this.unshipped=oldNeed.map((x,i)=>x-oldShip[i]+newNeed[i]-newShip[i]);
  this.backlog=[this.unshipped[0],oldU[1],oldU[2]];this.last_order=order.slice();
  this.outstanding=[this.shipment[1]+this.unshipped[1],this.shipment[2]+this.unshipped[2],order[2]];
  this.position=this.stock.map((x,i)=>x-this.unshipped[i]+this.outstanding[i]);
  this.estimator.observe([this.demand]);
 }
 costs(){return [this.stock.map(x=>HOLD*x),this.backlog.map(x=>BACK*x)]}
 advance(q){this.settle(q);for(const x of [...this.stock,...this.unshipped,...this.shipment])if(x< -1e-8)throw Error('物理库存校验失败')}
}
function physical(env,pending){return [0,1,2].map(i=>toF([env.stock[i],env.backlog[i],env.unshipped[i],env.arrival[i]-MU,env.shipment[i]-MU,env.request[i]-MU,env.last_order[i]-MU,pending[i]-MU].map(x=>x/MU)))}
function globalObs(env){
 const [r,u]=env.estimator.features(),x=(env.demand-MU)/SIG,rho=r[0];
 return toF([x,rho,u[0],x*rho,x*rho**2,x*rho**3,...physical(env,env.outstanding).flat()]);
}
function basis(stats){
 const [x,r,u,xr,xr2,xr3]=stats;
 return toF([1,r,F(r*r),u,x,xr,xr2,xr3,Math.abs(x)]);
}
function structure(net,stats,i){const b=basis(stats),w=net['coefficients.weight'].data;let v=0;for(let j=0;j<9;j++)v+=b[j]*w[j*3+i];return F(v)}
function gru(net,obs,h){
 const gi=layer(obs,net,'gru_input'),gh=layer(h,net,'gru_hidden');
 return h.map((prev,j)=>{
  const n=h.length,r=F(sigmoid(F(gi[j]+gh[j]))),update=F(sigmoid(F(gi[j+n]+gh[j+n])));
  const next=F(Math.tanh(F(gi[j+2*n]+F(r*gh[j+2*n]))));
  return F(F((1-update)*next)+F(update*prev));
 });
}
function makePolicy(name,models){
 if(name==='base')return env=>[Math.max(0,BASE-env.position)];
 if(name==='sac'){
  const {actor,config}=models.sac;return env=>{
   const [r,u]=env.estimator.features(),x=F((env.demand-MU)/SIG),rho=F(r[0]),unc=F(u[0]);
   const obs=toF([rho,unc,F(rho*rho),F(rho**3)]);
   const y=layer(silu(layer(silu(layer(obs,actor,'net.0')),actor,'net.2')),actor,'net.4');
   const loc=F(F(y[0]+F(y[1]*x))/5);
   return [Math.max(0,LEAD*MU+config.span*F(Math.tanh(loc))-env.position)];
  }
 }
 if(name==='pout'){
  const estimator=new CLS(3),safety=[9,6,8],gain=[0,.9375,1.25],adj=[.48750000000000004,.8625,.8625];
  return env=>{estimator.observe(env.request);const [r]=estimator.features();return r.map((rr,i)=>{const rho=clamp(rr,-.95,.95),shift=(rho+rho*rho)*(env.request[i]-MU),target=LEAD*MU+safety[i]+gain[i]*shift;return Math.max(0,MU+adj[i]*(target-env.position[i]-MU));})}
 }
 const {actor,config}=models[name];
 if(name==='A'){
  return env=>{
   const obs=globalObs(env),encoded=tanh(layer(obs,actor,'encoder.0'));
   return [0,1,2].map(i=>{
    const latent=F(layer(tanh(layer([...encoded,...role(i)],actor,'head.0')),actor,'head.2')[0]+structure(actor,obs,i));
    const residual=3*config.action_scale*F(Math.tanh(F(latent/3)));
    const target=MU*(LEAD+config.echelon_spacing*i)+SIG*config.reserve[i]+residual;
    return Math.max(0,target-sum(env.position.slice(0,i+1)));
   });
  }
 }
 const stats=new DemandStats(),pending=z(3),hidden=Array.from({length:3},()=>z(config.hidden));
 const net={...actor};
 if(name==='D'){
  net['gru_input.weight']=actor['gru.weight_ih_l0'];net['gru_input.bias']=actor['gru.bias_ih_l0'];
  net['gru_hidden.weight']=actor['gru.weight_hh_l0'];net['gru_hidden.bias']=actor['gru.bias_hh_l0'];
 }
 return env=>{
  for(let i=0;i<3;i++)pending[i]+=env.last_order[i]-env.arrival[i];
  stats.observe(env.request);
  const sf=stats.features(),pf=physical(env,pending),obs=sf.map((a,i)=>[...a,...pf[i]]);
  return obs.map((o,i)=>{
   let encoded=tanh(layer(name==='B'?obs.flat():o,net,'encoder.0'));
   if(name==='D'){
    hidden[i]=gru(net,o,hidden[i]);const projected=layer(hidden[i],net,'memory_projection');encoded=encoded.map((v,j)=>F(v+projected[j]));
   }
   const mean=F(layer(tanh(layer([...encoded,...role(i)],net,'head.0')),net,'head.2')[0]+structure(net,o,i));
   return Math.max(0,BASE+3*config.action_scale*Math.tanh(mean/3)-(env.stock[i]+pending[i]-env.unshipped[i]));
  });
 };
}
export class Board{
 constructor(models,cfg,side,paths){
  this.cfg=cfg;this.side=side;this.single=cfg.mode==='single';this.n=this.single?1:3;
  this.env=this.single?new Inventory(paths):new Chain(paths);this.policy=makePolicy(side.policy,models);this.history=[];this.lastOrder=z(this.n);this.capture();
 }
 get period(){return this.env.period}
 human(){const c=this.side.control||'none';if(c==='none')return [];if(c==='all')return names.slice(0,this.n).map((_,i)=>i);return [['retailer','distributor','manufacturer'].indexOf(c)]}
 validate(value){const obj={};for(const i of this.human()){
  const raw=value?.[i],q=Number(raw);if(raw===undefined||String(raw).trim()===''||!Number.isFinite(q)||q<0||q>100000)throw Error('请输入0–100000之间的有效订货数量');obj[i]=q
 }return obj}
 decide(manual={}){
  const q=this.policy(this.env);for(const [i,v] of Object.entries(manual))q[i]=v;
  if(q.some(x=>!Number.isFinite(x)||x<0))throw Error('策略返回非法订单');
  return this.cfg.integer?q.map(half):q;
 }
 advance(q){this.history.at(-1).orders=q.slice();this.lastOrder=q.slice();this.env.advance(q);this.capture()}
 capture(){
  const e=this.env,n=this.n,stocks=this.single?[Math.max(e.inventory,0)]:e.stock,backlog=this.single?[Math.max(-e.inventory,0)]:e.backlog;
  const pending=this.single?[e.pipeline]:e.outstanding,arr=this.single?[e.arrival]:e.arrival,ship=this.single?[0]:e.shipment,request=this.single?[e.demand]:e.request;
  const [h,b]=e.costs(),prev=this.history.at(-1);
  const ch=h.map((v,i)=>v+(prev?.cum_holding[i]||0)),cb=b.map((v,i)=>v+(prev?.cum_backlog[i]||0));
  const nodes=stocks.map((v,i)=>({name:names[i],stock:v,backlog:backlog[i],pending:pending[i],arrival:arr[i],shipment:ship[i],request:request[i],last_order:this.lastOrder[i],holding:h[i],backlog_cost:b[i]}));
  this.history.push({period:e.period,demand:e.demand,nodes,orders:null,holding:sum(h),backlog:sum(b),period_cost:sum(h)+sum(b),cum_holding:ch,cum_backlog:cb,cum_cost:sum(ch)+sum(cb)});
 }
 public(){const c=this.side.control||'none',label=c==='none'?labels[this.side.policy]:c==='all'?'纯人工':'人工接管 · '+names[this.human()[0]];return {label,policy:labels[this.side.policy],control:c,human:this.human(),history:this.history}}
}
function makePath(cfg){
 // Mulberry32 + Box-Muller. The Web demonstration seed stream is distinct
 // from NumPy PCG64 in the local Python app, and never reused as formal tests.
 let seed=cfg.seed>>>0;function rng(){seed=(seed+0x6D2B79F5)>>>0;let t=seed;t=Math.imul(t^(t>>>15),t|1);t^=t+Math.imul(t^(t>>>7),t|61);return ((t^(t>>>14))>>>0)/4294967296}
 let centered=0,path=[];
 for(let i=0;i<cfg.periods;i++){const u=Math.max(rng(),1e-12),v=rng(),eps=SIG*Math.sqrt(-2*Math.log(u))*Math.cos(2*Math.PI*v);centered=cfg.rho*centered+eps;const demand=MU+centered;path.push(cfg.integer?half(demand):demand)}
 return path;
}
function normalize(raw){
 const mode=raw.mode, rho=Number(raw.rho),periods=Number(raw.periods),seed=Number(raw.seed);
 if(!['single','chain'].includes(mode)||![-.9,-.6,0,.6,.9].includes(rho)||!Number.isInteger(periods)||periods<10||periods>600||!Number.isInteger(seed)||seed<0||seed>4294967295||typeof raw.integer!=='boolean')throw Error('实验设置无效');
 const allowed=mode==='single'?['base','sac']:['pout','A','B','C','D'],controls=mode==='single'?['none','all','retailer']:['none','all','retailer','distributor','manufacturer'];
 if(!Array.isArray(raw.sides)||raw.sides.length!==2||raw.sides.some(s=>!allowed.includes(s.policy)||!controls.includes(s.control)))throw Error('模式与策略不匹配');
 return {mode,rho,periods,seed,integer:raw.integer,sides:raw.sides.map(s=>({...s}))};
}
export class Game{
 constructor(models,raw,paths){this.config=normalize(raw);this.id='web-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2);const p=paths||makePath(this.config);this.boards=this.config.sides.map(s=>new Board(models,this.config,s,p.slice()))}
 get period(){return this.boards[0].period}
 get done(){return this.period===this.config.periods}
 step(expected,manual){if(Number(expected)!==this.period)throw Error('期次变化，请重新操作');if(this.done)throw Error('本局已完成');const m=this.boards.map((b,i)=>b.validate(manual?.[i]));const q=this.boards.map((b,i)=>b.decide(m[i]));this.boards.forEach((b,i)=>b.advance(q[i]))}
 public(){return {id:this.id,config:this.config,period:this.period,done:this.done,boards:this.boards.map(b=>b.public())}}
}
let modelsPromise=null,game=null;
export async function localRequest(path,data){
 if(!modelsPromise)modelsPromise=fetch('./weights.json').then(r=>{if(!r.ok)throw Error('冻结权重加载失败');return r.json()}).then(decodeModels);
 const models=await modelsPromise;
 if(path==='/api/meta')return {rhos:[-.9,-.6,0,.6,.9],mu:MU,sigma:SIG,lead:LEAD,holding:HOLD,backlog:BACK,policies:labels,model_steps:{sac:60000,A:2560000,B:2816000,C:2355200,D:716800}};
 if(path==='/api/new'){game=new Game(models,data);return game.public()}
 if(path==='/api/step'){if(!game||data.id!==game.id)throw Error('本局不存在；请重新开始');game.step(data.period,data.orders);return game.public()}
 throw Error('未知接口');
}

