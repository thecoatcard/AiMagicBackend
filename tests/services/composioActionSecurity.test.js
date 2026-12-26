import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalActionJSON, canonicalMutation, mutationFenceKeys, verifiedLegacyRead,GOOGLE_CALENDAR_READ_TOOLS,verifiedReadContract } from '../../src/services/composioActionPolicy.js';
import { REVIEW_HEADERS,renderExactReview,verifyActionAssertion } from '../../src/services/composioActionReviewProof.js';

const macKey=randomBytes(32);
const tool='GMAIL_SEND_EMAIL';
const metadata={slug:tool,toolkit:{slug:'gmail'},version:'2026-12-24',tags:['writeHint'],inputParameters:{type:'object',properties:{recipient_email:{type:'string'},subject:{type:'string'},body:{type:'string'},attachment:{type:['null','object']},user_id:{type:'string'},is_html:{type:'boolean'}},required:['recipient_email','subject','body'],additionalProperties:false}};
const args={recipient_email:'fixture@example.invalid',subject:'Fixture',body:'Not a real email'};
const policy=(over={})=>canonicalMutation({tool,metadata,args,pinnedVersion:metadata.version,macKey,...over});
const principal={accountId:'account-fixture'};
const provider={owner:'fixture',toolkit:'gmail',accountId:'private-fixture'};
describe('canonical broker policy (no provider calls)',()=>{
  it('preserves exact arguments and hashes stable object order',()=>{
    expect(policy().args).toEqual({...args,user_id:'me',is_html:false});
    expect(policy({args:{body:args.body,subject:args.subject,recipient_email:args.recipient_email}}).argsDigest).toEqual(policy().argsDigest);
    expect(policy({args:{...args,is_html:true}}).argsDigest).not.toEqual(policy().argsDigest);
  });
  it.each([
    {pinnedVersion:'latest'}, {pinnedVersion:'wrong'}, {tool:'GMAIL_FORWARD_EMAIL'}, 
    {metadata:{...metadata,version:'latest'}},{metadata:{...metadata,tags:['readOnlyHint']}},
    {metadata:{...metadata,toolkit:{slug:'notion'}}},{metadata:{...metadata,inputParameters:{type:'object',unexpectedConstraint:true}}},
    {args:{...args,user_id:'other'}},{args:{...args,attachment:{path:'local.txt'}}},{args:{...args,from_email:'other@example.invalid'}},
    {args:{...args,other_credential:'fixture'}},{args:{...args,body:33}},{args:{...args,body:'x'.repeat(8001)}},
    {metadata:{...metadata,inputParameters:{type:'object',properties:{body:{type:'string',pattern:'(a+)+'}}}}},
  ])('denies unsupported or schema-inexact mutation %#',over=>expect(()=>policy(over)).toThrow());
  it('binds safe declared defaults and rejects hidden provider content or conflicting defaults',()=>{
    const withDefault={...metadata,inputParameters:{...metadata.inputParameters,properties:{...metadata.inputParameters.properties,is_html:{type:'boolean',default:false}}}};
    const explicit=policy({metadata:withDefault});
    expect(explicit.args.is_html).toBe(false);
    expect(explicit.argsDigest).toBe(policy().argsDigest);
    expect(explicit.schemaDigest).not.toBe(policy().schemaDigest);
    for(const [name,value] of [['subject','Injected'],['recipient_email','other@example.invalid'],['body','Injected'],['attachment',{path:'file'}],['is_html',true]]) {
      const altered={...metadata,inputParameters:{...metadata.inputParameters,properties:{...metadata.inputParameters.properties,[name]:{...metadata.inputParameters.properties[name],default:value}}}};
      expect(()=>policy({metadata:altered})).toThrow('ACTION_SCHEMA_UNAVAILABLE');
    }
  });
  it('uses deny-only semantic locks for near duplicates but not other accounts',()=>{
    const original=mutationFenceKeys(macKey,principal,provider,policy());
    const changed=mutationFenceKeys(macKey,principal,provider,policy({args:{...args,recipient_email:' FIXTURE@example.invalid ',subject:'Fixture ',is_html:false}}));
    expect(changed[0]).not.toBe(original[0]); expect(changed[1]).toBe(original[1]);
    expect(mutationFenceKeys(macKey,{accountId:'other'},provider,policy())).not.toEqual(original);
    expect(mutationFenceKeys(macKey,principal,{...provider,accountId:'reconnected'},policy())[1]).toEqual(original[1]);
    expect(mutationFenceKeys(macKey,principal,provider,policy({args:{...args,body:'Really different message'}}))[1]).not.toBe(original[1]);
    expect(mutationFenceKeys(macKey,principal,provider,{...policy(),args:{...args,recipient_email:[],extra_recipients:[args.recipient_email]}})[1]).toEqual(original[1]);
  });
  it('rejects non-JSON, prototype and oversized recursion',()=>{
    expect(()=>canonicalActionJSON(JSON.parse('{"__proto__":{}}'))).toThrow();
    expect(()=>canonicalActionJSON({x:NaN})).toThrow();
    expect(()=>canonicalActionJSON(Array(4))).toThrow();
  });
});

export function assertionFixture({flags=0x05,count=1,origin='https://review.fixture.invalid',rpId='review.fixture.invalid',challenge=randomBytes(32).toString('base64url'),clientChallenge=challenge,accountId='fixture',credential,privateKey,clientData={}}={}) {
  if(!credential) {
    const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
    privateKey=keys.privateKey;
    credential={id:randomBytes(32).toString('base64url'),accountId,status:'active',algorithm:-7,independentEnrollment:true,signCount:0,
      userHandle:randomBytes(32).toString('base64url'),publicKeyPem:keys.publicKey.export({type:'spki',format:'pem'})};
  }
  const raw=Buffer.from(JSON.stringify({type:'webauthn.get',challenge:clientChallenge,origin,crossOrigin:false,...clientData}));
  const data=Buffer.alloc(37); createHash('sha256').update(rpId).digest().copy(data); data[32]=flags; data.writeUInt32BE(count,33);
  const signature=sign('sha256',Buffer.concat([data,createHash('sha256').update(raw).digest()]),privateKey);
  const assertion={id:credential.id,rawId:credential.id,type:'public-key',response:{clientDataJSON:raw.toString('base64url'),authenticatorData:data.toString('base64url'),signature:signature.toString('base64url'),userHandle:credential.userHandle}};
  return {assertion,credential,privateKey,challenge,origin,rpId,accountId};
}
describe('separately enrolled WebAuthn assertion',()=>{
  it('accepts synthetic ES256 assertion with verified origin, challenge, UP+UV',()=>expect(verifyActionAssertion(assertionFixture())).toMatchObject({previousSignCount:0,signCount:1}));
  it.each([{flags:0x01},{flags:0x04},{flags:0x15},{flags:0x85},{clientChallenge:randomBytes(32).toString('base64url')},{clientData:{crossOrigin:true}},{clientData:{topOrigin:'https://other.invalid'}},{clientData:{type:'webauthn.create'}}])('rejects wrong flags, challenge or client data %#',opts=>expect(()=>verifyActionAssertion(assertionFixture(opts))).toThrow('ACTION_REVIEW_PROOF_INVALID'));
  it('rejects caller-supplied enrollment, account, origin, RP, signature and replay',()=>{
    const f=assertionFixture();
    for(const input of [
      {...f,credential:{...f.credential,independentEnrollment:false}},
      {...f,credential:{...f.credential,signCount:1}},
      {...f,accountId:'wrong'}, {...f,origin:'https://wrong.invalid'}, {...f,rpId:'fixture.invalid'},
      {...f,assertion:{...f.assertion,response:{...f.assertion.response,signature:randomBytes(64).toString('base64url')}}},
    ])expect(()=>verifyActionAssertion(input)).toThrow();
  });
  it('escapes exact payload and excludes active content',()=>{
    const html=renderExactReview({tool:'Gmail',target:'fixture',version:'v1',args:{body:'<script>alert(1)</script>'}});
    expect(html).toContain('&lt;script&gt;'); expect(html).not.toContain('<script>');
    expect(REVIEW_HEADERS['Content-Security-Policy']).toContain("frame-ancestors 'none'");
  });
});



// Legacy route classification is fail-closed even if metadata labels a
// mutation as read-only or a new unknown action has a valid schema.
describe('legacy verified read path',()=>{
  const readTool='GMAIL_FETCH_EMAILS';
  const readMeta={slug:readTool,toolkit:{slug:'gmail'},version:'v1',tags:['readOnlyHint'],inputParameters:{type:'object',properties:{query:{type:'string'},max_results:{type:'integer'},user_id:{type:'string'}},additionalProperties:false}};
  const good={tool:readTool,metadata:readMeta,args:{query:'subject:fixture',max_results:5,user_id:'me'}};
  it('allows bounded exact known read with fresh metadata',()=>expect(verifiedLegacyRead(good)).toBe(true));
  it.each([
    {tool:'GMAIL_SEND_EMAIL',metadata:{...readMeta,slug:'GMAIL_SEND_EMAIL'}},
    {tool:'GMAIL_UNKNOWN_ACTION',metadata:{...readMeta,slug:'GMAIL_UNKNOWN_ACTION'}},
    {metadata:{...readMeta,tags:[]}},
    {metadata:{...readMeta,tags:['readOnlyHint','writeHint']}},
    {metadata:{...readMeta,toolkit:{slug:'notion'}}},
    {metadata:{...readMeta,inputParameters:{type:'object',unsupported:true}}},
    {args:{query:'fixture',max_results:101}},
    {args:{query:'fixture',user_id:'someone'}},
    {args:{query:'fixture',unexpected:'value'}},
  ])('denies unknown, conflicting or broadened legacy action %#',over=>expect(verifiedLegacyRead({...good,...over})).toBe(false));
});


describe('Calendar exact source read contracts',()=>{
 const schema={type:'object',properties:{calendar_id:{type:'string'},max_results:{type:'integer'}},additionalProperties:false};
 const metadata=tool=>({slug:tool,toolkit:{slug:'googlecalendar'},version:'20261221_00',tags:['readOnlyHint'],inputParameters:schema});
 it('allows only exact Calendar reads with valid concrete versions and bounded inputs',()=>{
  for(const tool of GOOGLE_CALENDAR_READ_TOOLS){
   const meta=metadata(tool);expect(verifiedReadContract({tool,metadata:meta})).toBeTruthy();
   expect(verifiedLegacyRead({tool,metadata:meta,args:{calendar_id:'primary',max_results:5}})).toBe(true);
   expect(verifiedLegacyRead({tool,metadata:meta,args:{max_results:101}})).toBe(false);
   for(const bad of [{...meta,version:'latest'},{...meta,version:undefined},{...meta,isDeprecated:true},{...meta,isNoAuth:true},{...meta,tags:['readOnlyHint','deleteHint','updateHint']},
      {...meta,inputParameters:{type:'object',properties:{calendar_id:{type:'string',pattern:'x'}}}}])expect(verifiedReadContract({tool,metadata:bad})).toBeNull();
  }
  for(const tool of ['GOOGLECALENDAR_CREATE_EVENT','GOOGLECALENDAR_EVENTS_WATCH','GOOGLECALENDAR_BATCH_EVENTS','OUTLOOK_LIST_MESSAGES'])
   expect(verifiedReadContract({tool,metadata:metadata(tool)})).toBeNull();
 });
});
