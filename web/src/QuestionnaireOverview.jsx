import React, { useMemo, useState } from 'react';
import {
  Copy,
  Download,
  LoaderCircle,
  MessageSquare,
  Send,
  Sparkles,
} from 'lucide-react';
import ResponseChart from './ResponseChart.jsx';
import AnswerInsights from './AnswerInsights.jsx';
import {
  analyzeDatasetWithAI,
  askDatasetWithAI,
  buildDatasetDigest,
  getSavedAiKey,
  getSavedAiProvider,
  setSavedAiKey,
  setSavedAiProvider,
} from './ai-service.js';

export default function QuestionnaireOverview({responses,forms,project,notify}) {
 const [aiBusy, setAiBusy] = useState(false);
 const [aiReport, setAiReport] = useState(null);
 const [aiModel, setAiModel] = useState('');
 const [aiError, setAiError] = useState('');
 const [askText, setAskText] = useState('');
 const [askBusy, setAskBusy] = useState(false);
 const [qaHistory, setQaHistory] = useState([]);
 const [aiKey, setAiKey] = useState(() => getSavedAiKey());
 const [aiProvider, setAiProvider] = useState(() => getSavedAiProvider());

 const digest = useMemo(() => buildDatasetDigest(project, forms, responses), [project, forms, responses]);

 const runAnalysis = async () => {
  setAiBusy(true);
  setAiError('');
  try {
   const res = await analyzeDatasetWithAI(digest, { apiKey: aiKey, provider: aiProvider });
   setAiReport(res.analysis);
   setAiModel(res.model || 'AI');
  } catch (e) {
   setAiError(e?.message || 'AI analysis could not be completed.');
  } finally {
   setAiBusy(false);
  }
 };

 const runAsk = async (questionOverride) => {
  const q = String(questionOverride ?? askText).trim();
  if (!q) return;
  setAskBusy(true);
  setAiError('');
  try {
   const res = await askDatasetWithAI(digest, q, { apiKey: aiKey, provider: aiProvider });
   setQaHistory((prev) => [{ question: q, answer: res.answer, model: res.model }, ...prev]);
   if (!questionOverride) setAskText('');
  } catch (e) {
   setAiError(e?.message || 'Question could not be answered.');
  } finally {
   setAskBusy(false);
  }
 };

 const downloadAiReport = () => {
  if (!aiReport) return;
  const lines = [
   `# AI Research Analysis — ${project?.name || 'Study'}`,
   `Generated: ${new Date().toISOString()} (${aiModel})`,
   '',
   `## ${aiReport.headline || 'Summary'}`,
   '',
   '### Executive Summary',
   ...(aiReport.executiveSummary || []).map((x) => `- ${x}`),
   '',
   '### Key Patterns & Risk Signals',
   ...(aiReport.keyPatterns || []).map((x) => `- ${x}`),
   '',
   '### Qualitative Synthesis',
   ...(aiReport.qualitativeThemes || []).map((x) => `- ${x}`),
   '',
   '### Data Quality & Completeness',
   ...(aiReport.dataQuality || []).map((x) => `- ${x}`),
   '',
   '### Policy & Research Recommendations',
   ...(aiReport.recommendations || []).map((x) => `- ${x}`),
   '',
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'ai-research-analysis.md';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  notify?.('AI analysis report downloaded.');
 };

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
  {responses.length > 0 && <div className="benchmark-kpis">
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
  </div>}
  <section className="ai-analyst-card" aria-label="AI research analysis">
   <div className="ai-analyst-head">
    <div>
     <span className="eyebrow">AI RESEARCH ANALYST</span>
     <h4>Automated synthesis &amp; interactive Q&amp;A</h4>
     <p className="muted">Grounded strictly in your {responses.length} filtered response{responses.length===1?'':'s'}. Never fabricates counts or extrapolates beyond recorded answers.</p>
    </div>
    <div className="ai-analyst-actions">
     <button type="button" className="btn primary" disabled={aiBusy||(!responses.length&&!forms.length)} onClick={runAnalysis}>
      {aiBusy ? <LoaderCircle size={15} className="spin"/> : <Sparkles size={15}/>}
      {aiBusy ? 'Analyzing responses…' : aiReport ? 'Refresh AI analysis' : 'Analyze findings with AI'}
     </button>
     {aiReport && (
      <button type="button" className="btn secondary small" onClick={downloadAiReport}>
       <Download size={14}/> Export report (.md)
      </button>
     )}
    </div>
   </div>

   <details className="checkpoint-details" style={{marginTop:4}}>
    <summary>AI key &amp; model settings ({aiKey ? 'API key configured' : 'Using server key or configure here'})</summary>
    <div className="ai-settings-grid">
     <label>
      Model provider
      <select value={aiProvider} onChange={(e)=>{setAiProvider(e.target.value);setSavedAiProvider(e.target.value);}}>
       <option value="auto">Auto-detect (Server / Key prefix)</option>
       <option value="gemini-hydrogen">Gemini 4 Hydrogen (Google)</option>
       <option value="gemini-neon">Gemini 4 Neon (Google)</option>
       <option value="gemini">Gemini Auto (Hydrogen / 3.8 Flash)</option>
       <option value="openrouter">Qwen 2.5 72B (OpenRouter)</option>
       <option value="huggingface">Qwen 2.5 72B (Hugging Face)</option>
       <option value="groq">Qwen3 32B (Groq)</option>
       <option value="openai">GPT-4o Mini (OpenAI)</option>
      </select>
     </label>
     <label>
      API key
      <input type="password" value={aiKey} onChange={(e)=>{setAiKey(e.target.value);setSavedAiKey(e.target.value);}} placeholder="AQ.…, AIza…, hf_…, sk-or-…, gsk_…, or sk-…"/>
     </label>
    </div>
   </details>

   {aiError && <div className="notice danger">{aiError}</div>}

   {aiReport && (
    <div className="ai-report-body">
     <div className="ai-report-banner">
      <strong>{aiReport.headline}</strong>
      <span className="badge green">{aiModel}</span>
     </div>
     <div className="ai-report-grid">
      <div>
       <strong>Executive summary</strong>
       <ul>{(aiReport.executiveSummary||[]).map((item,i)=><li key={i}>{item}</li>)}</ul>
      </div>
      <div>
       <strong>Key patterns &amp; risk signals</strong>
       <ul>{(aiReport.keyPatterns||[]).map((item,i)=><li key={i}>{item}</li>)}</ul>
      </div>
      <div>
       <strong>Qualitative themes</strong>
       <ul>{(aiReport.qualitativeThemes||[]).map((item,i)=><li key={i}>{item}</li>)}</ul>
      </div>
      <div>
       <strong>Data quality &amp; next steps</strong>
       <ul>{[...(aiReport.dataQuality||[]),...(aiReport.recommendations||[])].map((item,i)=><li key={i}>{item}</li>)}</ul>
      </div>
     </div>
    </div>
   )}

   <form className="ai-qa-bar" onSubmit={(e)=>{e.preventDefault();runAsk();}}>
    <MessageSquare size={16} className="muted"/>
    <input
     aria-label="Ask AI about this dataset"
     value={askText}
     onChange={(e)=>setAskText(e.target.value)}
     placeholder="Ask AI anything about these responses (e.g. Top barriers or key findings for presentation)…"
    />
    <button type="submit" className="btn secondary small" disabled={askBusy||!askText.trim()}>
     {askBusy ? <LoaderCircle size={14} className="spin"/> : <Send size={14}/>}
     {askBusy ? 'Asking…' : 'Ask AI'}
    </button>
   </form>
   <div className="ai-prompt-pills">
    {[
     'Summarize the top 3 findings for presentation slides',
     'Highlight any completeness gaps or missing-answer risks',
     'Summarize qualitative open-text themes accurately',
    ].map((prompt)=>(
     <button key={prompt} type="button" className="text-button" disabled={askBusy} onClick={()=>runAsk(prompt)}>
      {prompt}
     </button>
    ))}
   </div>

   {qaHistory.length>0 && (
    <div className="ai-qa-list">
     {qaHistory.map((item,i)=>(
      <div className="ai-answer-box" key={i}>
       <div className="ai-answer-head">
        <strong>Q: {item.question}</strong>
        <button type="button" className="icon-btn" aria-label="Copy AI answer" onClick={()=>{navigator.clipboard?.writeText(item.answer).catch(()=>{});notify?.('Answer copied.');}}>
         <Copy size={14}/>
        </button>
       </div>
       <p>{item.answer}</p>
       {item.model && <small className="muted">Answered using {item.model}</small>}
      </div>
     ))}
    </div>
   )}
  </section>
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
  {responses.length>0&&<div className="overview-charts">
  {categorical('collectors','Submissions by collector',responses.map(r=>r.collector_name||r.collector_id))}
  {categorical('timeline','Submissions by day',responses.map(r=>(r.received_at||r.collected_at||'Unknown').slice(0,10)))}
  {categorical('source','Field versus online submissions',responses.map(r=>r.collector_id==='public'?'Online':'Field'))}
  {categorical('coverage','Recorded versus missing answer slots',slots.map(slot=>slot.answered?'Answered':'Not recorded'))}
  {missing.length?categorical('missing','Missing answers by question',missing):<section className="response-chart"><h4>Missing answers by question</h4><p>No missing answers in the applicable recorded slots.</p></section>}
  </div>}
  {responses.length>0&&<AnswerInsights responses={responses} forms={forms}/>}</section>;
}
