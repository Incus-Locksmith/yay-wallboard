const LEDGER_SQL = "WITH audit AS (\n SELECT DISTINCT ON (old_order_id) old_order_id, details\n FROM keysportal_sync_audit\n WHERE action='historical_reconciliation_v1'\n AND details->>'report_sha256'='1201d77cc726722af851f65b748145f015d4d955c97c140f074a4b948847781b'\n ORDER BY old_order_id,id DESC\n), source AS (\n SELECT j.id,j.old_order_id,j.created_at::date AS booked,\n j.original_status,j.original_technician_name, j.original_raw_json AS raw,\n a.details, (a.details->>'original_raw_fingerprint'=md5(j.original_raw_json::text)\n AND jsonb_typeof(a.details->'source_effective_pending_reporting_integration')='object') AS use_snapshot\n FROM jobs j LEFT JOIN audit a ON a.old_order_id=j.old_order_id\n WHERE j.is_imported IS TRUE AND j.imported_from='Keys Portal'\n), values AS (\n SELECT id,old_order_id,booked,COALESCE(NULLIF(trim(original_technician_name),''),'Unassigned') AS technician,\n original_status AS status,\n CASE WHEN use_snapshot THEN details->'source_effective_pending_reporting_integration'->>'completed_at'\n ELSE raw->>'completed_at_old_portal' END AS completion_text,\n CASE WHEN use_snapshot THEN details->'source_effective_pending_reporting_integration'->>'technician_share'\n ELSE replace(substring(raw->>'raw_text' FROM '(?m)^Technician: £(-?[0-9,]+[.][0-9]{2})'),',','') END AS share_text,\n CASE WHEN use_snapshot THEN details->'source_effective_pending_reporting_integration'->>'technician_materials'\n ELSE replace(substring(raw->>'raw_text' FROM '(?m)^Technician: £-?[0-9,]+[.][0-9]{2} [(]£(-?[0-9,]+[.][0-9]{2}) materials[)]'),',','') END AS materials_text,\n CASE WHEN details IS NULL THEN '' WHEN NOT COALESCE(use_snapshot,false) THEN 'Source changed since reconciliation; review required'\n WHEN details->>'review_required'='true' THEN COALESCE(details->>'review_reason','Financial exception') ELSE '' END AS review,\n COALESCE(use_snapshot,false) AS reconciled\n FROM source\n), ledger AS (\n SELECT id,old_order_id,booked,technician,status,\n CASE WHEN completion_text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' THEN substring(completion_text,1,10)::date END AS completed,\n CASE WHEN share_text ~ '^-?[0-9]+([.][0-9]{1,2})?$' THEN share_text::numeric END AS share,\n CASE WHEN materials_text ~ '^-?[0-9]+([.][0-9]{1,2})?$' THEN materials_text::numeric END AS materials,\n review,reconciled\n FROM values\n)";

const BASE = '/reports/historical-technician-earnings';
const sql = LEDGER_SQL + " SELECT id,old_order_id,booked::text,completed::text,technician,status,share::text,materials::text,review,reconciled FROM ledger WHERE (CASE WHEN $3='completion' THEN completed ELSE booked END) BETWEEN $1::date AND $2::date ORDER BY technician,booked,old_order_id";
const validDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0,10) === s && s >= '1900-01-01' && s <= '9999-12-31';
const cents = v => v == null ? null : Math.round(Number(v) * 100);
const fmt = n => n == null ? '—' : new Intl.NumberFormat('en-GB',{style:'currency',currency:'GBP'}).format(n / 100);
const financialText = n => n == null ? '' : (n / 100).toFixed(2);
const blank = name => ({name,jobs:0,share:0,materials:0,materialRows:0,withoutShare:0,withoutMaterials:0,exceptions:0,reconciled:0});
function add(group,row) {
  const sh = cents(row.share), ma = cents(row.materials);
  if(sh == null) group.withoutShare++;
  else {
    group.jobs++;
    group.share += sh;
    if(ma == null) group.withoutMaterials++;
  }
  if(ma != null) {group.materialRows++; group.materials += ma;}
  if(row.review) group.exceptions++;
  if(row.reconciled) group.reconciled++;
}
function summarize(rows) {
  const map = new Map(), total = blank('Total');
  for(const row of rows) {
    if(!map.has(row.technician)) map.set(row.technician,blank(row.technician));
    add(map.get(row.technician),row); add(total,row);
  }
  return {groups:[...map.values()], total};
}
const reviewText = s => ({explicit_zero_requires_review:'Zero source value — previous amount retained',missing_source_evidence:'Missing source evidence — previous amount retained'}[s] || s || '');
const csvField = (v, text = true) => {
  let s = v == null ? '' : String(v);
  if(text && /^[\s]*[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g,'""') + '"';
};
function exportRows(rows) {
  const header = ['Old order ID','Technician','Original status','Booking date','Completion date','Technician share GBP','Materials GBP','Reconciled snapshot','Review flag'];
  return [header.map(v=>csvField(v)).join(','),...rows.map(r=>[
    csvField(r.old_order_id),csvField(r.technician),csvField(r.status),csvField(r.booked),
    csvField(r.completed),csvField(financialText(cents(r.share)),false),
    csvField(financialText(cents(r.materials)),false),csvField(r.reconciled?'Yes':'No'),csvField(reviewText(r.review))
  ].join(','))].join('\r\n')+'\r\n';
}
function registerHistoricalTechnicianEarnings(app, {pool, sharedStyles, nav, escapeHtml, currentUserRole, londonDateParts}) {
  const e = v => escapeHtml(String(v == null ? '' : v));
  const links = (params, technician, csv=false) => BASE + (csv?'.csv':'')+'?'+new URLSearchParams({...params,...(technician ? {technician}: {})}).toString();
  async function handler(req,res) {
    if(!['manager','admin'].includes(currentUserRole(req))) return res.status(403).send('Reporting access required');
    try {
      const now = londonDateParts();
      const lastMonth = new Date(Date.UTC(now.year,now.month-2,1));
      const lastDay = new Date(Date.UTC(now.year,now.month-1,0));
      const from = req.query.from === undefined ? lastMonth.toISOString().slice(0,10) : req.query.from;
      const to = req.query.to === undefined ? lastDay.toISOString().slice(0,10) : req.query.to;
      const basis = req.query.basis === undefined ? 'booking' : req.query.basis;
      const tech = req.query.technician === undefined ? '' : req.query.technician;
      if(!validDate(from)||!validDate(to)||from>to||!['booking','completion'].includes(basis)||typeof tech!=='string'||tech.length>300)
        return res.status(400).send('Invalid date range or technician filter. Please return to the report and select valid dates.');
      const params = {from,to,basis};
      const {rows} = await pool.query(sql,[from,to,basis]);
      const {groups,total} = summarize(rows);
      const selected = tech ? rows.filter(r=>r.technician === tech) : rows;
      if(req.path.endsWith('.csv')) {
        res.setHeader('Content-Type','text/csv; charset=utf-8');
        res.setHeader('Content-Disposition','attachment; filename="historical-technician-earnings-'+from+'-to-'+to+'.csv"');
        return res.send('\uFEFF'+exportRows(selected));
      }
      const line = g => '<tr><td>'+e(g.name)+'</td><td><a href="'+e(links(params,g.name))+'">'+g.jobs+'</a></td><td>'+fmt(g.jobs?g.share:null)+'</td><td>'+fmt(g.materialRows?g.materials:null)+'</td><td>'+fmt(g.jobs?Math.round(g.share/g.jobs):null)+'</td><td>'+g.withoutShare+'</td><td>'+g.withoutMaterials+'</td><td>'+g.exceptions+'</td></tr>';
      const detail = tech ? '<div class="panel"><h2>'+e(tech)+' — job breakdown</h2><p><a href="'+e(links(params,''))+'">Show all technicians</a> · <a href="'+e(links(params,tech,true))+'">Export this technician</a></p><div style="overflow:auto"><table><thead><tr><th>Old job ID</th><th>Status</th><th>Booked</th><th>Completed</th><th>Tech share</th><th>Materials</th><th>Source / review</th></tr></thead><tbody>'+selected.map(r=>'<tr><td><a href="/jobs/'+Number(r.id)+'/edit">'+e(r.old_order_id)+'</a></td><td>'+e(r.status)+'</td><td>'+e(r.booked||'—')+'</td><td>'+e(r.completed||'—')+'</td><td>'+fmt(cents(r.share))+'</td><td>'+fmt(cents(r.materials))+'</td><td>'+e(reviewText(r.review)||(r.reconciled?'Reconciled snapshot':'Imported source'))+'</td></tr>').join('')+'</tbody></table></div></div>' : '';
      const alert = total.exceptions ? '<p><strong>'+total.exceptions+' jobs have review flags.</strong> Previous figures were retained where specifically held for review; do not treat these as verified final amounts.</p>' : '';
      return res.send('<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Historical Technician Earnings</title><style>'+sharedStyles()+'</style></head><body>'+nav(req)+
      '<h1>Historical Technician Earnings</h1><p class="subtitle">Imported Keys Portal records only. Read-only historical source amounts, not technician payments or a payroll statement.</p>'+
      '<div class="page-actions"><a class="action-button" href="/reports">All Reports</a><a class="action-button dark" href="'+e(links(params,'',true))+'">Export all jobs CSV</a></div>'+
      '<div class="panel"><form method="get" action="'+BASE+'" style="display:flex;gap:12px;align-items:end;flex-wrap:wrap"><label>From<br><input type="date" name="from" value="'+e(from)+'" required></label><label>To (inclusive)<br><input type="date" name="to" value="'+e(to)+'" required></label><label>Date basis<br><select name="basis"><option value="booking"'+(basis==='booking'?' selected':'')+'>Booking date</option><option value="completion"'+(basis==='completion'?' selected':'')+'>Source completion date</option></select></label><button class="action-button" type="submit">Run report</button></form></div>'+
      '<div class="panel"><h2>Technician totals</h2><p><strong>'+total.jobs+' jobs with share evidence</strong> · '+fmt(total.jobs?total.share:null)+' technician share · '+fmt(total.materialRows?total.materials:null)+' known materials.</p><p>'+total.withoutShare+' jobs have no share evidence and are excluded from the earnings count; '+total.withoutMaterials+' earnings jobs have no materials evidence. Unknown values are not assumed to be zero.</p>'+alert+
      '<p>All imported statuses and technicians are shown, including subcontractors and unassigned records. Completion-date mode excludes jobs with no source completion date. Cross-month reallocations and unverified refunds are not inferred. Held amounts remain included as historical estimates and flagged.</p><div style="overflow:auto"><table><thead><tr><th>Technician</th><th>Earnings jobs</th><th>Tech share</th><th>Known materials</th><th>Average share</th><th>No share evidence</th><th>No materials evidence*</th><th>Review flags</th></tr></thead><tbody>'+
      groups.map(line).join('')+'<tr><th>Total</th><th>'+total.jobs+'</th><th>'+fmt(total.jobs?total.share:null)+'</th><th>'+fmt(total.materialRows?total.materials:null)+'</th><th>'+fmt(total.jobs?Math.round(total.share/total.jobs):null)+'</th><th>'+total.withoutShare+'</th><th>'+total.withoutMaterials+'</th><th>'+total.exceptions+'</th></tr></tbody></table></div><p>* Among earnings jobs. Click a job count to see all records for that technician, including those without financial evidence.</p></div>'+detail+'</body></html>');
    } catch (error) {
      console.error('Historical technician report error',error);
      return res.status(500).send('Unable to generate historical technician report. No database changes were made.');
    }
  }
  app.get(BASE,handler);
  app.get(BASE+'.csv',handler);
}
module.exports = {registerHistoricalTechnicianEarnings, summarize, exportRows, validDate, sql};
