import { describe, expect, it, vi } from 'vitest';
import { createArchiveOperations, archiveSwipeProgress } from './archiveOperations';
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => resolve = r); return { promise, resolve }; }
function harness() { const operations = createArchiveOperations(); let archived = false, current = true; const write = vi.fn(async () => {}); const request = (target: boolean, extra = {}) => operations.set({slot:'42',peerId:7,archived:target,current:()=>current,read:()=>archived,write,apply:()=>{archived=target;},...extra}); return {operations,request,write,get archived(){return archived;},leave(){current=false;}}; }
describe('archive operation lanes', () => {
  it('serializes the same peer and protects newer manual intent from an automatic sweep', async () => {
    const h=harness(), gate=deferred(); h.write.mockImplementationOnce(()=>gate.promise);
    const first=h.request(true); await Promise.resolve(); await Promise.resolve();
    const newer=h.request(false); const auto=h.request(true,{automatic:true,expectedRevision:1});
    expect(await auto).toEqual({status:'skipped'}); expect(h.write).toHaveBeenCalledTimes(1);
    gate.resolve(); expect(await first).toEqual({status:'skipped'}); const result=await newer;
    expect(result).toMatchObject({status:'applied',receipt:{before:true,archived:false}}); expect(h.archived).toBe(false); expect(h.write).toHaveBeenCalledTimes(2);
  });
  it('skips stale undo, duplicate targets, and work after leaving the account', async()=>{
    const h=harness(); const first=await h.request(true);
    if (first.status !== 'applied') throw new Error('expected a receipt');
    expect(await h.request(true)).toEqual({status:'unchanged'}); expect(h.write).toHaveBeenCalledTimes(1);
    expect(await h.request(false,{expectedRevision:first.receipt.revision})).toEqual({status:'skipped'});
    h.leave(); expect(await h.request(false)).toEqual({status:'skipped'});
  });
  it('rechecks eligibility after waiting and never lets an automatic request replace a manual lane', async()=>{
    const h=harness(), gate=deferred(); h.write.mockImplementationOnce(()=>gate.promise);
    const first=h.request(true); await Promise.resolve(); await Promise.resolve();
    expect(await h.request(true,{automatic:true})).toEqual({status:'skipped'}); gate.resolve(); await first;
    expect(await h.request(false,{automatic:true,eligible:()=>false})).toEqual({status:'skipped'}); expect(h.archived).toBe(true);
  });
  it('requires reconciliation after an uncertain write before retry',async()=>{
    const h=harness(); h.write.mockRejectedValueOnce(new Error('timeout'));
    await expect(h.request(true)).rejects.toThrow('timeout');
    await expect(h.request(true)).rejects.toThrow('уточнить'); expect(h.write).toHaveBeenCalledTimes(1);
    const reconcile=vi.fn(async()=>true); expect((await h.request(true,{reconcile})).status).toBe('applied'); expect(reconcile).toHaveBeenCalledOnce();
  });
  it('does not apply an in-flight result to a different account visit', async()=>{
    const h=harness(), gate=deferred(); h.write.mockImplementationOnce(()=>gate.promise);
    const first=h.request(true); await Promise.resolve(); await Promise.resolve(); h.leave(); gate.resolve();
    expect(await first).toEqual({status:'skipped'}); expect(h.archived).toBe(false);
  });
  it('skips the operation when leaving the account during reconciliation', async () => {
    const h = harness();
    h.write.mockRejectedValueOnce(new Error('timeout'));
    await expect(h.request(true)).rejects.toThrow('timeout');
    const reconcile = vi.fn(async () => {
      h.leave();
      return false;
    });
    expect(await h.request(true, { reconcile })).toEqual({status:'skipped'});
    expect(reconcile).toHaveBeenCalledOnce();
  });
  it('preserves uncertainty across failed checks and confirms success without another write or receipt', async () => {
    const h = harness();
    h.write.mockRejectedValueOnce(new Error('timeout'));
    await expect(h.request(true)).rejects.toThrow('timeout');
    await expect(h.request(true, { reconcile: async () => false })).rejects.toThrow('уточнить');
    const reconcile = vi.fn(async () => true);
    expect(await h.request(true, { reconcile, read: () => true })).toEqual({status:'unchanged'});
    expect(reconcile).toHaveBeenCalledOnce();
    expect(h.write).toHaveBeenCalledOnce();
  });
});
describe('archive swipe distance',()=>{
  it('clamps threshold, resists excess, and uses reversible hysteresis',()=>{
    expect(archiveSwipeProgress(63,100).ready).toBe(false);
    expect(archiveSwipeProgress(64,100).ready).toBe(true);
    expect(archiveSwipeProgress(500,1000).threshold).toBe(120);
    expect(archiveSwipeProgress(500,1000).x).toBeLessThanOrEqual(144);
    expect(archiveSwipeProgress(70,360,true).ready).toBe(true);
    expect(archiveSwipeProgress(60,360,true).ready).toBe(false);
    expect(archiveSwipeProgress(-50,360,true)).toMatchObject({ready:false,x:0,progress:0});
    expect(archiveSwipeProgress(Number.NaN, 0)).toMatchObject({ threshold: 79.2, ready: false, progress: 0, x: 0 });
    expect(archiveSwipeProgress(80, 360)).toMatchObject({ threshold: 79.2, ready: true, progress: 1, x: expect.closeTo(79.6, 1) });
  });
});
