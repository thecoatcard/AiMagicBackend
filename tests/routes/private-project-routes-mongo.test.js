import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { createSession } from '../../src/auth/session.js';
import { createInstallationSession } from '../../src/auth/v2Session.js';
import { authRoutes } from '../../src/routes/auth.js';
import { closeDb, getDb } from '../../src/db/client.js';
import { getRedis } from '../../src/redis/client.js';
import { createPrivateProjectScopeReader, PROJECT_SCOPE_COLLECTION } from '../../src/db/privateProjectScopes.js';
import { preparePrivateProjectScopeCreation } from '../../src/db/privateProjectScopeCreation.js';
import { privateProjectWorkspaceRoutes } from '../../src/routes/privateProjectWorkspaces.js';

describe.skipIf(process.env.PROJECT_ROUTE_SMOKE !== 'true')('opt-in private project routes with actual v2 web auth', () => {
  it('accepts only trusted immutable bindings on two real v2 web sessions, never silently selects a workspace', async () => {
    expect(process.env.MONGODB_URI).toMatch(/^mongodb:\/\/127\.0\.0\.1:\d{1,5}$/);
    expect(process.env.MONGODB_NAME).toMatch(/^private_project_route_test_[a-f0-9]{32}$/);
    expect(process.env.REDIS_URL).toMatch(/^redis:\/\/127\.0\.0\.1:\d{1,5}$/);
    expect(Object.keys(process.env).filter(key=>key==='REDIS_URLS'||key.startsWith('REDIS_URL_'))).toEqual([]);
    expect(process.env.JWT_SECRET?.length).toBeGreaterThanOrEqual(32);
    expect(process.env.WEB_BFF_SHARED_SECRET?.length).toBeGreaterThanOrEqual(32);
    const app=Fastify({logger:false});
    const db=await getDb();
    try {
      const owners=[0,1].map(()=>({ _id:new ObjectId(), email:randomBytes(8).toString('hex')+'@example.test', status:'active', role:'user', plan:'free' }));
      await db.collection('users').insertMany(owners);
      const writer = await preparePrivateProjectScopeCreation(db);
      const reader = createPrivateProjectScopeReader(db.collection(PROJECT_SCOPE_COLLECTION));
      await app.register(authRoutes);
      await app.register(privateProjectWorkspaceRoutes,{enabled:true,database:async()=>db,reader,writer});
      const issued=await Promise.all(owners.map(async user=>{
        const {token}=await createSession(user.email,'user','free','web');
        const session=await app.inject({url:'/auth/v2/web/session',method:'POST',headers:{
          authorization:'Bearer '+token,'x-web-bff-secret':process.env.WEB_BFF_SHARED_SECRET,
        },payload:{version:'private-project-route-smoke'}});
        expect(session.statusCode).toBe(200);
        return { legacy:token, access:session.json().access_token };
      }));
      const url='/v1/workspaces/projects';
      const send=(token, method='GET', suffix='', payload, headers={})=>app.inject({
        method,url:url+suffix, ...(payload ? {payload} : {}),
        headers:{...(token?{authorization:'Bearer '+token}:{}),...headers},
      });
      expect((await send(null)).statusCode).toBe(401);
      expect((await send(issued[0].legacy)).statusCode).toBe(403);
      expect((await send(issued[0].access)).statusCode).toBe(401); // Current issuance is intentionally unbound.
      const native = await createInstallationSession({accountEmail:owners[0].email,role:'user',product:'flow',platform:'windows',version:'fixture'});
      expect((await send(native.accessToken)).statusCode).toBe(403);
      // Fixture-only trusted bindings. No production auth code performs these writes.
      for (const { _id,email } of owners) {
        expect((await db.collection('installations').updateOne({account_email:email, product:'web',state:'active'},{$set:{project_account_id:_id}})).modifiedCount).toBe(1);
      }
      for (const auth of issued) {
        const empty=await send(auth.access);
        expect(empty.statusCode).toBe(200);
        expect(empty.json()).toEqual({workspaces:[]});
        expect(empty.headers['cache-control']).toBe('private, no-store');
      }
      const named = await Promise.all(issued.map((auth,i)=>send(auth.access,'POST','',{displayName:'My ProJect '+i})));
      expect(named.map(r=>r.statusCode)).toEqual([201,201]);
      const workspaces=named.map(r=>r.json().workspace);
      for (let i=0;i<2;i++) {
        expect((await send(issued[i].access)).json()).toEqual({workspaces:[workspaces[i]]});
        expect(Object.keys(workspaces[i]).sort()).toEqual(['displayName','workspaceId']);
      }
      expect((await send(issued[0].access,'GET','?workspaceId='+workspaces[1].workspaceId)).statusCode).toBe(400);
      expect((await send(issued[0].access,'GET','',undefined,{'x-owner-id':owners[1]._id.toHexString()})).statusCode).toBe(400);
      expect((await send(issued[0].access,'POST','',{displayName:'No',ownerId:owners[1]._id.toHexString()})).statusCode).toBe(400);
      expect((await send(issued[0].access,'POST','',{displayName:'x'.repeat(2000)})).statusCode).toBe(413);
      expect((await send(issued[0].access,'GET','/'+workspaces[1].workspaceId)).statusCode).toBe(404);
      expect((await send(issued[0].access,'HEAD')).statusCode).toBe(404);
      expect(await db.collection(PROJECT_SCOPE_COLLECTION).countDocuments()).toBe(2);
      expect(await db.listCollections({name:'workspace_memory_notes'}).toArray()).toEqual([]);
    } finally {
      await app.close();
      try { await db.dropDatabase(); } finally { getRedis().disconnect(); await closeDb(); }
    }
  },20_000);
});
