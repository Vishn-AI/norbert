import { randomUUID } from "node:crypto";
import { createResponsibility, appendEvent } from "./core/responsibility.js";
import { advanceResponsibility } from "./core/controller.js";
import { requirementsCsv, proposalHtml } from "./core/export.js";
import { sendProposalEmail, validateEmail, proposalContentHash } from "./core/delivery.js";
import { assessReceivables } from "./core/operations.js";
import { optimiseReceivablesQueue } from "./core/receivables-optimiser.js";
import { reviewResponsibilities, reviewReceivablesWithVishn, respondInWorkspace } from "./core/intelligence.js";
import { handleOpsIntelRequest } from "./src/core/ops-intel/routes.js";

const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
const isTerminal=status=>["completed","failed","cancelled"].includes(status);
const safeId=value=>typeof value==="string"&&/^[a-f0-9-]{36}$/i.test(value);

class DurableStore {
  constructor(storage){this.storage=storage;this.lock=Promise.resolve();}
  async init(){if(!await this.storage.get("state"))await this.storage.put("state",{responsibilities:[],assets:[],approvals:[],deliveries:[],evidence:[],receivablesAssessments:[],receivablesPlans:[],orderExceptionReviews:[],orderExceptionCases:[]});}
  async read(){const state=await this.storage.get("state")||{responsibilities:[],assets:[],approvals:[],deliveries:[],evidence:[],receivablesAssessments:[],receivablesPlans:[],orderExceptionReviews:[],orderExceptionCases:[]};state.orderExceptionReviews??=[];state.orderExceptionCases??=[];return state;}
  async transaction(mutator){
    const run=this.lock.then(()=>this.storage.transaction(async tx=>{
      const state=await tx.get("state")||{responsibilities:[],assets:[],approvals:[],deliveries:[],evidence:[],receivablesAssessments:[],receivablesPlans:[],orderExceptionReviews:[],orderExceptionCases:[]};
      const result=await mutator(state);await tx.put("state",state);return result;
    }));
    this.lock=run.catch(()=>{});return run;
  }
  async listResponsibilities(){return (await this.read()).responsibilities;}
  async getResponsibility(id){return (await this.read()).responsibilities.find(x=>x.id===id)||null;}
  async createResponsibility(item){return this.transaction(s=>{s.responsibilities.unshift(item);return item;});}
  async updateResponsibility(item){return this.transaction(s=>{const i=s.responsibilities.findIndex(x=>x.id===item.id);if(i<0)throw new Error("Responsibility not found.");s.responsibilities[i]=item;return item;});}
  async listAssets(){return (await this.read()).assets;}
  async addAsset(item){return this.transaction(s=>{s.assets.unshift(item);return item;});}
  async addReceivablesAssessment(item){return this.transaction(s=>{s.receivablesAssessments.unshift(item);return item;});}
  async listReceivablesAssessments(){return (await this.read()).receivablesAssessments;}
  async addReceivablesPlan(item){return this.transaction(s=>{s.receivablesPlans.unshift(item);return item;});}
  async listReceivablesPlans(){return (await this.read()).receivablesPlans;}
  async createOrderExceptionReview(review,cases){
    if(!review||typeof review!=="object"||!Array.isArray(cases))throw new Error("Review and case records are required.");
    return this.transaction(state=>{
      state.orderExceptionReviews??=[];
      state.orderExceptionCases??=[];
      state.orderExceptionReviews.unshift(review);
      state.orderExceptionReviews=state.orderExceptionReviews.slice(0,200);
      state.orderExceptionCases.unshift(...cases.slice(0,1000));
      state.orderExceptionCases=state.orderExceptionCases.slice(0,1000);
      return {review,savedCases:Math.min(cases.length,1000)};
    });
  }
  async listOrderExceptionReviews(limit=20){
    return (await this.read()).orderExceptionReviews.slice(0,Math.max(1,Math.min(100,Number(limit)||20)));
  }
  async listOrderExceptionCases(limit=100){
    return (await this.read()).orderExceptionCases.slice(0,Math.max(1,Math.min(500,Number(limit)||100)));
  }
  async getOrderExceptionCase(id){
    return (await this.read()).orderExceptionCases.find(item=>item.case_id===id)||null;
  }
  async updateOrderExceptionCase(id,expectedVersion,updatedCase){
    return this.transaction(state=>{
      state.orderExceptionCases??=[];
      const index=state.orderExceptionCases.findIndex(item=>item.case_id===id);
      if(index<0)return {notFound:true};
      const current=state.orderExceptionCases[index];
      if(current.version!==expectedVersion)return {conflict:true,currentVersion:current.version};
      state.orderExceptionCases[index]=updatedCase;
      return {case:updatedCase};
    });
  }
}

export function shouldScheduleFollowup(responsibilities) {
  if (!Array.isArray(responsibilities)) return false;
  return responsibilities.some(item => {
    if (!item || ["completed", "failed", "cancelled", "awaiting_approval"].includes(item.status)) return false;
    if (item.status === "active" && item.currentState?.stage === "intake") return true;
    const operations = Array.isArray(item.operations) ? item.operations : [];
    const failures = operations.filter(operation => operation.state === "failed").length;
    const lastOperation = operations.at(-1);
    return item.status === "blocked" &&
      item.currentState?.stage === "blocked" &&
      lastOperation?.state === "failed" &&
      failures < 3;
  });
}

export class SeshaState {
  constructor(ctx,env){
    this.ctx=ctx;this.env=env;this.store=new DurableStore(ctx.storage);
    this.ready=this.store.init().then(async()=>{
      const items=await this.store.listResponsibilities();
      const alarm=await this.ctx.storage.getAlarm();
      if(shouldScheduleFollowup(items)&&alarm===null)await this.ctx.storage.setAlarm(Date.now()+1000);
    });
  }
  async alarm(){
    await this.ready;
    try {
      await reviewResponsibilities(this.store,{execute:true,workspaceId:"sesha-anonymous-workspace"});
      await this.ctx.storage.delete("lastRuntimeError");
      await this.ctx.storage.put("runtimeFailureCount",0);
    } catch(error) {
      const failures=(await this.ctx.storage.get("runtimeFailureCount")||0)+1;
      await this.ctx.storage.put("runtimeFailureCount",failures);
      await this.ctx.storage.put("lastRuntimeError",String(error.message||error).slice(0,500));
    }
    const cycleAt=new Date().toISOString();
    await this.ctx.storage.put("lastRuntimeCycleAt",cycleAt);
    const items=await this.store.listResponsibilities();
    const failures=await this.ctx.storage.get("runtimeFailureCount")||0;
    if(shouldScheduleFollowup(items)&&failures<3){
      await this.ctx.storage.setAlarm(Date.now()+24*60*60*1000);
    }else{
      await this.ctx.storage.deleteAlarm();
    }
  }
  async fetch(request){
    await this.ready;
    const opsLocal = await handleOpsIntelRequest(request, { store: this.store });
    if (opsLocal) return opsLocal;
    const url=new URL(request.url),path=url.pathname,method=request.method;
    const readBody=async()=>{const raw=await request.text();if(raw.length>1024*1024)throw Object.assign(new Error("Request exceeds 1 MB."),{statusCode:413});return raw?JSON.parse(raw):{};};
    try{
      if(method==="GET"&&path==="/api/health")return json({ok:true,service:"sesha",persistence:"durable-object-sqlite",mode:"vishn_independent_intelligence",modelFree:true,intelligenceEngine:"vishn-independent-intelligence",emailDeliveryConfigured:Boolean(this.env.SESHA_EMAIL_API_KEY&&this.env.SESHA_EMAIL_FROM)});
      if(method==="GET"&&path==="/api/runtime/status"){
        const nextAlarm=await this.ctx.storage.getAlarm();
        return json({
          running:true,
          mode:"event_driven_vishn_intelligence",
          intervalSeconds:null,
          lastCycleAt:await this.ctx.storage.get("lastRuntimeCycleAt")||null,
          nextCycleAt:nextAlarm?new Date(nextAlarm).toISOString():null,
          lastError:await this.ctx.storage.get("lastRuntimeError")||null,
          retryLimit:3,
          externalActionsRequireApproval:true,
          scheduledWork:"New responsibilities trigger an immediate review. Actionable intake and failed internal operations receive bounded daily follow-up; idle workspaces have no recurring alarm."
        });
      }
      if(method==="POST"&&path==="/api/intelligence/respond"){const input=await readBody();const reply=await respondInWorkspace(this.store,input.message);return json({reply});}
      if(method==="POST"&&path==="/api/intelligence/review"){const review=await reviewResponsibilities(this.store,{execute:true,workspaceId:"sesha-anonymous-workspace"});return json({review});}
      if(method==="GET"&&path==="/api/responsibilities")return json({responsibilities:await this.store.listResponsibilities()});
      if(method==="GET"&&path==="/api/assets")return json({assets:await this.store.listAssets()});
      if(method==="GET"&&path==="/api/activity"){
        const activity=(await this.store.listResponsibilities()).flatMap(item=>(item.events||[]).map(event=>({...event,responsibilityId:item.id,responsibilityTitle:item.title}))).sort((a,b)=>b.at.localeCompare(a.at));
        return json({activity:activity.slice(0,500)});
      }
      if(method==="GET"&&path==="/api/reports/summary"){
        const items=await this.store.listResponsibilities(),counts=Object.fromEntries(["active","blocked","awaiting_approval","completed","failed","cancelled"].map(s=>[s,items.filter(x=>x.status===s).length]));
        const recentChanges=items.flatMap(item=>(item.events||[]).map(event=>({...event,responsibilityId:item.id,responsibilityTitle:item.title}))).sort((a,b)=>b.at.localeCompare(a.at)).slice(0,20);
        return json({generatedAt:new Date().toISOString(),totalResponsibilities:items.length,counts,recentChanges});
      }
      if(method==="GET"&&path==="/api/operations/receivables/latest")return json({assessment:(await this.store.listReceivablesAssessments())[0]||null});
      if(method==="GET"&&path==="/api/operations/receivables/plans/latest")return json({plan:(await this.store.listReceivablesPlans())[0]||null});
      if(method==="POST"&&path==="/api/operations/receivables/assess"){
        const input=await readBody(),assessment=assessReceivables({invoices:input.invoices,payments:input.payments,asOf:input.asOf});
        await this.store.addReceivablesAssessment(assessment);
        const intelligence=await reviewReceivablesWithVishn(assessment);
        return json({assessment,intelligence},201);
      }
      if(method==="POST"&&path==="/api/operations/receivables/prioritise"){
        const input=await readBody(),result=optimiseReceivablesQueue(input),plan={id:randomUUID(),type:"receivables_priority_plan",createdAt:new Date().toISOString(),...result};
        await this.store.addReceivablesPlan(plan);return json({plan},201);
      }
      if(method==="POST"&&path==="/api/responsibilities"){
        const input=await readBody(),responsibility=createResponsibility({title:input.title||"Client proposal operation",objective:input.objective||"Prepare and verify a client proposal from supplied information.",type:"client_proposal",desiredOutcome:"A verified, approved and delivered client proposal with follow-through tracked."});
        const item={...responsibility,input:{clientName:input.clientName||"",clientRequest:input.clientRequest||"",businessProfile:input.businessProfile||{}}};
        if(typeof item.input.clientRequest!=="string"||item.input.clientRequest.trim().length<30)return json({error:"clientRequest must contain at least 30 characters."},400);
        if(!/(proposal|quote|estimate|client request|website|redesign|scope of work)/i.test(item.input.clientRequest))return json({error:"This runtime currently supports client-proposal responsibilities. Other business operations are not yet registered as executable workflows."},422);
        await this.store.createResponsibility(item);await this.ctx.storage.setAlarm(Date.now()+1000);return json({responsibility:item,execution:"scheduled"},201);
      }
      const detail=path.match(/^\/api\/responsibilities\/([a-f0-9-]{36})$/i);
      if(method==="GET"&&detail){
        const responsibility=await this.store.getResponsibility(detail[1]);if(!responsibility)return json({error:"Responsibility not found."},404);
        return json({responsibility,assets:(await this.store.listAssets()).filter(x=>x.responsibilityId===responsibility.id)});
      }
      const exportMatch=path.match(/^\/api\/responsibilities\/([a-f0-9-]{36})\/export\/(requirements\.csv|proposal\.html)$/i);
      if(method==="GET"&&exportMatch){
        const responsibility=await this.store.getResponsibility(exportMatch[1]);if(!responsibility)return json({error:"Responsibility not found."},404);
        if(exportMatch[2]==="requirements.csv")return new Response(requirementsCsv(responsibility),{headers:{"content-type":"text/csv; charset=utf-8","content-disposition":'attachment; filename="sesha-requirements.csv"'}});
        const asset=(await this.store.listAssets()).find(x=>x.responsibilityId===responsibility.id&&x.type==="proposal_draft");if(!asset)return json({error:"Proposal asset not found."},404);
        return new Response(proposalHtml(asset),{headers:{"content-type":"text/html; charset=utf-8","content-disposition":'attachment; filename="sesha-proposal.html"'}});
      }
      const advance=path.match(/^\/api\/responsibilities\/([a-f0-9-]{36})\/advance$/i);
      if(method==="POST"&&advance)return json(await advanceResponsibility(this.store,advance[1]));
      const revise=path.match(/^\/api\/responsibilities\/([a-f0-9-]{36})\/revise$/i);
      if(method==="POST"&&revise){
        const old=await this.store.getResponsibility(revise[1]);if(!old)return json({error:"Responsibility not found."},404);if(isTerminal(old.status))return json({error:"A terminal responsibility cannot be revised."},409);
        const input=await readBody(),profile=input.businessProfile||{},businessProfile={...old.input.businessProfile};
        for(const key of ["name","services","approvedPricing","deliveryCapacity"])if(typeof profile[key]==="string")businessProfile[key]=profile[key].trim().slice(0,2000);
        const next=appendEvent({...old,input:{...old.input,businessProfile},currentState:{...old.currentState,stage:"intake"},status:"active"},"business_information_updated",{fields:Object.keys(profile).filter(key=>["name","services","approvedPricing","deliveryCapacity"].includes(key))});
        await this.store.updateResponsibility(next);return json(await advanceResponsibility(this.store,old.id));
      }
      const approve=path.match(/^\/api\/responsibilities\/([a-f0-9-]{36})\/approve$/i);
      if(method==="POST"&&approve){
        const responsibility=await this.store.getResponsibility(approve[1]);if(!responsibility)return json({error:"Responsibility not found."},404);if(responsibility.status!=="awaiting_approval")return json({error:"Resolve missing information before approval."},409);
        const input=await readBody(),recipient=validateEmail(input.recipient),asset=(await this.store.listAssets()).find(x=>x.responsibilityId===responsibility.id&&x.type==="proposal_draft");if(!asset)return json({error:"No proposal asset exists to approve."},409);
        const approval={id:randomUUID(),responsibilityId:responsibility.id,decision:"approved_for_external_delivery",scope:"send_proposal_email",recipient,assetId:asset.id,contentHash:proposalContentHash(asset.content),at:new Date().toISOString()};
        const next=appendEvent({...responsibility,currentState:{...responsibility.currentState,stage:"approved_pending_delivery"}},"external_delivery_approved",{approvalId:approval.id,recipient,assetId:asset.id});
        const updated={...next,status:"blocked",approval};
        await this.store.transaction(state=>{state.approvals.unshift(approval);const i=state.responsibilities.findIndex(x=>x.id===responsibility.id);if(i<0)throw new Error("Responsibility disappeared during approval.");state.responsibilities[i]=updated;});
        return json({responsibility:updated,approval,message:"External delivery approved. Sesha has not sent it yet."});
      }
      const deliver=path.match(/^\/api\/responsibilities\/([a-f0-9-]{36})\/deliver$/i);
      if(method==="POST"&&deliver){
        const responsibility=await this.store.getResponsibility(deliver[1]);if(!responsibility)return json({error:"Responsibility not found."},404);
        const approval=responsibility.approval;if(!approval||approval.decision!=="approved_for_external_delivery")return json({error:"Explicit external-delivery approval is required."},409);
        if(responsibility.delivery?.providerMessageId)return json({responsibility,delivery:responsibility.delivery,message:"Provider acceptance was already recorded; no second send was attempted."});
        const asset=(await this.store.listAssets()).find(x=>x.id===approval.assetId);if(!asset||proposalContentHash(asset.content)!==approval.contentHash)return json({error:"The approved proposal changed. Review and approve the current version again."},409);
        const delivery=await sendProposalEmail({asset,recipient:approval.recipient,apiKey:this.env.SESHA_EMAIL_API_KEY,from:this.env.SESHA_EMAIL_FROM,idempotencyKey:"sesha-"+responsibility.id+"-"+asset.id});
        const next=appendEvent({...responsibility,delivery,currentState:{...responsibility.currentState,stage:"provider_accepted"}},"delivery_provider_accepted",{provider:delivery.provider,providerMessageId:delivery.providerMessageId,recipient:delivery.recipient});
        const updated={...next,status:"blocked"};
        await this.store.transaction(state=>{const i=state.responsibilities.findIndex(x=>x.id===responsibility.id);if(i<0)throw new Error("Responsibility disappeared during delivery recording.");state.responsibilities[i]=updated;state.deliveries.unshift({responsibilityId:responsibility.id,...delivery,assetId:asset.id});});
        return json({responsibility:updated,delivery,message:"The email provider accepted the send request. This does not prove inbox delivery or recipient receipt."});
      }
      return json({error:"Route not found."},404);
    }catch(error){return json({error:error.message||"Request failed."},error.statusCode||400);}
  }
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  headers.set("cross-origin-resource-policy", "same-origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function isSameOriginRequest(request) {
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      if (new URL(origin).origin !== new URL(request.url).origin) return false;
    } catch {
      return false;
    }
  }
  return request.headers.get("sec-fetch-site") !== "cross-site";
}

export default {
  async fetch(request,env){
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/api/health") {
      return withSecurityHeaders(json({ok:true,service:"sesha",persistence:"durable-object-sqlite",mode:"event_driven_vishn_intelligence",modelFree:true,intelligenceEngine:"vishn-independent-intelligence",backgroundExecution:"event_driven",emailDeliveryConfigured:Boolean(env.SESHA_EMAIL_API_KEY&&env.SESHA_EMAIL_FROM)}));
    }

    // The browser workbench is same-origin. Reject cross-origin writes before they
    // reach a session Durable Object; requests without Origin remain available to
    // non-browser clients, which must still possess the session cookie to resume state.
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase()) && !isSameOriginRequest(request)) {
      return withSecurityHeaders(json({ error: "Cross-origin requests are not permitted." }, 403));
    }

    const cookies=request.headers.get("cookie")||"";
    const match=cookies.match(/(?:^|; )sesha_session=([a-f0-9-]{36})/i);
    const session=match?.[1]||randomUUID();
    const id=env.STATE.idFromName(session),stub=env.STATE.get(id);
    let response;
    try { response=await stub.fetch(request); }
    catch(error) {
      const message=String(error?.message||error);
      if(/Exceeded allowed rows read or written in Durable Objects free tier/i.test(message)) {
        response=json({error:"Persistent workspace storage has reached the account’s daily free-tier allowance. It resets at 00:00 UTC; Sesha will resume when the allowance resets."},503);
      } else {
        response=json({error:"Sesha's persistent workspace is temporarily unavailable. No work was executed or marked complete."},503);
      }
    }
    const headers=new Headers(response.headers);
    if(!match) headers.append("set-cookie","sesha_session="+session+"; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=31536000");
    return withSecurityHeaders(new Response(response.body,{status:response.status,statusText:response.statusText,headers}));
  }
};
