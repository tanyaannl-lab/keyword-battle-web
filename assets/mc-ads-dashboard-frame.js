/* Mount the verified standalone MC report with its own origin and per-account draft storage. */
(() => {
  'use strict';

  const mounts = new WeakMap();
  // The outer storage prefix separates accounts and reporting weeks. Only
  // drafts are week-specific. Legacy product settings and manual logs retain
  // their per-account store. Shared campaign goals never use this storage.
  function validKey(name) {
    return typeof name === 'string' && name.startsWith('mc-ads:review:') && name.length <= 2048;
  }

  function safeJSON(value) {
    return JSON.stringify(value).replace(/</g,'\\u003c').replace(/\u2028/g,'\\u2028').replace(/\u2029/g,'\\u2029');
  }

  // This function runs in the opaque frame. Only the review's own storage
  // entries are seeded. No workspace token or other account key enters it.
  function initStorage(entries, channel, parentOrigin, available, week, weekOptions, abaRestore) {
    const values = new Map(entries);
    const bootstrap = document.currentScript;
    const policy = bootstrap.previousElementSibling;
    bootstrap.remove();
    if (policy && policy.hasAttribute('data-mc-frame-policy')) policy.remove();

    // Fragment links in about:srcdoc otherwise resolve against the host URL.
    // Use its own location so the standalone router and browser Back both work.
    window.addEventListener('click', event => {
      const link = event.target.closest?.('a[href^="#"]');
      if (!link || link.target || event.defaultPrevented || event.button !== 0 ||
          event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
      event.preventDefault();
      location.hash = link.getAttribute('href');
    });


    const published = new Set(weekOptions.map(option => option.value));
    let sequence = 0;
    let queue = Promise.resolve();
    function fetchPeriodWeek(requestedWeek, signal) {
      if (signal?.aborted) throw new DOMException('已取消读取。', 'AbortError');
      if (requestedWeek === week && typeof feed !== 'undefined' && feed.week === week) return feed;
      const id = ++sequence;
      const pipe = new MessageChannel();
      return new Promise((resolve, reject) => {
        function clean() {
          signal?.removeEventListener('abort', abort);
          pipe.port1.close();
        }
        function abort() {
          clean();
          parent.postMessage({channel, periodCancel:id}, parentOrigin);
          reject(new DOMException('已取消读取。', 'AbortError'));
        }
        pipe.port1.onmessage = event => {
          clean();
          const result = event.data;
          if (result?.id === id && result.week === requestedWeek && result.feed?.week === requestedWeek) {
            resolve(result.feed);
          } else {
            reject(new Error('周报读取失败，可重新加载该周期。'));
          }
        };
        pipe.port1.onmessageerror = () => {
          clean();
          reject(new Error('周报传输失败，可重新加载该周期。'));
        };
        signal?.addEventListener('abort', abort, {once:true});
        try {
          parent.postMessage({channel, periodRead:{id, week:requestedWeek}}, parentOrigin, [pipe.port2]);
        } catch (error) {
          clean();
          pipe.port2.close();
          reject(error);
        }
      });
    }
    Object.defineProperty(window, 'MCAdsPeriodSource', {value:Object.freeze({
      listWeeks() { return Array.from(published); },
      readWeek(requestedWeek, signal) {
        if (!published.has(requestedWeek)) return Promise.reject(new Error('所选周尚未发布。'));
        // Back-pressure the historical RPC and release each large payload as soon as consumed.
        const read = queue.then(() => fetchPeriodWeek(requestedWeek, signal));
        queue = read.then(() => undefined, () => undefined);
        return read;
      }
    })});

    Object.defineProperty(window, 'MCBidSettings', {value:Object.freeze({
      read(campaign,kind,mode) {
        return new Promise((resolve,reject)=>{
          const pipe=new MessageChannel();
          const alarm=setTimeout(()=>{finish();reject(new Error('查询超时，请刷新设置。'))},25000);
          function finish(){clearTimeout(alarm);pipe.port1.close()}
          pipe.port1.onmessage=e=>{
            finish();
            if(e.data?.ok===true)resolve(e.data.result);
            else reject(new Error(e.data?.error||'读取竞价失败。'));
          };
          pipe.port1.onmessageerror=()=>{finish();reject(new Error('数据传输失败。'))};
          try{parent.postMessage({channel,bidRead:{campaign,kind,mode}},parentOrigin,[pipe.port2])}
          catch{finish();pipe.port2.close();reject(new Error('请刷新看板后重试。'))}
        });
      }
    })});

    // Each reply is bound to the requesting frame's private port, even when
    // two requests finish out of order. No session, URL or RPC name is exposed.
    function sharedRequest(action, value) {
      return new Promise((resolve,reject) => {
        const pipe = new MessageChannel();
        const timeout = setTimeout(() => {
          finish();
          reject(new Error(action === 'save' ? '保存超时，请重新读取目标后核对结果。' : '读取超时，请重试。'));
        }, 25000);
        function finish() { clearTimeout(timeout); pipe.port1.close(); }
        pipe.port1.onmessage = ({data}) => {
          finish();
          if (data?.ok === true) return resolve(data.result);
          const error = new Error(data?.error || '请求失败，请重试。');
          if (data?.conflict === true) error.code = 'conflict';
          reject(error);
        };
        pipe.port1.onmessageerror = () => { finish(); reject(new Error('数据传输失败，请重新加载看板。')); };
        try { parent.postMessage({channel,sharedQuery:{action,value}},parentOrigin,[pipe.port2]); }
        catch { finish(); pipe.port2.close(); reject(new Error('请刷新看板后重试。')); }
      });
    }
    Object.defineProperty(window, 'MCAdsShared', {value:Object.freeze({
      budgets() { return sharedRequest('budgets'); },
      goals(since = -1) { return sharedRequest('goals',since); },
      save(row) { return sharedRequest('save',row); }
    })});


    // The child receives no account credentials. Only the fixed four methods
    // below can reach the host; canceling confirmation is not a failed change.
    function sendOperation(method, args) {
      return new Promise((resolve,reject) => {
        const pipe=new MessageChannel();
        const change=method==='submit';
        const timer=setTimeout(()=>{
          done();
          reject(new Error(change?'提交结果未知，请先查看操作记录，切勿重复提交。':'请求超时，请刷新操作记录。'));
        },change?135000:28000);
        function done(){ clearTimeout(timer);pipe.port1.close(); }
        pipe.port1.onmessage=({data})=>{
          done();
          if(data?.ok===true)return resolve(data.result);
          const e=new Error(data?.error||'广告操作未完成，请核对操作记录。');
          if(data?.cancelled===true)e.code='cancelled';
          reject(e);
        };
        pipe.port1.onmessageerror=()=>{done();reject(new Error('未收到完整回执，请先核对操作记录。'));};
        try{parent.postMessage({channel,operation:{method,args}},parentOrigin,[pipe.port2]);}
        catch{done();pipe.port2.close();reject(new Error('无法连接广告看板，请重新登录。'));}
      });
    }
    Object.defineProperty(window,'MCAdsOps',{value:Object.freeze({
      status(){return sendOperation('status',{});},
      inspect(id,campaign){return sendOperation('inspect',{id,campaign});},
      submit(id,campaign,snapshotId,action){return sendOperation('submit',{id,campaign,snapshotId,action});},
      poll(id){return sendOperation('poll',{id});}
    })});


    Object.defineProperty(window, 'MCAdsABA', {value:Object.freeze({
      restore:abaRestore,
      remember(value) { parent.postMessage({channel,abaFocus:value},parentOrigin); },
      request(query) {
        return new Promise((resolve,reject) => {
          const pipe = new MessageChannel();
          const timeout = setTimeout(() => {
            pipe.port1.close();
            reject(new Error('ABA 请求超时，请重新读取以确认结果。'));
          },60000);
          function finish() { clearTimeout(timeout); pipe.port1.close(); }
          pipe.port1.onmessage = event => {
            finish();
            if (event.data?.ok === true) resolve(event.data.result);
            else {
              const error = new Error(event.data?.error || 'ABA 请求失败，请重试。');
              if (event.data?.conflict === true) error.code = 'conflict';
              reject(error);
            }
          };
          pipe.port1.onmessageerror = () => { finish(); reject(new Error('ABA 数据传输失败，请重试。')); };
          try { parent.postMessage({channel,abaQuery:query},parentOrigin,[pipe.port2]); }
          catch (error) { finish(); reject(error); }
        });
      }
    })});
    let denied = !available;
    const storage = {
      get length() { return values.size; },
      key(index) { return Array.from(values.keys())[index] ?? null; },
      getItem(name) { return values.get(String(name)) ?? null; },
      setItem(name, value) {
        if (denied) throw new DOMException('Storage unavailable', 'QuotaExceededError');
        name = String(name); value = String(value);
        values.set(name, value);
        parent.postMessage({channel, name, value}, parentOrigin);
      },
      removeItem(name) {
        name = String(name);
        values.delete(name);
        parent.postMessage({channel, name, value:null}, parentOrigin);
      }
    };
    Object.defineProperty(window, 'localStorage', {value:storage, configurable:false});
    function warn() {
      if (!document.body || document.getElementById('mc-storage-warning')) return;
      const message = document.createElement('p');
      message.id = 'mc-storage-warning';
      message.setAttribute('role','status');
      message.textContent = '本机存储不可用或已满。请导出调整草稿和操作记录。共享目标的保存状态以云端回执为准。';
      document.body.prepend(message);
    }
    document.addEventListener('DOMContentLoaded', () => {
      const picker = document.getElementById('filter-week');
      if (picker && weekOptions.some(option => option.value === week)) {
        picker.replaceChildren(...weekOptions.map(option => new Option(option.label, option.value)));
        picker.value = week;
        picker.closest('label').hidden = false;
        picker.addEventListener('change', () => {
          parent.postMessage({channel, selectWeek:picker.value}, parentOrigin);
        });
      }
      parent.postMessage({channel, ready:true}, parentOrigin);
    }, {once:true});
    if (denied) document.addEventListener('DOMContentLoaded', warn, {once:true});
    window.addEventListener('message', event => {
      if (event.source !== parent || event.origin !== parentOrigin || event.data?.channel !== channel) return;
      if (event.data.business) window.MCAdsBusiness?.update(week, event.data.business);
      if (event.data.storageFailed === true) {
        denied = true;
        warn();
      }
    });
  }

  function clear(iframe) {
    const previous = mounts.get(iframe);
    if (previous) {
      previous.cancelPeriodRead();
      previous.cancelShared();
      window.removeEventListener('message', previous.onMessage);
      mounts.delete(iframe);
    }
    iframe.removeAttribute('srcdoc');
    iframe.removeAttribute('src');
  }

  function mount(iframe, template, userId, feed, business, weekOptions = [], onSelectWeek, onReadPeriodWeek, inventory = {status:'unavailable',data:null}, aba = {}) {
    const week = feed.week;
    if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(week) || typeof template !== 'string' || !/<head\s*>/i.test(template))
      throw new Error('看板文件格式或周次无效。');
    clear(iframe);
    const accountBase = 'mc:ads-dashboard:' + encodeURIComponent(userId) + ':';
    const base = accountBase + week + ':';
    const persistent = accountBase + 'optimizer:';
    const isOpt = name => /^mc-ads:review:opt:MCUS:v1:[gl]:/.test(name);
    const storageKey = name => (isOpt(name) ? persistent : base) + name;
    const channel = crypto.randomUUID();
    const entries = [];
    let available = true;
    try {
      for (let i=0; i<localStorage.length; i++) {
        const key = localStorage.key(i);
        const bucket=key?.startsWith(base)?base:key?.startsWith(persistent)?persistent:null;
        if (!bucket) continue;
        const name=key.slice(bucket.length);
        if (!validKey(name)||storageKey(name)!==key) continue;
        const value=localStorage.getItem(key);
        if (value!==null) entries.push([name,value]);
      }
    } catch { available = false; }
    const args = safeJSON([entries,channel,location.origin,available,week,weekOptions,aba.restore || null]);
    const runtime = '<script type="application/json" id="mc-ads-runtime">' + safeJSON({feed,business,inventory}) + '<\/script>';
    const init = '<script>(' + initStorage.toString() + ')(...' + args + ');<\/script>';
    const policy = '<meta data-mc-frame-policy http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; object-src \'none\'; base-uri \'none\'; form-action \'none\'">';
    const slot = '<script id="mc-ads-runtime" type="application/json"></script>';
    if (!template.includes(slot)) throw new Error('看板页面版本不匹配，请刷新后重试。');
    const doc = template.replace(slot, () => runtime).replace(/<head\s*>/i, head => head + policy + init);
    const state = {onMessage, ready:false, week, channel, business, periodRead:null, cancelPeriodRead, cancelShared};
    const pending = new Set();

    function cancelShared() {
      for (const controller of pending) controller.abort();
      pending.clear();
    }
    async function sendShared(query,port) {
      const controller = new AbortController();
      const {signal} = controller;
      pending.add(controller);
      const timer = setTimeout(() => controller.abort(), 22000);
      function reply(payload) {
        if (mounts.get(iframe) === state) port.postMessage(payload);
      }
      function abort() {
        reply({ok:false,error:query.action === 'save' ? '保存未确认，请重新读取目标后核对结果。' : '读取中断，请重试。'});
        port.close();
      }
      signal.addEventListener('abort',abort,{once:true});
      try {
        if (typeof aba.shared !== 'function') throw new Error('请更新看板主程序后刷新。');
        const result = await aba.shared(query,signal);
        if (!signal.aborted) reply({ok:true,result});
      } catch (error) {
        if (!signal.aborted) reply({ok:false,error:error.message,conflict:error.code === 'conflict'});
      } finally {
        clearTimeout(timer);
        pending.delete(controller);
        signal.removeEventListener('abort',abort);
        port.close();
      }
    }


    // Reusing the lifecycle's pending registry ensures that switching weeks
    // aborts reads and closes any open confirmation before credentials change.
    async function sendOperation(query,port) {
      const controller=new AbortController(), {signal}=controller;
      const change=query.method==='submit';
      const timer=setTimeout(()=>controller.abort(),change?125000:24000);
      pending.add(controller);
      function reply(data) {
        if(mounts.get(iframe)===state)port.postMessage(data);
      }
      function abort() {
        reply({ok:false,error:change?'未收到提交回执，请先查看操作记录。':'操作读取中断，请重新加载。'});
        port.close();
      }
      signal.addEventListener('abort',abort,{once:true});
      try{
        if(typeof aba.operation!=='function')throw new Error();
        const result=await aba.operation(query,signal);
        if(!signal.aborted)reply({ok:true,result});
      }catch(e){
        if(!signal.aborted)reply({ok:false,error:e?.ops===true?e.message:'广告操作未完成，请先核对操作记录。',
          cancelled:e?.ops===true&&e?.code==='cancelled'});
      }finally{
        clearTimeout(timer);pending.delete(controller);
        signal.removeEventListener('abort',abort);port.close();
      }
    }


    function cancelPeriodRead() {
      const active = state.periodRead;
      if (!active) return;
      state.periodRead = null;
      active.controller.abort();
      active.port.close();
    }
    async function sendPeriodWeek(query, port) {
      if (!port) return;
      const {id, week:requestedWeek} = query;
      if (!Number.isSafeInteger(id) || id <= 0 || !weekOptions.some(option => option.value === requestedWeek) ||
          typeof onReadPeriodWeek !== 'function' || state.periodRead) {
        try { port.postMessage({id, week:requestedWeek, error:true}); } finally { port.close(); }
        return;
      }
      const active = {id, port, controller:new AbortController()};
      state.periodRead = active;
      const ownsRequest = () => mounts.get(iframe) === state && state.periodRead === active;
      try {
        const historicalFeed = await onReadPeriodWeek(requestedWeek, active.controller.signal);
        if (ownsRequest()) port.postMessage({id, week:requestedWeek, feed:historicalFeed});
      } catch {
        if (ownsRequest()) port.postMessage({id, week:requestedWeek, error:true});
      } finally {
        if (state.periodRead === active) state.periodRead = null;
        port.close();
      }
    }

    function onMessage(event) {
      const data = event.data;
      if (event.source !== iframe.contentWindow || event.origin !== 'null' ||
          !data || data.channel !== channel) return;
      if (data.operation && typeof data.operation==='object' && event.ports.length===1) {
        void sendOperation(data.operation,event.ports[0]);
        return;
      }
      if (data.sharedQuery && typeof data.sharedQuery === 'object' && event.ports[0]) {
        void sendShared(data.sharedQuery, event.ports[0]);
        return;
      }
      if (data.bidRead && event.ports[0]) {
        const port = event.ports[0];
        (async()=>{
          try {
            if(!aba.readBid) throw new Error('请更新看板主程序后刷新。');
            const result=await aba.readBid(data.bidRead);
            if(mounts.get(iframe)===state)port.postMessage({ok:true,result});
          } catch(e) {
            if(mounts.get(iframe)===state)port.postMessage({ok:false,error:e.message});
          } finally {port.close()}
        })();
        return;
      }
      if (Object.hasOwn(data,'abaFocus')) {
        aba.remember?.(data.abaFocus);
        return;
      }
      if (data.abaQuery && typeof data.abaQuery === 'object' && event.ports[0]) {
        const port = event.ports[0];
        (async () => {
          try {
            if (!aba.request) throw new Error('ABA 功能暂不可用。');
            const result = await aba.request(data.abaQuery);
            if (mounts.get(iframe) === state) port.postMessage({ok:true,result});
          } catch (error) {
            if (mounts.get(iframe) === state) port.postMessage({ok:false,error:error.message,conflict:error.code === 'conflict'});
          } finally { port.close(); }
        })();
        return;
      }
      if (data.periodRead && typeof data.periodRead === 'object') {
        void sendPeriodWeek(data.periodRead, event.ports[0]);
        return;
      }
      if (Number.isSafeInteger(data.periodCancel)) {
        if (state.periodRead?.id === data.periodCancel) cancelPeriodRead();
        return;
      }
      if (data.ready === true) {
        state.ready = true;
        updateBusiness(iframe, week, state.business);
        return;
      }
      if (typeof data.selectWeek === 'string') {
        if (data.selectWeek !== week && weekOptions.some(option => option.value === data.selectWeek)) {
          onSelectWeek?.(data.selectWeek);
        }
        return;
      }
      if (!validKey(data.name)) return;
      try {
        if (data.value === null) localStorage.removeItem(storageKey(data.name));
        else if (typeof data.value === 'string') localStorage.setItem(storageKey(data.name), data.value);
      } catch {
        iframe.contentWindow.postMessage({channel,storageFailed:true}, '*');
      }
    }
    mounts.set(iframe,state);
    iframe.setAttribute('referrerpolicy','no-referrer');
    iframe.setAttribute('sandbox','allow-scripts allow-downloads allow-modals allow-popups allow-popups-to-escape-sandbox');
    window.addEventListener('message',onMessage);
    iframe.srcdoc = doc;
  }

  function updateBusiness(iframe, week, business) {
    const state = mounts.get(iframe);
    if (!state || state.week !== week) return;
    state.business = business;
    if (state.ready) iframe.contentWindow.postMessage({channel:state.channel, business}, '*');
  }

  window.MCAdsFrame = Object.freeze({mount,clear,updateBusiness});
})();
