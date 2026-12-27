import {expect,test} from 'bun:test';
import {GpuGuard} from '../src/core/3-router/gpu-guard';
test('GPU WDDM, residency, hysteresis and failure latch',async()=>{
 let util=0, apps='GPU-x, 10, C:\\Programs\\LM Studio.exe, 9200\r\n', fail=false;
 const guard=new GpuGuard({},async kind=>{if(fail)throw Error();return kind==='gpu'?`0, GPU-x, ${util}, 9200, 10000, [N/A]\r\n`:apps});
 async function sample(state:string){await guard.poll();expect(guard.getSnapshot().state).toBe(state)}
 await sample('IDLE');apps='';util=75;await sample('IDLE');util=0;await sample('IDLE');util=75;await sample('IDLE');await sample('BUSY');
 util=0;await sample('BUSY');await sample('BUSY');await sample('IDLE');apps='GPU-x, 2, trex.exe, 4096';await sample('BUSY');fail=true;await sample('UNKNOWN');expect(guard.getSnapshot().localAllowed).toBe(false);fail=false;apps='';await sample('BUSY');await sample('BUSY');await sample('IDLE');apps='GPU-x, 3, miner.exe, [N/A]';util=25;await sample('BUSY');await guard.stop();
});
