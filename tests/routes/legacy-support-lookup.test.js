import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('../../src/db/client.js', () => ({ getDb: vi.fn() }));
import { getDb } from '../../src/db/client.js';
import { analyticsRoutes } from '../../src/routes/analytics.js';

const ownerEmail = 'owner@example.test';
const fixtureEmail = 'member@example.test';
const id = 'Fixture.case:1';
const route = {requested_mode:'explicit', requested_model:'fixture-model', first_dispatched_model:'fixture-model', last_dispatched_model:'fallback-model', dispatches:2};
let app, role, email, find, count, reads, query;
const docs = [
  {request_id:id, user_email:fixtureEmail, model:'ordinary-model', status:'success', api_key_masked:'mock-mask', usage_metadata:{mock:'not sent'}, prompt_length:11, model_routing:{...route, extra:'not returned'}},
  {request_id:id, user_email:'other@example.test', model:'separate-model', status:'error', api_key_masked:'other-mock-mask'},
  {request_id:'Fixture.case:11', user_email:fixtureEmail, model:'next-model', status:'success'},
];
const matches = criteria => docs.filter(row => Object.entries(criteria).every(([key,value]) => row[key] === value));

beforeEach(async () => {
  app = Fastify();
  role='user';
  email=fixtureEmail;
  app.addHook('onRequest', async request => { request.user={role,email}; });
  await app.register(analyticsRoutes);
  reads = vi.fn();
  find = vi.fn((filter, options) => {
    const projection = options.projection;
    query = {
      sort: vi.fn(() => query), skip: vi.fn(() => query), limit: vi.fn(() => query),
      toArray: async () => {
        reads();
        return matches(filter).map(row => {
          if (Object.keys(projection).length === 1) return row;
          const result = Object.fromEntries(Object.entries(row).filter(([key]) => projection[key] === 1));
          for (const path of Object.keys(projection).filter(key => key.includes("."))) {
            const [parent, field] = path.split(".");
            if (row[parent] && Object.hasOwn(row[parent], field)) (result[parent] ??= {})[field] = row[parent][field];
          }
          return result;
        });
      },
    };
    return query;
  });
  count = vi.fn(async filter => matches(filter).length);
  vi.mocked(getDb).mockReset().mockResolvedValue({ collection: name => {
    expect(name).toBe('requests');
    return {find, countDocuments: count};
  }});
});
afterEach(async () => { await app.close(); });
const lookup = (suffix='') => '/v1/logs?request_id='+encodeURIComponent(id)+suffix;

it('matches the opaque ID exactly and leaves query model/status and pagination bounded', async () => {
  role='owner'; email=ownerEmail;
  const result = await app.inject({url:lookup('&user_email=member%40example.test&status=success&model=ordinary-model&limit=5&skip=1')});
  expect(result.statusCode).toBe(200);
  const filter = {request_id:id, user_email:fixtureEmail, model:'ordinary-model', status:'success'};
  expect(find).toHaveBeenCalledExactlyOnceWith(filter, expect.objectContaining({maxTimeMS:3000}));
  expect(count).toHaveBeenCalledExactlyOnceWith(filter, {maxTimeMS:3000});
  expect(query.sort).toHaveBeenCalledExactlyOnceWith({created_at:-1});
  expect(query.skip).toHaveBeenCalledExactlyOnceWith(1);
  expect(query.limit).toHaveBeenCalledExactlyOnceWith(5);
  expect(result.json()).toEqual({total:1, limit:5, skip:1, logs:[{request_id:id, user_email:fixtureEmail, model:'ordinary-model', status:'success', model_routing:route}]});
});

it.each(['user','admin'])('forces %s exact support lookups to their own account and preserves old regular listing', async (currentRole) => {
  role=currentRole;
  const result = await app.inject({url:lookup('&user_email=other%40example.test')});
  expect(result.statusCode).toBe(200);
  expect(count.mock.calls[0][0]).toEqual({request_id:id, user_email:fixtureEmail});
  expect(result.json().logs.map(row=>row.user_email)).toEqual([fixtureEmail]);
  const regular = await app.inject({url:'/v1/logs?user_email=other%40example.test'});
  expect(regular.statusCode).toBe(200);
  expect(count.mock.calls[1]).toEqual([{user_email:currentRole === 'admin' ? 'other@example.test' : fixtureEmail}]);
});

it('does not open the database on invalid format or excessive exact paging; miss is an empty result', async () => {
  expect((await app.inject({url:'/v1/logs?request_id=contains%20spaces'})).statusCode).toBe(400);
  expect((await app.inject({url:lookup('&skip=501')})).statusCode).toBe(400);
  expect(getDb).not.toHaveBeenCalled();
  const result = await app.inject({url:'/v1/logs?request_id=fixture.case%3A1'});
  expect(result.json()).toEqual({total:0, limit:50, skip:0, logs:[]});
});

it('reports unavailable exact lookups without exposing errors or guessing no match', async () => {
  count.mockRejectedValueOnce(new Error('internal fixture'));
  const result = await app.inject({url:lookup()});
  expect(result.statusCode).toBe(503);
  expect(result.json()).toEqual({error:'Support lookup temporarily unavailable', code:'DB_UNAVAILABLE'});
});
