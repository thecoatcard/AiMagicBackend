import Fastify from 'fastify';
import { ObjectId } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { privateProjectWorkspaceRoutes, resolveBoundPrivateProjectAccount } from '../../src/routes/privateProjectWorkspaces.js';

const id = new ObjectId();
const replacement = new ObjectId();
const email = 'project-user@example.test';
const installationId = '11111111-1111-4111-8111-111111111111';
const session = { sessionVersion: 'v2', product: 'web', email, installationId };
const binding = { installation_id: installationId, account_email: email, product: 'web', platform: 'web',
  state: 'active', revoked_at: null, project_account_id: id };

function fixture() {
  const installation = vi.fn().mockResolvedValue(binding);
  const user = vi.fn().mockResolvedValue({ _id:id, email, status:'active' });
  const db = { collection: vi.fn(name => ({ findOne: name === 'installations' ? installation : user })) };
  return { db, installation, user };
}

describe('unmounted private project routes and immutable account guard', () => {
  it('registers nothing by default and needs ready dependencies to opt in', async () => {
    const app = Fastify({ logger:false });
    try {
      await app.register(privateProjectWorkspaceRoutes);
      for (const method of ['GET','POST','HEAD']) {
        expect((await app.inject({method,url:'/v1/workspaces/projects'})).statusCode).toBe(404);
      }
    } finally { await app.close(); }
    const notReady = Fastify({ logger:false });
    await expect(notReady.register(privateProjectWorkspaceRoutes,{enabled:true}).ready()).rejects.toThrow('dependencies are not ready');
  });

  it('queries the original issuance-bound owner, not whichever current account shares the address', async () => {
    const {db,user}=fixture();
    expect(await resolveBoundPrivateProjectAccount(db,session)).toBe(id);
    expect(user.mock.calls[0][0]).toEqual({_id:id,email,status:'active'});
    user.mockResolvedValueOnce({_id:replacement,email,status:'active'});
    expect(await resolveBoundPrivateProjectAccount(db,session)).toBeNull();
    user.mockResolvedValueOnce(null);
    expect(await resolveBoundPrivateProjectAccount(db,session)).toBeNull();
    expect(user.mock.calls.every(([lookup])=>lookup._id.equals(id))).toBe(true);
  });

  it('fails closed without a bound installation, or on revoked, support, legacy and native identities', async () => {
    const {db,user,installation}=fixture();
    installation.mockResolvedValueOnce({...binding,project_account_id:undefined});
    expect(await resolveBoundPrivateProjectAccount(db,session)).toBeNull();
    installation.mockResolvedValueOnce({...binding,revoked_at:new Date()});
    expect(await resolveBoundPrivateProjectAccount(db,session)).toBeNull();
    for (const variant of [{impersonated:true},{product:'flow'},{sessionVersion:'legacy'},{installationId:undefined}]) {
      expect(await resolveBoundPrivateProjectAccount(db,{...session,...variant})).toBeNull();
    }
    expect(user).not.toHaveBeenCalled();
    expect(installation).toHaveBeenCalledTimes(2);
  });
});
