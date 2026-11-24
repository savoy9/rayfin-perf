import { validateResult, summarize, compare, metricNames } from '/schema.js';
let results = [], mode = 'overview', selected = 0, selectedSample = null;
const content = document.querySelector('#content'), error = document.querySelector('#error');
const node = (tag, text, parent = content, className) => {
  const e = document.createElement(tag); if (text !== null) e.textContent = text;
  if (className) e.className = className; parent.append(e); return e;
};
const ms = n => n === null ? 'n/a' : `${n.toFixed(1)} ms`;
function select(label, options, value, change) {
  const holder = node('label', `${label} `), control = node('select', null, holder);
  options.forEach(([text, id]) => { const o = node('option', text, control); o.value = id; });
  control.value = value;
  control.onchange = () => change(Number(control.value));
}
function medianIndex(result) {
  const sorted = result.samples.map((s, i) => [s.metrics.reportReadyMs, i]).filter(([n]) => n !== null).sort((a,b) => a[0]-b[0]);
  return sorted.length ? sorted[Math.ceil(sorted.length / 2) - 1][1] : 0;
}
function render() {
  content.replaceChildren(); error.textContent = '';
  if (!results.length) { node('p', 'Import one or more Rayfin Pulse v1 files.'); return; }
  select('Candidate', results.map((r,i) => [r.label, i]), selected, i => { selected=i; selectedSample=null; render(); });
  const result = results[selected], summary = summarize(result);
  node('h2', `${result.label} / ${result.conditions.profile}`);
  node('p', `${result.evidence} | ${result.samples.length} samples | ${(summary.completionRate * 100).toFixed(0)}% complete`);
  const comparisons = results.length > 1 ? compare([results[0], ...results.slice(1)]) : [];
  const c = selected > 0 ? comparisons[selected - 1] : null;
  if (mode === 'overview') {
    const cards = node('div', null, content, 'cards');
    const completion = node('article', null, cards);
    node('h3', 'Completion rate', completion);
    node('strong', `${(summary.completionRate * 100).toFixed(0)}%`, completion);
    if (c) node('p', `Baseline ${(c.completionRate.baseline * 100).toFixed(0)}% / delta ${((c.completionRate.candidate-c.completionRate.baseline)*100).toFixed(0)} percentage points`, completion);
    for (const name of metricNames) {
      const card = node('article', null, cards);
      node('h3', name, card); node('strong', ms(summary.metrics[name].p50), card);
      node('p', `p75 ${ms(summary.metrics[name].p75)} | coverage ${summary.metrics[name].count}/${result.samples.length}`, card);
      if (c) node('p', c.metrics[name].reason ?? `Delta ${ms(c.metrics[name].deltaMs)}`, card);
      const values = summary.metrics[name].values;
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 240 40'); svg.setAttribute('role','img');
      svg.setAttribute('aria-label', `${name} individual sample distribution`);
      const max = Math.max(1, ...values);
      values.forEach((v,i) => {
        const dot = document.createElementNS(svg.namespaceURI, 'circle');
        dot.setAttribute('cx', 5 + v/max*230); dot.setAttribute('cy', 10+(i%3)*10); dot.setAttribute('r',3);
        const title=document.createElementNS(svg.namespaceURI,'title'); title.textContent=ms(v); dot.append(title); svg.append(dot);
      });
      card.append(svg);
    }
    if (c) {
      const details=node('details'); node('summary', c.differences.length ? 'Condition/cohort differences: deltas withheld' : 'Recorded conditions match (not causal)', details);
      node('pre', JSON.stringify({ differences:c.differences, baseline:results[0].conditions, candidate:result.conditions },null,2), details);
    }
    const table=node('table'); const head=node('tr',null,table);
    ['Sample','Status','Reason','Report ready','LCP window'].forEach(x=>node('th',x,head));
    result.samples.forEach((s,i)=>{const row=node('tr',null,table);
      [i+1,s.status,s.reason,ms(s.metrics.reportReadyMs),`${s.lcp.state} / ${ms(s.lcp.observedUntilMs)}`].forEach(x=>node('td',x,row));
    });
  } else {
    selectedSample ??= medianIndex(result);
    select('Sample (median readiness selected initially)', result.samples.map((s,i)=>[`${i+1}: ${s.status}`,i]), selectedSample, i=>{selectedSample=i;render();});
    const sample=result.samples[selectedSample], baseline=selected>0 ? results[0].samples[medianIndex(results[0])] : null;
    node('p', 'Solid: selected sample. Outline: baseline median (observed timeline only, not a causal comparison). Query-wait ends at data commit; author-ready follows two rendering opportunities, not verified paint.');
    node('p', `Browser timing support: ${Object.entries(sample.support).map(([k,v])=>`${k}=${v}`).join(', ')}. Absent intervals are not measured.`);
    const spans=sample.spans, ghost=baseline?.spans ?? [];
    const max=Math.max(1,...[...spans,...ghost].map(s=>s.endMs));
    const width=1000, rowHeight=34;
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox',`0 0 ${width} ${(spans.length+2)*rowHeight}`); svg.setAttribute('class','gantt');
    const draw=(tag,attrs,text)=>{const e=document.createElementNS(svg.namespaceURI,tag);Object.entries(attrs).forEach(([k,v])=>e.setAttribute(k,v));if(text)e.textContent=text;svg.append(e);return e;};
    for(let i=0;i<=4;i++)draw('text',{x:290+i*170,y:18},ms(max*i/4));
    spans.forEach((s,i)=>{
      const y=(i+1)*rowHeight;
      draw('text',{x:0,y:y+15},`${s.stepId??'load'} / ${s.id} / ${s.phase}`);
      const attrs=t=>({x:290+t.startMs/max*680,y,width:Math.max(.5,(t.endMs-t.startMs)/max*680),height:22});
      const b=ghost.find(t=>t.id===s.id&&t.phase===s.phase&&t.stepId===s.stepId);
      if(b)draw('rect',{...attrs(b),class:'ghost'});
      const rect=draw('rect',{...attrs(s),class:'duration'});
      const title=document.createElementNS(svg.namespaceURI,'title');title.textContent=`${ms(s.startMs)} - ${ms(s.endMs)} (${ms(s.endMs-s.startMs)})`;rect.append(title);
    });
    content.append(svg);
  }
}
document.querySelector('#overview').onclick=()=>{mode='overview';render();};
document.querySelector('#trace').onclick=()=>{mode='trace';render();};
document.querySelector('#files').onchange=async event=>{
  try {
    const files=[...event.target.files]; if(files.length>30)throw new Error('too-many-files');
    const loaded=await Promise.all(files.map(async f=>{
      if(f.size>10*1024*1024)throw new Error('file-too-large');
      return validateResult(JSON.parse(await f.text()));
    }));
    results=loaded;selected=0;selectedSample=null;render();
  } catch { error.textContent='Invalid or incompatible result file; nothing imported.'; }
};
try {
  const response=await fetch('/results.json');if(!response.ok)throw new Error('load-failed');
  results=(await response.json()).map(validateResult);render();
} catch {error.textContent='Could not load local results.';}
