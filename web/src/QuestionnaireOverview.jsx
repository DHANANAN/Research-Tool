import React from 'react';
import ResponseChart from './ResponseChart.jsx';
import AnswerInsights from './AnswerInsights.jsx';

export default function QuestionnaireOverview({responses,forms}) {
 const categorical=(id,label,values)=>{const choices=[...new Set(values)].sort().map(value=>({code:value,label:value}));return <ResponseChart key={id} question={{id,label,kind:'single',choices}} values={values}/>;};
 const slots=responses.flatMap(response=>{const form=forms.find(form=>form.id===response.form_id);return (form?.questions||[]).filter(q=>q.kind!=='section'&&response.statuses?.[q.id]!=='skipped').map(q=>({label:q.label,answered:response.statuses?.[q.id]==='answered'}));});
 const missing=slots.filter(slot=>!slot.answered).map(slot=>slot.label);
 const answeredCount=slots.filter(slot=>slot.answered).length;
 const completionRate=slots.length?Math.round(answeredCount/slots.length*100):0;
 const avgAnswers=responses.length?(answeredCount/responses.length).toFixed(1):'0.0';
 const consentRows=responses.filter(r=>r.statuses?.q_consent==='answered');
 const consentYes=consentRows.filter(r=>r.answers?.q_consent===true).length;
 const collectorCounts=new Map();
 responses.forEach(r=>{
  const id=r.collector_id||'unknown';
  const entry=collectorCounts.get(id)||{id,name:r.collector_name||id,count:0};
  entry.count++;
  collectorCounts.set(id,entry);
 });
 const collectors=[...collectorCounts.values()].sort((a,b)=>b.count-a.count);
 const maxCollector=collectors[0]?.count||1;
 const latestTimestamp=responses.map(r=>r.received_at||r.collected_at||'').filter(Boolean).sort().at(-1);
 const latestFormatted=latestTimestamp?new Date(latestTimestamp).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'}):'—';

 return <section className="panel" style={{padding:22,marginBottom:22}}>
  <span className="eyebrow">ANALYSIS BENCHMARK</span>
  <h3>Questionnaire-wide analysis &amp; benchmark</h3>
  <p>{responses.length} submissions. Filter to one questionnaire for instrument-specific results. These charts describe collection and completeness; they do not combine unrelated answers into a score. Dates use UTC.</p>
  <div className="benchmark-kpis">
   <div className="benchmark-kpi">
    <span>Item completion rate</span>
    <strong>{completionRate}%</strong>
    <div className="benchmark-track"><div className="benchmark-fill" style={{width:`${completionRate}%`}}/></div>
    <small>{answeredCount} of {slots.length} applicable slots answered</small>
   </div>
   <div className="benchmark-kpi">
    <span>{consentRows.length>0?'Consent acceptance':'Active collectors'}</span>
    <strong>{consentRows.length>0?`${Math.round(consentYes/consentRows.length*100)}%`:collectors.length}</strong>
    <div className="benchmark-track"><div className="benchmark-fill accent" style={{width:consentRows.length>0?`${Math.round(consentYes/consentRows.length*100)}%`:'100%'}}/></div>
    <small>{consentRows.length>0?`${consentYes} of ${consentRows.length} consented`:`${collectors.length} contributing surveyor${collectors.length===1?'':'s'}`}</small>
   </div>
   <div className="benchmark-kpi">
    <span>Avg. answers / response</span>
    <strong>{avgAnswers}</strong>
    <small>Across {responses.length} submission{responses.length===1?'':'s'}</small>
   </div>
   <div className="benchmark-kpi">
    <span>Latest submission</span>
    <strong className="benchmark-date">{latestFormatted}</strong>
    <small>Most recent confirmed record</small>
   </div>
  </div>
  {collectors.length>0&&(
   <div className="benchmark-card" style={{marginBottom:20}}>
    <div className="benchmark-card-head">
     <strong>Collector throughput benchmark</strong>
     <span className="badge neutral">{collectors.length} contributor{collectors.length===1?'':'s'}</span>
    </div>
    <div className="benchmark-bars">
     {collectors.map(c=>{
      const share=Math.round(c.count/responses.length*100);
      const rel=Math.round(c.count/maxCollector*100);
      return <div className="benchmark-bar-row" key={c.id}>
       <div className="benchmark-bar-meta"><span>{c.name}</span><span>{c.count} ({share}%)</span></div>
       <div className="benchmark-track"><div className="benchmark-fill" style={{width:`${rel}%`}}/></div>
      </div>;
     })}
    </div>
   </div>
  )}
  <div className="overview-charts">
  {categorical('collectors','Submissions by collector',responses.map(r=>r.collector_name||r.collector_id))}
  {categorical('timeline','Submissions by day',responses.map(r=>(r.received_at||r.collected_at||'Unknown').slice(0,10)))}
  {categorical('source','Field versus online submissions',responses.map(r=>r.collector_id==='public'?'Online':'Field'))}
  {categorical('coverage','Recorded versus missing answer slots',slots.map(slot=>slot.answered?'Answered':'Not recorded'))}
  {missing.length?categorical('missing','Missing answers by question',missing):<section className="response-chart"><h4>Missing answers by question</h4><p>No missing answers in the applicable recorded slots.</p></section>}
  </div><AnswerInsights responses={responses} forms={forms}/></section>;
}
