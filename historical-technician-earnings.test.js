'use strict';
const assert=require('node:assert/strict');
const {registerHistoricalTechnicianEarnings,summarize,exportRows,validDate,sql}=require('./historical-technician-earnings');
const rows=[
{id:1,old_order_id:'1',technician:'Ruben & Co',status:'ACCCOUNT',booked:'2026-11-01',completed:'2026-12-01',share:'12.35',materials:'2.25',review:'',reconciled:true},
{id:2,old_order_id:'2',technician:'Ruben & Co',status:'HOLD',booked:'2026-11-02',completed:null,share:null,materials:null,review:'missing_source_evidence',reconciled:true},
{id:3,old_order_id:'3',technician:'=unsafe',status:'CANCELLED',booked:'2026-11-02',completed:null,share:'0.00',materials:'0.00',review:'',reconciled:false},
{id:4,old_order_id:'4',technician:'<script>',status:'ACCCOUNT',booked:'2026-11-03',completed:'2026-11-04',share:'-3.00',materials:null,review:'',reconciled:false}
];
const {total,groups}=summarize(rows);
assert.equal(total.jobs,3); assert.equal(total.share,935);assert.equal(total.materials,225);assert.equal(total.withoutShare,1);assert.equal(total.withoutMaterials,1);assert.equal(total.exceptions,1);assert.equal(groups[0].jobs,1);
assert.equal(summarize([]).total.jobs,0);
assert(!validDate('2026-02-30'));assert(validDate('2024-02-29'));
assert(exportRows(rows).includes('"\'=unsafe"'));assert(exportRows(rows).includes('"-3.00"'));
assert(!/\b(UPDATE|DELETE|INSERT|CREATE|ALTER|DROP)\b/i.test(sql));
const routes=new Map(), queries=[];
registerHistoricalTechnicianEarnings({get:(p,h)=>routes.set(p,h)},{
pool:{query: async(q,params)=>{queries.push(params);return {rows};}},sharedStyles:()=>'',nav:()=>'',escapeHtml:s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'),currentUserRole:r=>r.role,londonDateParts:()=>({year:2026,month:12,day:31})
});
async function req(path,query={},role='admin'){
const result={status:200,headers:{}};
await routes.get(path)({path,query,role},{status(n){result.status=n;return this;},send(body){result.body=body;return this;},setHeader(k,v){result.headers[k]=v;}});
return result;
}
(async()=>{
const base='/reports/historical-technician-earnings';
assert.equal((await req(base,{},'dispatcher')).status,403);
assert.equal((await req(base,{from:"2026-11-01' OR 1=1"})).status,400);
assert.equal(queries.length,0);
const p=await req(base,{technician:'Ruben & Co'});
assert.equal(p.status,200);assert.deepEqual(queries[0],['2026-11-01','2026-11-30','booking']);
assert(p.body.includes('Ruben &amp; Co'));assert(p.body.includes('&lt;script&gt;'));assert(!p.body.includes('<script>'));assert(p.body.includes('Missing source evidence'));
assert(p.body.includes('/jobs/1/edit'));assert(!p.body.includes('/jobs/3/edit'));
const c=await req(base+'.csv',{basis:'completion',technician:'Ruben & Co'},'manager');
assert.equal(c.status,200);assert.equal(queries[1][2],'completion');
assert(c.body.includes('Ruben & Co'));assert(!c.body.includes('unsafe'));assert.equal(c.headers['Content-Type'],'text/csv; charset=utf-8');
console.log('PASS: report math, dates, missing vs zero, permissions, escaping, filters, read-only SQL, CSV.');
})().catch(e=>{console.error(e);process.exitCode=1;});
