const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
function setup() {
  const shapes=[];
  class Shape { constructor(map,options){this.options=options;shapes.push(this);} destroy(){this.destroyed=true;} on(){} }
  const c=vm.createContext({mapgl:{Polyline:Shape,Marker:Shape},window:{matchMedia:()=>({matches:true})},i18n:{t:k=>k}});
  vm.runInContext(fs.readFileSync('js/map.js','utf8')+';this.subject=stationMap;',c);
  const s=c.subject;let loads=0;
  s.stationCluster={load(){loads++;}};s.parkingCluster={load(){}};
  s.map={fitBounds(bounds){s.bounds=bounds;}};
  return {s,shapes,c,loads:()=>loads};
}
const station={id:'1',lat:38.5,lng:68.7,freeConnectors:2,totalConnectors:2,maxChargeLevel:0};
test('identical station snapshots do not reload the cluster; changed status does',()=>{
  const {s,loads}=setup();s.renderStations([station]);s.renderStations([{...station}]);assert.equal(loads(),1);
  s.renderStations([{...station,freeConnectors:0}]);assert.equal(loads(),2);
  s.setStationsVisible(false);s.renderStations([station]);assert.equal(loads(),3);
  s.setStationsVisible(true);assert.equal(loads(),4);
});
function statusSetup(MapClass,notices=[]) {
  const events=[];
  class CustomEvent { constructor(type,init){this.type=type;this.detail=init.detail;} }
  const c=vm.createContext({console:{error(){}},CustomEvent,setTimeout:fn=>fn(),document:{getElementById:()=>({querySelectorAll:()=>notices})},i18n:{t:k=>k},
    window:{matchMedia:()=>({matches:false}),NUR_MAP_CONFIG:{key:'k',center:[68,38]},dispatchEvent:e=>events.push([e.type,e.detail.key])}});
  if(MapClass)c.mapgl={Map:MapClass};
  vm.runInContext(fs.readFileSync('js/map.js','utf8')+';this.subject=stationMap;',c);
  return {s:c.subject,events};
}
test('a rejected 2GIS key is reported once and a later styleload does not hide it',()=>{
  const handlers={};
  const {s,events}=statusSetup(class { on(type,fn){handlers[type]=fn;} });
  s._bindTrafficToggle=()=>{throw Error('stop here')}; // handlers must be bound before anything else
  assert.throws(()=>s.init('map'),/stop here/);
  s._statusKey=null;events.length=0;
  handlers.error({type:'invalidtilekey'});handlers.error({type:'invalidtilekey'});handlers.styleload();
  assert.deepEqual(events,[['mapStatus','mapUnavailable']]);
});
test('the SDK\'s own invalid-key text is hidden without touching the rest of the map',()=>{
  const handlers={},el=(text,parent,kids=0)=>({textContent:text,parentElement:parent,childElementCount:kids,style:{}});
  const root=el('',null,3),wrap=el('Your MapGL key is invalid.',root,1);
  const text=el('Your MapGL key is invalid.',wrap),other=el('2GIS',root);
  const {s}=statusSetup(class { on(type,fn){handlers[type]=fn;} },[root,wrap,text,other]);
  s._bindTrafficToggle=()=>{throw Error('stop here')};
  assert.throws(()=>s.init('map'));handlers.error({type:'invalidtilekey'});
  assert.equal(wrap.style.display,'none');
  assert.equal(root.style.display,undefined);assert.equal(other.style.display,undefined);
});
test('a failed style clears after a successful one; a lost WebGL context is reported; raster noise is not',()=>{
  const handlers={};
  const {s,events}=statusSetup(class { on(type,fn){handlers[type]=fn;} });
  s._bindTrafficToggle=()=>{throw Error('stop here')};
  assert.throws(()=>s.init('map'));s._statusKey=null;events.length=0;
  handlers.error({type:'rasterTileLoadError'});assert.equal(events.length,0);
  handlers.error({type:'styleloaderror'});handlers.styleload();handlers.error({type:'webglcontextlost'});
  assert.deepEqual(events.map(e=>e[1]),['mapLoadFailed',null,'mapRenderFailed']);
});
test('init still throws, and says whether the loader or the renderer failed',()=>{
  const missing=statusSetup(null);assert.throws(()=>missing.s.init('map'));
  assert.deepEqual(missing.events,[['mapStatus','mapLoadFailed']]);
  const noWebgl=statusSetup(class { constructor(){throw Error('insufficient WebGL support');} });
  assert.throws(()=>noWebgl.s.init('map'),/WebGL/);
  assert.deepEqual(noWebgl.events,[['mapStatus','mapRenderFailed']]);
});
test('routes use MapGL longitude-first geometry and named bounds; unchanged reroutes reuse shapes',()=>{
  const {s}=setup();const coords=[[38,68],[39,69]];s.drawOSRMRoute(coords,station);
  assert.deepEqual(JSON.parse(JSON.stringify(s.routeLine.options.coordinates)),[[68,38],[69,39]]);
  assert.deepEqual(JSON.parse(JSON.stringify(s.bounds)),{southWest:[68,38],northEast:[69,39]});
  const first=s.routeLine;s.drawOSRMRoute(coords,station,false);assert.equal(s.routeLine,first);
  s.drawOSRMRoute([[38.1,68.1],[39,69]],station,false);assert.equal(first.destroyed,true);
});
test('parking refresh reuses geometry and hiding it releases all strips',()=>{
  const {s}=setup();const zones=[{id:1,lat:38.5,lng:68.7,a:[38.5,68.7],b:[38.6,68.8]}];
  s.parkingVisible=true;s.renderParkingZones(zones);const first=s.parkingLines[0];
  s.renderParkingZones(zones);assert.equal(s.parkingLines[0],first);
  s.parkingVisible=false;s._syncParking();assert.equal(first.destroyed,true);assert.equal(s.parkingLines.length,0);
});

function spiderSetup(width,height,origin=[width/2,height/2]) {
  const {s,c}=setup();
  c.setTimeout=()=>0; // the pan fallback timer; moveend is driven by hand
  const element=()=>({style:{},append(){},setAttribute(){},querySelectorAll(){return []},remove(){this.removed=true;}});
  c.document={createElement:element,createElementNS:element,querySelector:selector=>({getBoundingClientRect:()=>selector==='.header'?{bottom:112}:{top:height-82,height:64}})};
  s.container={getBoundingClientRect:()=>({left:0,top:0,width,height,bottom:height}),parentNode:{append(){}}};
  s.map.project=()=>origin;
  return {s,c};
}
const group=(s,n)=>{
  const stations=Array.from({length:n},(_,i)=>({...station,id:String(i)}));
  s.stations=new Map(stations.map(x=>[x.id,x]));
  return stations.map(x=>({coordinates:[x.lng,x.lat],userData:{id:x.id}}));
};

test('a group opens as a compact web: no overlaps, hub clear, tighter than the old single circle',()=>{
  for (const n of [2,5,8,12,14,16,20]) {
    const {s}=spiderSetup(414,896);
    s._openGroup(group(s,n),false);
    const [ox,oy]=s._spider.origin;
    const layout=s._spiderLayout(n);
    const pts=[...s._spider.positions.values()];
    assert.equal(pts.length,n);
    for (const [i,p] of pts.entries()) {
      const r=Math.hypot(p[0]-ox,p[1]-oy);
      assert.ok(r>=21.5+layout.size/2+6,`n=${n}: marker ${i} touches the hub`);
      for (const q of pts.slice(i+1)) assert.ok(Math.hypot(p[0]-q[0],p[1]-q[1])>=layout.size+5.9,`n=${n}: markers overlap`);
    }
    // The previous layout put 12 markers on a 100px ring and 20 on 134px.
    assert.ok(layout.extent<=(n<=8?73.5:n<=12?100:126),`n=${n}: web too wide (${layout.extent})`);
  }
});

test('the hub sits exactly on the cluster, never nudged beside it',()=>{
  const {s}=spiderSetup(414,896,[207.25,401.5]);
  s._openGroup(group(s,12),false);
  assert.deepEqual([...s._spider.origin],[207.25,401.5]);
  assert.match(s._spider.hub.style.cssText,/left:207\.25px;top:401\.5px/);
});

test('a web that would spill off-screen pans the map, then opens over the moved cluster',()=>{
  const {s}=spiderSetup(390,844,[20,300]);
  let center=null,handlers={};
  Object.assign(s.map,{getCenter:()=>[68.7,38.5],unproject:p=>p,setCenter(c){center=c;},on(ev,fn){handlers[ev]=fn;},off(ev){delete handlers[ev];}});
  s._openGroup(group(s,8),false);
  assert.equal(s._spider,undefined,'must not open before the camera moves');
  assert.ok(center&&center[0]<20,'map must move so the cluster comes right');
  s.map.project=()=>[120,300];
  handlers.moveend();
  assert.deepEqual([...s._spider.origin],[120,300]);
  assert.equal(handlers.moveend,undefined,'listener removed');
});

test('landscape phones still fit 20 markers by shrinking them, all inside the usable area',()=>{
  const {s}=spiderSetup(896,414,[448,226]);
  s._openGroup(group(s,20),false);
  assert.ok(s._spider,'opened without needing a pan');
  for (const p of s._spider.positions.values()) assert.ok(p[0]>=8&&p[0]<=888&&p[1]>=120&&p[1]<=324,`outside: ${p}`);
  const layer=s._spider.element;s._closeSpider();assert.equal(layer.removed,true);assert.equal(s._spider,null);
});

test('closing a spider cancels pending reveal animations and is safe to repeat',()=>{
  const {s}=setup();let cancelled=0,removed=0;
  s._spider={animations:[{cancel(){cancelled++;}},{cancel(){cancelled++;}}],reveal:[],element:{style:{},querySelectorAll(){return []},remove(){removed++;}}};
  s._closeSpider();s._closeSpider();
  assert.equal(cancelled,2);assert.equal(removed,1);assert.equal(s._spider,null);
});

test('a six-station cluster opens directly without a second zoom',()=>{
 const {s,c}=setup();let handler,opened=0,zoomed=0;
 c.mapgl.Clusterer=class {on(event,fn){handler=fn;} getClusterExpansionZoom(){return 17;}};
 s.map={getZoom:()=>13,setCenter(){zoomed++},setZoom(){zoomed++}};
 s._openGroup=(data)=>{opened=data.length};
 s._cluster(false);
 handler({target:{type:'cluster',data:Array.from({length:6},(_,i)=>({coordinates:[i,i]}))},lngLat:[0,0]});
 assert.equal(opened,6);assert.equal(zoomed,0);
});

// ---- Station card ----
function cardSetup(extra={}) {
  const {s,c}=setup();
  const free=x=>x.connectors.find(p=>p.isAvailable)||null;
  c.i18n.getLang=()=>'ru';
  Object.assign(c,{stationFinder:{getRecommendedConnector:free},
    powerMeter:{TOP_UP_KWH:30,expected:()=>({kw:41,basis:'measured',n:5,rated:120,plugs:2,minutes:44}),basisText:x=>`${x.basis}: ${x.n}`,
      plug:(_,p)=>p.id===1?{kw:36,to80:52}:null},...extra});
  return {s,c};
}
const plug=(id,status,chargeLevel=0)=>({id,status,chargeLevel,isAvailable:status==='Available',isCharging:status==='Charging',isStarting:status==='Start charging'});
const cardStation=(connectors,more={})=>{const freeConnectors=connectors.filter(p=>p.isAvailable).length;
  return {id:'7',name:'citypower',address:'citypower',lat:38.5,lng:68.7,tariff:1.56,schedule:'',connectors,freeConnectors,totalConnectors:connectors.length,...more};};
const rowOf=(html,id)=>html.split('<li ').find(row=>row.includes(`connectorLabel ${id}<`));

test('the card keeps what a plug gives apart from what the whole station has',()=>{
  const {s}=cardSetup();const html=s.buildPopup(cardStation([plug(1,'Charging',28),plug(2,'Charging',52)]));
  const [plugSide,stationSide]=html.split('st-power-side');
  assert.match(plugSide,/pwPerPlug[\s\S]*≈41 [\s\S]*measured: 5/);assert.doesNotMatch(plugSide,/120/);
  assert.match(stationSide,/<dt>stWhole<\/dt><dd>120 kwUnit/);
});
test('each plug shows its own state, level, power and time to 80 %; unknown is never 0 %',()=>{
  const {s}=cardSetup();
  const html=s.buildPopup(cardStation([plug(1,'Charging',28),plug(2,'Charging',52),plug(3,'Charging',0),plug(4,'Available'),plug(5,'Start charging'),plug(6,'Broken')]));
  assert.match(rowOf(html,1),/data-state="charging"[\s\S]*aria-valuenow="28"[\s\S]*--level:28[\s\S]*≈36 kwUnit[\s\S]*pwTo80/);
  assert.match(rowOf(html,2),/data-pending[\s\S]*pwMeasuring[\s\S]*hidden/);
  assert.match(rowOf(html,3),/data-state="charging"/);assert.doesNotMatch(rowOf(html,3),/%|progressbar/);
  assert.match(rowOf(html,4),/data-state="free" data-target[\s\S]*available[\s\S]*recommendedConnector/);
  assert.match(rowOf(html,5),/startCharging/);assert.match(rowOf(html,6),/data-state="busy"[\s\S]*occupied/);
});
test('the header state and the route button follow the live status',()=>{
  const {s}=cardSetup();const state=html=>html.match(/st-status" data-state="(\w+)"/)[1];
  const busy=s.buildPopup(cardStation([plug(1,'Charging',28)]));
  assert.equal(state(busy),'busy');assert.match(busy,/data-action="route"[^>]*disabled/);
  const partial=s.buildPopup(cardStation([plug(1,'Charging',28),plug(2,'Available')]));
  assert.equal(state(partial),'partial');assert.match(partial,/data-station-id="7" data-connector-id="2"/);assert.doesNotMatch(partial,/disabled/);
  assert.equal(state(s.buildPopup(cardStation([plug(1,'Available')]))),'free');
  assert.equal(state(s.buildPopup(cardStation([plug(1,'Available')],{isClosed:true}))),'off');
  const offline=s.buildPopup(cardStation([],{isOffline:true,lastSeen:Date.UTC(2026,11,28)}));
  assert.equal(state(offline),'off');assert.doesNotMatch(offline,/data-action="route"/);assert.match(offline,/google\.com\/maps/);
});
test('names from the feed cannot inject markup into the card',()=>{
  const {s}=cardSetup();
  const html=s.buildPopup(cardStation([plug('"><img src=x>','Available')],{name:'<img src=x>',address:'"<b>',schedule:'<i>'}));
  assert.doesNotMatch(html,/<img|<b>|<i>/);
});
test('a refresh moves the charge bar it already has; a changed structure is replaced',()=>{
  class Node {
    constructor(name,attrs={},kids=[]){this.nodeName=name;this.nodeType=1;this.map=new Map(Object.entries(attrs));this.childNodes=kids;kids.forEach(k=>{k.parent=this;});}
    get attributes(){return [...this.map].map(([name,value])=>({name,value}));}
    hasAttribute(n){return this.map.has(n);} getAttribute(n){return this.map.get(n)??null;}
    setAttribute(n,v){this.map.set(n,v);} removeAttribute(n){this.map.delete(n);}
    isEqualNode(o){const flat=x=>JSON.stringify([x.nodeName,[...x.map],x.childNodes.map(flat)]);return flat(this)===flat(o);}
    replaceWith(o){this.parent.childNodes[this.parent.childNodes.indexOf(this)]=o;o.parent=this.parent;}
  }
  const {c}=setup();const patch=vm.runInContext('patchNode',c);
  const row=(level,extra=[])=>new Node('LI',{},[new Node('DIV',{style:`--level:${level}`},[new Node('I')]),...extra]);
  const list=new Node('UL',{},[row(28),row(52)]);const [first,second]=list.childNodes,bar=first.childNodes[0];
  patch(list,new Node('UL',{},[row(34),row(52,[new Node('P')])]));
  assert.equal(list.childNodes[0],first);assert.equal(first.childNodes[0],bar);assert.equal(bar.getAttribute('style'),'--level:34');
  assert.notEqual(list.childNodes[1],second);assert.equal(list.childNodes[1].childNodes.length,2);
});
