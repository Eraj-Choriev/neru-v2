const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
function context(files, extra={}) {
 const c=vm.createContext({console:{log(){},warn(){},error(){}},setTimeout,clearTimeout,AbortController,Intl,Date,
 window:{dispatchEvent(){}},CustomEvent:class{},...extra});
 for(const f of files) vm.runInContext(fs.readFileSync(f,'utf8'),c);
 return c;
}
const station={id:1,marker1:'38.5',marker2:'68.7',connectors_info:[]};
test('concurrent station requests share one response; malformed proxy response falls through',async()=>{
 let calls=0;const c=context(['js/api.js'],{fetch:async()=>{calls++;await new Promise(r=>setTimeout(r,5));return {ok:true,json:async()=>calls===1?{error:'upstream'}:{code:200,powers:[station]}}}});
 const results=await vm.runInContext('Promise.all([stationAPI.fetchStations(),stationAPI.fetchStations()])',c);
 assert.equal(calls,2);assert.equal(results[0].length,1);assert.equal(results[1],results[0]);
});
test('normalization rejects invalid locations and handles malformed connectors',()=>{
 const c=context(['js/api.js']);c.raw=station;
 assert.equal(vm.runInContext('stationAPI.normalizeStation({...raw,marker1:"bad"})',c),null);
 assert.equal(vm.runInContext('stationAPI.normalizeStation({...raw,connectors_info:{}}).totalConnectors',c),0);
 assert.equal(vm.runInContext('stationAPI.normalizeStation({...raw,connectors_info:[null,{status:"Start charging",charging_level:130}]}).connectors[0].chargeLevel',c),100);
});
function router(){let resolvers=[];const c=context(['js/router.js'],{
 geoLocation:{getPosition:()=>({isLocated:true,lat:38,lng:68})},ui:{showToast(){},showRoutePanel(){},hideRoutePanel(){}},i18n:{t:x=>x},stationMap:{drawOSRMRoute(){},clearHighlight(){}}});
 c.pending=()=>new Promise(r=>resolvers.push(r));vm.runInContext('stationRouter._fetch=pending',c);
 return {c,resolvers,reply:{routes:[{geometry:{coordinates:[[68,38],[69,39]]},distance:100,duration:30}]}};
}
test('cancelled route cannot reappear after delayed response',async()=>{
 const {c,resolvers,reply}=router();const pending=vm.runInContext('stationRouter.routeTo({id:1,lat:39,lng:69})',c);
 vm.runInContext('stationRouter.clear()',c);resolvers[0](reply);await pending;
 assert.equal(vm.runInContext('stationRouter.activeRoute',c),null);
});
test('latest destination wins when route responses arrive out of order',async()=>{
 const {c,resolvers,reply}=router();const a=vm.runInContext('stationRouter.routeTo({id:1})',c);const b=vm.runInContext('stationRouter.routeTo({id:2})',c);
 resolvers[1](reply);await b;resolvers[0](reply);await a;
 assert.equal(vm.runInContext('stationRouter.activeRoute.station.id',c),2);
});
test('schedule validates hours; midnight closing does not mean 24/7',()=>{
 const c=context(['js/ui.js']);
 assert.equal(vm.runInContext('parseSchedule("08:00–24:00").is24',c),false);
 assert.equal(vm.runInContext('parseSchedule("00:00–24:00").is24',c),true);
 assert.equal(vm.runInContext('parseSchedule("99:00–24:00")',c),null);
});
test('offline shell includes every local script and stylesheet from HTML',()=>{
 const html=fs.readFileSync('index.html','utf8'); const sw=fs.readFileSync('sw.js','utf8');
 for(const match of html.matchAll(/(?:src|href)="((?:js|css)\/[^" ]+)"/g)) assert.ok(sw.includes('/'+match[1]),match[1]);
});
test('failed station refresh preserves the last successful timestamp',async()=>{
 const c=context(['js/api.js'],{fetch:async()=>({ok:false})});
 vm.runInContext('stationAPI.stations=[{id:7}];stationAPI.lastFetch=new Date(123)',c);
 const r=await vm.runInContext('stationAPI.fetchStations()',c);
 assert.equal(r[0].id,7);assert.equal(vm.runInContext('stationAPI.lastFetch.getTime()',c),123);
});
test('refresh of old route cannot overwrite a newly selected destination',async()=>{
 const {c,resolvers,reply}=router();let a=vm.runInContext('stationRouter.routeTo({id:1})',c);resolvers[0](reply);await a;
 const refresh=vm.runInContext('stationRouter.refreshFromCurrent()',c);
 const next=vm.runInContext('stationRouter.routeTo({id:2})',c);resolvers[2](reply);await next;resolvers[1](reply);await refresh;
 assert.equal(vm.runInContext('stationRouter.activeRoute.station.id',c),2);
});
test('nearest search does not turn the fallback city centre into a GPS fix',async()=>{
 let markers=0,warnings=0;
 const c=context(['js/app.js'],{document:{addEventListener(){}},ui:{statsMode:'ev',showLoading(){},hideLoading(){},showToast(){warnings++;}},geoLocation:{getUserLocation:async()=>{throw Error('denied')},getPosition:()=>({lat:38,lng:68,isLocated:false})},stationAPI:{fetchStations:async()=>[]},stationMap:{setUserLocation(){markers++;}},i18n:{t:x=>x}});
 await vm.runInContext('app.handleFindNearest()',c);assert.equal(markers,0);assert.equal(warnings,1);
});
test('parking retries after failure even when stale zones are in memory',async()=>{
 let calls=0;const c=context(['js/api.js','js/parking.js'],{localStorage:{getItem:()=>null,setItem(){}},fetch:async()=>{calls++;return {ok:true,json:async()=>({code:200,parks:[{id:1,marker1:'38.5',marker2:'68.7'}]})}}});
 vm.runInContext('parkingAPI.zones=[{id:"old"}];parkingAPI.lastFetch=new Date();parkingAPI.lastError=new Error("offline");parkingAPI.normalizeZone=raw=>({id:raw.id})',c);
 const r=await vm.runInContext('parkingAPI.fetchZones()',c);assert.equal(calls,1);assert.equal(r[0].id,1);assert.equal(vm.runInContext('parkingAPI.lastError',c),null);
});
test('parking session initializes once across reload attempts',async()=>{
 let inits=0;const c=context(['js/app.js'],{document:{addEventListener(){}},parkingSession:{init(){inits++;}},parkingAPI:{fetchZones:async()=>[],getRegions:()=>[]},ui:{renderParkingRegions(){}}});
 await vm.runInContext('app.loadParking()',c);await vm.runInContext('app.loadParking()',c);assert.equal(inits,1);
});

test('data warning waits for stale station data and distinguishes feeds',()=>{
 const stationAPI={lastError:new Error('network'),lastFetch:new Date()};
 const parkingAPI={lastError:null,lastFetch:new Date()};
 const c=context(['js/app.js'],{document:{addEventListener(){}},stationAPI,parkingAPI,PARKING_CACHE_TTL:86400000});
 assert.equal(vm.runInContext('app.getDataStatusKey()',c),null);
 stationAPI.lastFetch=new Date(Date.now()-91000);
 assert.equal(vm.runInContext('app.getDataStatusKey()',c),'stationsUnavailable');
 stationAPI.lastError=null;parkingAPI.lastError=new Error('network');parkingAPI.lastFetch=null;
 assert.equal(vm.runInContext('app.getDataStatusKey()',c),'parkingUnavailable');
 stationAPI.lastError=new Error('network');
 assert.equal(vm.runInContext('app.getDataStatusKey()',c),'dataUnavailable');
 vm.runInContext('app._mapStatusKey="mapUnavailable"',c);
 assert.equal(vm.runInContext('app.getDataStatusKey()',c),'mapUnavailable');
});

test('a route request locates the user and starts live tracking, even after "find nearest" without consent',async()=>{
 let tracking=0,routed=0,closed=0,toast=null;
 const geo={isLocated:false,userAccuracy:12,userHeading:null,getUserLocation:async()=>{geo.isLocated=true;return {lat:38.56,lng:68.77};},getPosition:()=>({isLocated:geo.isLocated,lat:38.56,lng:68.77})};
 const c=context(['js/app.js'],{document:{addEventListener(){},getElementById:()=>null},localStorage:{getItem:()=>null,setItem(){}},
  geoLocation:geo,stationAPI:{getStationById:id=>({id,lat:38.57,lng:68.79})},
  ui:{sidebarOpen:false,closeSidebar(){},showToast(m){toast=m;}},i18n:{t:k=>k},
  stationRouter:{activeRoute:null,async routeTo(s){routed++;this.activeRoute={station:s};}},
  stationMap:{popupId:'7',setUserLocation(){},closePopup(){closed++;}}});
 vm.runInContext('app.startLiveTracking=()=>{__t()}',Object.assign(c,{__t:()=>tracking++}));
 await vm.runInContext('app.handleRouteRequest({stationId:7})',c);
 assert.equal(routed,1);assert.equal(tracking,1,'live tracking must start');assert.equal(closed,1,'the routed station card closes');
 // No location at all: no route, a clear message.
 geo.isLocated=false;geo.getUserLocation=async()=>{throw new Error('denied');};routed=0;
 await vm.runInContext('app.handleRouteRequest({stationId:7})',c);
 assert.equal(routed,0);assert.equal(toast,'locationUnavailable');
});

test('every rule that shows a modal keeps a [hidden] guard of equal weight', () => {
 // A `display:` rule on .an-modal outranks the UA `[hidden]{display:none}`
 // unless a guard with the same selector prefix exists: the closed sheet
 // then sits invisibly over the whole app and swallows every tap.
 const css = fs.readFileSync('css/style.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
 for (const m of css.matchAll(/([^{}]*\.an-modal)\s*\{([^}]*)\}/g)) {
  if (!/(^|;|\s)display\s*:/.test(m[2])) continue;
  for (const sel of m[1].split(',').map(x => x.trim()).filter(x => x.endsWith('.an-modal'))) {
   const guard = sel + '[hidden]';
   const re = new RegExp(guard.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{[^}]*display\\s*:\\s*none');
   assert.ok(re.test(css), 'missing guard: ' + guard);
  }
 }
});
