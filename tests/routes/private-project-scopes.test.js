import { ObjectId } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { createPrivateProjectScopeReader, PROJECT_SCOPE_LIMIT } from '../../src/db/privateProjectScopes.js';

const a = new ObjectId('aaaaaaaaaaaaaaaaaaaaaaaa');
const b = new ObjectId('bbbbbbbbbbbbbbbbbbbbbbbb');
const first = '102030405060708090a0b0c0';
const archived = '102030405060708090a0b0c1';
const foreign = '102030405060708090a0b0c2';

function fixture() {
  const rows = [
    { owner_id: a.toHexString(), workspace_id: first, slot: 2, status: 'active', display_name: 'My Project' },
    { owner_id: a.toHexString(), workspace_id: archived, slot: 3, status: 'archived', display_name: 'Hidden' },
    { owner_id: b.toHexString(), workspace_id: foreign, slot: 0, status: 'active', display_name: 'Other Project' },
  ];
  const visible = (row, filter) => row.owner_id === filter.owner_id && row.status === filter.status &&
    row.slot >= filter.slot.$gte && row.slot < filter.slot.$lt &&
    (!filter.workspace_id || row.workspace_id === filter.workspace_id);
  const cursor = { sort: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), toArray: vi.fn() };
  const collection = {
    findOne: vi.fn(async filter => rows.find(row => visible(row, filter))),
    find: vi.fn(filter => {
      cursor.toArray.mockResolvedValue(rows.filter(row => visible(row, filter)));
      return cursor;
    }),
  };
  return { rows, cursor, collection, scopes: createPrivateProjectScopeReader(collection) };
}

describe('private project workspace selection', () => {
  it('has no existence-only query and returns identical misses for foreign, archived and absent IDs', async () => {
    const {scopes, collection} = fixture();
    const own = await scopes.authorize({accountId:a, workspaceId:first});
    expect(own).toEqual({ownerId:a.toHexString(), workspaceId:first});
    expect(Object.isFrozen(own)).toBe(true);
    for (const workspaceId of [archived, foreign, 'dddddddddddddddddddddddd']) {
      expect(await scopes.authorize({accountId:a, workspaceId})).toBeNull();
    }
    expect(collection.findOne.mock.calls.map(([filter]) => filter)).toEqual(
      [first,archived,foreign,'dddddddddddddddddddddddd'].map(workspace_id => ({
        owner_id:a.toHexString(), workspace_id, status:'active',
        slot:{$gte:0,$lt:PROJECT_SCOPE_LIMIT},
      })),
    );
    expect(await scopes.authorize({accountId:b, workspaceId:first})).toBeNull();
    expect(await scopes.authorize({accountId:b, workspaceId:foreign})).toEqual({ownerId:b.toHexString(), workspaceId:foreign});
  });

  it('fails closed without the canonical account ObjectId or an opaque project ID', async () => {
    const {scopes, collection} = fixture();
    for (const accountId of [null,a.toHexString(),'user@example.test',{}]) {
      expect(await scopes.authorize({accountId, workspaceId:first})).toBeNull();
      expect(await scopes.list({accountId})).toEqual([]);
    }
    for (const workspaceId of ['default','',{$ne:null},first.toUpperCase()]) {
      expect(await scopes.authorize({accountId:a, workspaceId})).toBeNull();
    }
    expect(collection.findOne).not.toHaveBeenCalled();
    expect(collection.find).not.toHaveBeenCalled();
  });

  it('lists only private active IDs, with a hard read bound and no owner, status or slot in output', async () => {
    const {scopes, collection, cursor} = fixture();
    expect(await scopes.list({accountId:a})).toEqual([{workspaceId:first,displayName:'My Project'}]);
    expect(await scopes.list({accountId:b})).toEqual([{workspaceId:foreign,displayName:'Other Project'}]);
    expect(cursor.limit).toHaveBeenCalledWith(PROJECT_SCOPE_LIMIT);
    expect(cursor.sort).toHaveBeenCalledWith({slot:1, workspace_id:1});
    expect(collection.find).toHaveBeenCalledWith(
      {owner_id:a.toHexString(),status:'active',slot:{$gte:0,$lt:PROJECT_SCOPE_LIMIT}},
      {projection:{_id:0,owner_id:1,workspace_id:1,status:1,slot:1,display_name:1}},
    );
  });

  it('does not authorize malformed persisted rows and propagates DB failure instead of confusing it with not-found', async () => {
    const {scopes, rows, collection} = fixture();
    rows[0].slot = 1.5;
    expect(await scopes.authorize({accountId:a, workspaceId:first})).toBeNull();
    expect(await scopes.list({accountId:a})).toEqual([]);
    collection.findOne.mockResolvedValueOnce({owner_id:[a.toHexString(),b.toHexString()],workspace_id:first,status:'active',slot:2});
    expect(await scopes.authorize({accountId:a, workspaceId:first})).toBeNull();
    collection.findOne.mockRejectedValueOnce(new Error('storage down'));
    await expect(scopes.authorize({accountId:a, workspaceId:first})).rejects.toThrow('storage down');
  });
});
