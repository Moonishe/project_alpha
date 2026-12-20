import { describe, expect, it, vi } from 'vitest';
import { createArchiveOperations, archiveSwipeProgress, findDialogAcrossPages } from './archiveOperations';
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => resolve = r); return { promise, resolve }; }
function harness() { const operations = createArchiveOperations(); let archived = false, current = true; const write = vi.fn(async () => {}); const request = (target: boolean, extra = {}) => operations.set({slot:'42',peerId:7,archived:target,current:()=>current,read:()=>archived,write,apply:()=>{archived=target;},...extra}); return {operations,request,write,get archived(){return archived;},leave(){current=false;}}; }
describe('archive operation lanes', () => {
  it('serializes the same peer and protects newer manual intent from an automatic sweep', async () => {
    const h=harness(), gate=deferred(); h.write.mockImplementationOnce(()=>gate.promise);
    const first=h.request(true); await Promise.resolve(); await Promise.resolve();
    const newer=h.request(false); const auto=h.request(true,{automatic:true,expectedRevision:1});
    expect(await auto).toBeNull(); expect(h.write).toHaveBeenCalledTimes(1);
    gate.resolve(); expect(await first).toBeNull(); const receipt=await newer;
    expect(receipt).toMatchObject({before:true,archived:false}); expect(h.archived).toBe(false); expect(h.write).toHaveBeenCalledTimes(2);
  });
  it('skips stale undo, duplicate targets, and work after leaving the account', async()=>{
    const h=harness(); const first=await h.request(true); expect(first).not.toBeNull();
    expect(await h.request(true)).toBeNull(); expect(h.write).toHaveBeenCalledTimes(1);
    expect(await h.request(false,{expectedRevision:first!.revision})).toBeNull();
    h.leave(); expect(await h.request(false)).toBeNull();
  });
  it('rechecks eligibility after waiting and never lets an automatic request replace a manual lane', async()=>{
    const h=harness(), gate=deferred(); h.write.mockImplementationOnce(()=>gate.promise);
    const first=h.request(true); await Promise.resolve(); await Promise.resolve();
    expect(await h.request(true,{automatic:true})).toBeNull(); gate.resolve(); await first;
    expect(await h.request(false,{automatic:true,eligible:()=>false})).toBeNull(); expect(h.archived).toBe(true);
  });
  it('requires reconciliation after an uncertain write before retry',async()=>{
    const h=harness(); h.write.mockRejectedValueOnce(new Error('timeout'));
    await expect(h.request(true)).rejects.toThrow('timeout');
    await expect(h.request(true)).rejects.toThrow('уточнить'); expect(h.write).toHaveBeenCalledTimes(1);
    const reconcile=vi.fn(async()=>true); expect(await h.request(true,{reconcile})).not.toBeNull(); expect(reconcile).toHaveBeenCalledOnce();
  });
  it('does not apply an in-flight result to a different account visit', async()=>{
    const h=harness(), gate=deferred(); h.write.mockImplementationOnce(()=>gate.promise);
    const first=h.request(true); await Promise.resolve(); await Promise.resolve(); h.leave(); gate.resolve();
    expect(await first).toBeNull(); expect(h.archived).toBe(false);
  });
  it('returns null instead of rejecting when leaving the account during reconciliation', async () => {
    const h = harness();
    h.write.mockRejectedValueOnce(new Error('timeout'));
    await expect(h.request(true)).rejects.toThrow('timeout');
    const reconcile = vi.fn(async () => {
      h.leave();
      return false;
    });
    expect(await h.request(true, { reconcile })).toBeNull();
    expect(reconcile).toHaveBeenCalledOnce();
  });
});
describe('findDialogAcrossPages', () => {
  it('finds an older chat on a later page without stopping on the first page miss', async () => {
    const loadPage = vi.fn(async (reset: boolean) => {
      if (reset) return { dialogs: [{ id: 1, archived: false }], done: false, resync_id: 10 };
      const call = loadPage.mock.calls.length;
      if (call === 2) return { dialogs: [{ id: 2, archived: false }], done: false, resync_id: 10 };
      return { dialogs: [{ id: 77, archived: true }], done: true, resync_id: 10 };
    });
    await expect(findDialogAcrossPages(loadPage, 77, () => true)).resolves.toEqual({ id: 77, archived: true });
    expect(loadPage.mock.calls).toEqual([[true], [false], [false]]);
  });
  it('stops on repeating pages, resync changes, maxPages, or account switch', async () => {
    const repeating = vi.fn(async () => ({ dialogs: [{ id: 1 }], done: false, resync_id: 1 }));
    await expect(findDialogAcrossPages(repeating, 99, () => true)).resolves.toBeNull();
    expect(repeating).toHaveBeenCalledTimes(2);

    const changedResync = vi.fn(async (reset: boolean) => ({
      dialogs: [{ id: reset ? 1 : 2 }], done: false, resync_id: reset ? 1 : 2,
    }));
    await expect(findDialogAcrossPages(changedResync, 99, () => true)).resolves.toBeNull();
    expect(changedResync).toHaveBeenCalledTimes(2);

    let active = true;
    const switchMidWalk = vi.fn(async () => {
      active = false;
      return { dialogs: [{ id: 1 }], done: false, resync_id: 1 };
    });
    await expect(findDialogAcrossPages(switchMidWalk, 99, () => active)).resolves.toBeNull();
    expect(switchMidWalk).toHaveBeenCalledTimes(1);

    let seq = 0;
    const capped = vi.fn(async () => ({ dialogs: [{ id: ++seq }], done: false, resync_id: 1 }));
    await expect(findDialogAcrossPages(capped, 999, () => true, 3)).resolves.toBeNull();
    expect(capped).toHaveBeenCalledTimes(3);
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
