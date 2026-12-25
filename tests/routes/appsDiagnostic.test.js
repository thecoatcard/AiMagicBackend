import {it,expect,vi} from 'vitest';
vi.mock('../../src/services/appsCatalog.js',()=>({listApps:vi.fn().mockResolvedValue([{id:'PRIVATE-APP',repo:'PRIVATE-REPO',error:'PRIVATE-RESPONSE'}])}));
import {appsRoutes} from '../../src/routes/apps.js';
it('apps route preserves actual returned catalogue but logs only failed count',async()=>{
 let handler;const warn=vi.fn();await appsRoutes({get:(_path,fn)=>{handler=fn;}});
 const result=await handler({log:{warn}});
 expect(result.items[0].error).toBe('PRIVATE-RESPONSE');expect(warn).toHaveBeenCalledWith({count:1},'[apps] release lookup failed');expect(JSON.stringify(warn.mock.calls)).not.toContain('PRIVATE');
});
