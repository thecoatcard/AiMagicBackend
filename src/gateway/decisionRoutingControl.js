import { config } from '../config.js';
import { getSystemConfigCached, setDecisionRoutingSetting, DECISION_ROUTING_SETTING } from '../redis/systemConfig.js';

const DEFAULT_ENABLED=true;
const WRITE_DEADLINE_MS=5_000;

export function createDecisionRoutingControl({
  deploymentAllowed=()=>config.gatewayDecisionRoutingEnabled===true,
  read=()=>getSystemConfigCached(DECISION_ROUTING_SETTING,{maxAgeMs:2_000}),
  write=enabled=>setDecisionRoutingSetting(enabled),
  writeDeadlineMs=WRITE_DEADLINE_MS,
}={}){
  async function getDecisionRoutingControl(){
    const allowed=deploymentAllowed()===true;
    try{
      const value=await read();
      if(value!=='0'&&value!=='1')throw new Error('Invalid Decision routing setting');
      const configuredEnabled=value==='1';
      return {configuredEnabled,enabled:allowed&&configuredEnabled,deploymentAllowed:allowed,defaultEnabled:DEFAULT_ENABLED,available:true};
    }catch{
      return {configuredEnabled:null,enabled:false,deploymentAllowed:allowed,defaultEnabled:DEFAULT_ENABLED,available:false};
    }
  }
  async function isDecisionRoutingEnabled(){
    if(deploymentAllowed()!==true)return false;
    return (await getDecisionRoutingControl()).enabled;
  }
  async function setDecisionRoutingControl(enabled){
    if(typeof enabled!=='boolean')throw Object.assign(new Error('Expected enabled boolean'),{statusCode:400,code:'INVALID_DECISION_SETTING'});
    if(enabled&&deploymentAllowed()!==true)throw Object.assign(new Error('Decision routing is disabled by the deployment safety switch.'),{statusCode:409,code:'DECISION_DEPLOYMENT_DISABLED'});
    let timer;
    try{
      // Do not tell the owner a timed-out write failed definitively; it may
      // still commit, and the durable read/publication fence handles recovery.
      await Promise.race([Promise.resolve().then(()=>write(enabled)),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Object.assign(new Error('Decision routing change could not be confirmed. Refresh before retrying.'),{statusCode:503,code:'DECISION_SETTING_UNCONFIRMED'})),writeDeadlineMs);
      })]);
    }finally{clearTimeout(timer);}
  }
  return {getDecisionRoutingControl,isDecisionRoutingEnabled,setDecisionRoutingControl};
}
const control=createDecisionRoutingControl();
export const {getDecisionRoutingControl,isDecisionRoutingEnabled,setDecisionRoutingControl}=control;
