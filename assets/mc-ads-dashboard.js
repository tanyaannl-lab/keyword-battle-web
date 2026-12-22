(() => {
  'use strict';
  const id = name => document.getElementById(name);
  const shell = id('appShell'), frame = id('adsFrame'), panel = id('statusPanel');
  const loading = id('loading'), status = id('status'), retry = id('retry');
  const picker = id('adWeek'), config = window.KB_CONFIG;
  const login = '../index.html?next=ads-dashboard';
  const project = 'https://peykqsnlistkhrqsiulx.supabase.co';
  const maxRaw = 64 * 1024 * 1024, maxPacked = 16 * 1024 * 1024;
  let request, selection, auth, template, weeks = [], abaFocus = null;

  function clearWeek() {
    selection?.abort();
    selection = null;
    window.MCAdsFrame?.clear(frame);
    frame.hidden = true;
    panel.hidden = false;
    retry.hidden = true;
  }

  function reset() {
    request?.abort();
    request = null;
    clearWeek();
    auth = null;
    abaFocus = null;
    weeks = [];
    picker.replaceChildren();
    id('weekControl').hidden = true;
    id('userEmail').textContent = '';
    shell.hidden = true;
    loading.hidden = false;
    loading.textContent = '正在验证登录状态…';
  }

  async function rpc(name, args, signal) {
    const res = await fetch(project + '/rest/v1/rpc/' + name, {
      method: 'POST', cache: 'no-store', redirect: 'error', signal,
      headers: {'Content-Type':'application/json', apikey:config.SUPABASE_PUBLISHABLE_KEY,
        Authorization:'Bearer ' + auth.session.access_token}, body:JSON.stringify(args)
    });
    if (name==='mc_sp_bid_read'&&!res.ok) {
      throw new Error(res.status===404?'尚未安装竞价读取 SQL。':res.status===403?'无竞价查看权限。':
        res.status===401?'请重新登录。':'竞价服务暂时不可用，请刷新设置。');
    }
    if (!res.ok && ['mc_ads_budget_snapshot','mc_ads_goals_read','mc_ads_goal_set'].includes(name)) {
      const code = (await res.json().catch(() => null))?.code;
      const write = name === 'mc_ads_goal_set';
      const error = new Error(code === '40001' ? '该活动的目标已被其他人更新，请重新读取并核对。' :
        res.status === 401 ? '登录已过期，请重新登录。' :
        res.status === 403 || code === '42501' ? (write ? '当前账号没有编辑目标的权限。' : '当前账号没有查看权限。') :
        res.status === 404 ? '尚未安装每日预算和共享目标接口，请检查数据库更新。' :
        code === '22023' ? '请检查活动、目标及提醒门槛。' :
        write ? '保存未确认，请重新读取活动目标后核对。' : '共享数据服务暂不可用，请重试。');
      if (code === '40001') error.code = 'conflict';
      error.shared = true;
      throw error;
    }
    if (!res.ok && (name === 'mc_aba_read' || name === 'mc_aba_save')) {
      const info = await res.json().catch(() => ({}));
      const conflict = info.code === '40001' || res.status === 409;
      const error = new Error(conflict ? '词单已被更新，请重新读取后核对并保存。' :
        res.status === 401 ? '登录已过期，请重新登录。' :
        res.status === 403 ? '当前账号没有该产品的操作权限，请重新读取词单。' :
        res.status === 404 ? 'ABA 数据接口尚未安装。' :
        info.code === '22023' ? '请检查所选产品、周次及关键词，每个产品最多 30 个词。' :
        'ABA 数据服务暂时不可用，请稍后重试。');
      if (conflict) error.code = 'conflict';
      throw error;
    }
    if (res.status === 401) throw new Error('登录已过期，请重新加载。');
    if (res.status === 403) throw new Error('当前账号没有 MC 美国站广告看板的查看权限。');
    if (res.status === 404) throw new Error('数据库的广告周报更新尚未安装，请先运行本次 SQL。');
    if (!res.ok) throw new Error('后台暂时无法读取，请重试。');
    return res.json();
  }

  async function readFeed(value, week) {
    if (!value || value.week !== week || value.format !== 'json-v1' || value.encoding !== 'gzip+base64' ||
        !Number.isSafeInteger(value.bytes) || value.bytes < 1 || value.bytes > maxRaw ||
        !/^[a-f0-9]{64}$/.test(value.sha256) || typeof value.content !== 'string' ||
        value.content.length > 4 * Math.ceil(maxPacked / 3)) throw new Error('后台返回的周报格式或大小异常。');
    if (!window.DecompressionStream || !window.crypto?.subtle) throw new Error('请用新版浏览器打开广告看板。');
    const zipped = Uint8Array.from(atob(value.content), x => x.charCodeAt(0));
    const reader = new Blob([zipped]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    const data = new Uint8Array(value.bytes);
    let offset = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        if (offset + part.value.length > data.length) {
          await reader.cancel();
          throw new Error('周报文件大小异常。');
        }
        data.set(part.value,offset);
        offset += part.value.length;
      }
    } finally { reader.releaseLock(); }
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',data));
    if (offset !== value.bytes || Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('') !== value.sha256) {
      throw new Error('周报数据校验失败，请重新加载。');
    }
    const feed = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data));
    if (feed.week !== week || !Array.isArray(feed.catalog) || !feed.actualPack) throw new Error('广告数据与所选报表周不一致。');
    return feed;
  }

  async function getTemplate(signal) {
    if (template) return template;
    const res = await fetch('../assets/mc-ads-view.html?v=20261222-shared143', {signal,redirect:'error'});
    if (!res.ok) throw new Error('看板页面文件未能加载，请检查网页包是否已完整发布。');
    template = await res.text();
    return template;
  }

  function validWeek(week) {
    if (typeof week !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(week)) return false;
    const day = new Date(week + 'T00:00:00Z');
    return Number.isFinite(day.getTime()) && day.getUTCDay() === 1 && day.toISOString().slice(0,10) === week;
  }

  function weekLabel(week) {
    const end = new Date(week + 'T00:00:00Z');
    end.setUTCDate(end.getUTCDate()+6);
    return week.replaceAll('-','/') + '–' + end.toISOString().slice(5,10).replace('-','/');
  }

  function showError(error) {
    status.textContent = error instanceof TypeError ? '网络连接或数据加载失败，请重新加载。' : error.message;
    panel.hidden = false;
    retry.hidden = false;
  }

  // The directory describes the most recently synchronized account configuration.
  // Weekly performance can still open while the first directory is pending.
  async function readInventory(signal) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, {once:true});
    const timeout = setTimeout(cancel, 15000);
    try {
      const value = await rpc('mc_ads_dashboard_inventory_read', {}, controller.signal);
      if (value === null) return {status:'unavailable', data:null};
      if (value?.version !== 1 || !Number.isFinite(Date.parse(value.capturedAt)) ||
          !Array.isArray(value.campaigns) || !value.campaigns.every(c =>
            typeof c?.id === 'string' && typeof c.name === 'string' &&
            Array.isArray(c.types) && Array.isArray(c.groups) && c.groups.every(g =>
              typeof g?.id === 'string' && Array.isArray(g.types) && typeof g.unmapped === 'boolean' &&
              Array.isArray(g.owners) && g.owners.every(o => Array.isArray(o) &&
                o.length === 2 && o.every(s => typeof s === 'string'))))) {
        return {status:'error', data:null};
      }
      return {status:'ready', data:value};
    } catch {
      return {status:'error', data:null};
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
    }
  }

  // Match the optimizer's exact branch. A campaign can have several products,
  // and names alone or a campaign ID alone do not identify a goal.
  function sharedData(pack,validProduct,bidIds,call) {
    const idOK = id => typeof id === 'string' && /^[1-9]\d{0,29}$/.test(id);
    const key = row => typeof row?.operator === 'string' && typeof row.product === 'string' && idOK(row.campaign)
      ? JSON.stringify([row.operator,row.product,row.campaign]) : null;
    const allowed = new Set();
    for (const [i,gid,days] of pack.facts || []) {
      if (!Number.isInteger(i) || i < 0 || !Array.isArray(days) || !days.length) continue;
      const pair = pack.owners?.[i], cid = pack.groups?.[gid]?.[0];
      if (!Array.isArray(pair) || !(typeof cid === 'string' || Number.isSafeInteger(cid))) continue;
      const [operator,product] = pair, campaign = String(cid);
      if (idOK(campaign) && Array.isArray(pack.campaigns?.[campaign]) &&
          [operator,product].every(v => typeof v === 'string' && v.trim()) && validProduct(operator,product)) {
        allowed.add(key({operator,product,campaign}));
      }
    }
    const revOK = n => Number.isSafeInteger(n) && n >= 0;
    const dateOK = x => typeof x === 'string' && Number.isFinite(Date.parse(x));
    const centsOK = n => n === null || (Number.isSafeInteger(n) && n >= 0 && n <= 100000000);
    const pctOK = n => Number.isFinite(n) && n >= 0.01 && n <= 500 && Number(n.toFixed(2)) === n;
    const goalOK = g => g === null || (g && !Array.isArray(g) && Object.keys(g).length === 7 &&
      pctOK(g.target) && (g.limit === null || pctOK(g.limit)) &&
      Number.isSafeInteger(g.clicks) && g.clicks >= 1 && g.clicks <= 10000 &&
      centsOK(g.cost) && g.cost > 0 && typeof g.protect === 'boolean' &&
      ['新品','推广','成熟','清货'].includes(g.stage) && ['check','good','low'].includes(g.stock));
    function goalRow(row) {
      const {operator,product,campaign,goal,at,revision} = row;
      if (!goalOK(goal) || !revOK(revision) || revision < 1 || !dateOK(at)) {
        throw new Error('活动目标格式异常，请重新加载并核对。');
      }
      return {operator,product,campaign,goal,at,revision};
    }
    return async ({action,value},signal) => {
      if (action === 'budgets') {
        const raw = await call('mc_ads_budget_snapshot',{},signal);
        const error = new Error('每日预算快照格式异常，请重新加载。');
        if (!raw?.budgets || typeof raw.budgets !== 'object' || Array.isArray(raw.budgets) ||
            !(dateOK(raw.at) || (raw.at === null && !Object.keys(raw.budgets).length))) throw error;
        const budgets = {};
        for (const [id,b] of Object.entries(raw.budgets)) {
          if (!idOK(id) || !bidIds.has(id)) continue;
          if (!centsOK(b?.dailyBudgetC) || !centsOK(b?.effectiveBudgetC)) throw error;
          budgets[id] = {dailyBudgetC:b.dailyBudgetC,effectiveBudgetC:b.effectiveBudgetC};
        }
        return {at:raw.at,budgets};
      }
      if (action === 'goals') {
        if (value !== -1 && !revOK(value)) throw new Error('请重新读取活动目标。');
        const raw = await call('mc_ads_goals_read',{p_since:value},signal);
        const revision = raw?.revision;
        if (revOK(revision)) {
          if (raw.unchanged === true && revision === value) return {revision,unchanged:true};
          if (Array.isArray(raw.items)) {
            const items = raw.items.filter(row => allowed.has(key(row))).map(goalRow);
            if (items.every(r => r.revision <= revision)) return {revision,items};
          }
        }
        throw new Error('活动目标版本异常，请重新读取。');
      }
      if (action !== 'save' || !allowed.has(key(value))) throw new Error('该产品与活动不在本周明细中，请重新选择。');
      if (!revOK(value.revision) || !goalOK(value.goal)) throw new Error('请检查目标、阶段和提醒门槛。');
      const row = await call('mc_ads_goal_set',{p_operator:value.operator,p_product:value.product,
        p_campaign:value.campaign,p_revision:value.revision,p_goal:value.goal},signal);
      if (key(row) !== key(value) || !(row.revision > value.revision) || (row.goal === null) !== (value.goal === null)) {
        throw new Error('保存回执异常，请重新读取活动目标后核对。');
      }
      return goalRow(row);
    };
  }

  async function chooseWeek(week) {
    clearWeek();
    const run = new AbortController();
    selection = run;
    status.textContent = '正在读取所选周的广告数据…';
    let business = {status:'loading',week,rows:[],loadedDays:0,failedDates:[]};
    function receive(value) {
      if (selection !== run) return;
      business = value;
      MCAdsFrame.updateBusiness(frame,week,value);
    }
    void MCAdsBusiness.readWeek(week,rpc,run.signal,receive).then(receive).catch(() => {
      receive({...business,status:business.loadedDays ? 'partial':'error'});
    });
    try {
      const [html,inventory,feed] = await Promise.all([getTemplate(run.signal), readInventory(run.signal),
        rpc('mc_ads_dashboard_week_read',{p_week:week},run.signal).then(data=>readFeed(data,week))]);
      if (selection !== run) return;
      const options = Array.from(picker.options, option => ({value:option.value, label:option.text}));
      const account = auth.user.id;
      async function readPeriodWeek(requestedWeek, signal) {
        function checkAccess() {
          if (selection !== run || run.signal.aborted || signal.aborted || auth?.user?.id !== account) {
            throw new DOMException('看板已切换。', 'AbortError');
          }
          if (!validWeek(requestedWeek) || !weeks.includes(requestedWeek)) {
            throw new Error('所选周尚未发布。');
          }
        }
        checkAccess();
        const data = await rpc('mc_ads_dashboard_week_read', {p_week:requestedWeek}, signal);
        checkAccess();
        const historicalFeed = await readFeed(data, requestedWeek);
        checkAccess();
        return historicalFeed;
      }
      const weekDate = new Date(week + 'T00:00:00Z');
      weekDate.setUTCDate(weekDate.getUTCDate() - 1);
      const abaWeek = weekDate.toISOString().slice(0,10);
      function validProduct(operator, product) {
        return feed.catalog.some(person => person.operator === operator &&
          person.groups.some(group => group.owner === product));
      }
      const bidIds=new Set([...Object.keys(feed.actualPack?.campaigns||{}),
        ...(inventory.data?.campaigns||[]).map(c=>String(c.id)),
        ...(feed.searchGroups||[]).map(g=>String(g[0]))]);
      let sessionCheck;
      async function callShared(name,args,signal) {
        function check() {
          const saved = KBAuth.loadSession();
          if (selection !== run || run.signal.aborted || signal.aborted || auth?.user?.id !== account ||
              !saved?.access_token || (saved.user?.id && saved.user.id !== account)) {
            throw new Error('登录状态或报表周已切换，请重新加载。');
          }
          return saved;
        }
        const cached = check();
        // Reads reuse the active account's already validated, unexpired
        // token. The RPC still checks membership on every poll.
        if (name === 'mc_ads_goal_set' || cached.user?.id !== account ||
            cached.access_token !== auth.session.access_token ||
            !(Number(cached.expires_at) > Date.now()/1000 + 90)) {
          // Simultaneous budget and goal requests must not race to refresh the same session.
          const pending = sessionCheck ||= KBAuth.getValidSession().catch(() => null);
          // An offline /auth request may outlive the port. Allow a later retry
          // without letting the late result replace a newer session check.
          const release = () => { if (sessionCheck === pending) sessionCheck = null; };
          signal.addEventListener('abort',release,{once:true});
          const session = await pending;
          signal.removeEventListener('abort',release);
          release();
          check();
          if (session?.user?.id !== account || !session.session?.access_token) throw new Error('请重新登录。');
          auth = session;
        }
        let data;
        try {
          data = await rpc(name,args,signal);
        } catch (error) {
          check();
          if (error?.shared) throw error;
          throw new Error(name === 'mc_ads_goal_set' ? '保存未确认，请重新读取目标后核对。' : '读取共享数据失败，请稍后重试。');
        }
        check();
        return data;
      }
      const aba = {
        shared:sharedData(feed.actualPack,validProduct,bidIds,callShared),
        async readBid({campaign,kind,mode}) {
          const valid=()=>selection===run && !run.signal.aborted && auth?.user?.id===account;
          if(!valid()||typeof campaign!=='string'||!/^[1-9]\d{0,29}$/.test(campaign)||!bidIds.has(campaign)||
            !['keyword','product','placement'].includes(kind)||!['refresh','open','poll'].includes(mode))
            throw new Error('当前活动无法读取，请刷新看板。');
          const session=await KBAuth.getValidSession();
          if(!valid()||session?.user?.id!==account||!session.session?.access_token)throw new Error('请重新登录。');
          auth=session;
          const data=await rpc('mc_sp_bid_read',{p_campaign:campaign,p_kind:kind,p_mode:mode},run.signal);
          if(!valid())throw new Error('已切换账号或报表周。');
          return data;
        },
        restore:abaFocus,
        remember(value) {
          if (selection !== run) return;
          abaFocus = value?.active === true ? {active:true,
            operator:typeof value.operator === 'string' ? value.operator : '',
            product:validProduct(value.operator,value.product) ? value.product : ''} : null;
        },
        async request(query) {
          const {operator,product,action} = query;
          if (selection !== run || auth?.user?.id !== account || !validProduct(operator,product)) {
            throw new Error('所选产品不在本周目录中，请重新选择。');
          }
          const args = {p_operator:operator,p_product:product,p_week:abaWeek};
          if (action === 'save') {
            if (!Array.isArray(query.terms) || query.terms.length > 30 ||
                !query.terms.every(term => typeof term === 'string' && term.length > 0 && [...term].length <= 200) ||
                !Number.isSafeInteger(query.revision) || query.revision < 0) {
              throw new Error('词单格式无效，每个产品最多 30 个词。');
            }
            Object.assign(args,{p_expected_revision:query.revision,p_terms:query.terms});
          } else if (action !== 'read') {
            throw new Error('ABA 操作无效。');
          }
          const session = await KBAuth.getValidSession();
          if (!session || session.user?.id !== account || selection !== run || run.signal.aborted) {
            throw new Error('登录状态或看板已切换，请重新加载。');
          }
          auth = session;
          return rpc(action === 'save' ? 'mc_aba_save' : 'mc_aba_read',args,run.signal);
        }
      };
      MCAdsFrame.mount(frame,html,account,feed,business,options,selectWeek,readPeriodWeek,inventory,aba);
      panel.hidden = true;
      frame.hidden = false;
    } catch (error) {
      if (selection !== run) return;
      run.abort();
      showError(error);
    }
  }

  async function openDashboard() {
    const preferred = picker.value || new URL(location.href).searchParams.get('week');
    reset();
    const run = new AbortController();
    request = run;
    try {
      if (config?.SUPABASE_URL?.replace(/\/$/,'') !== project || !window.KBAuth || !window.MCAdsFrame || !window.MCAdsBusiness) {
        throw new Error('站点文件未就绪，请刷新页面。');
      }
      const result = await KBAuth.requireAuth(login);
      if (request !== run || !result) return;
      if (!result.session?.access_token || !result.user?.id) { location.replace(login); return; }
      auth = result;
      id('userEmail').textContent = auth.user.email || '';
      loading.hidden = true;
      shell.hidden = false;
      status.textContent = '正在读取可查看的报表周…';
      const available = await rpc('mc_ads_dashboard_weeks',{},run.signal);
      if (request !== run) return;
      if (!Array.isArray(available)) throw new Error('周报目录格式异常，请重新加载。');
      weeks = [...new Set(available.filter(x=>x?.format === 'json-v1' && validWeek(x.week)).map(x=>x.week))].sort().reverse();
      if (!weeks.length) throw new Error('还没有已发布的广告周报。');
      picker.replaceChildren(...weeks.map(w=>new Option(weekLabel(w),w)));
      id('weekControl').hidden = false;
      picker.value = weeks.includes(preferred) ? preferred : weeks[0];
      await chooseWeek(picker.value);
    } catch (error) {
      if (request !== run) return;
      if (shell.hidden) loading.textContent = error.message;
      else showError(error);
    }
  }

  function selectWeek(week) {
    if (!weeks.includes(week)) return;
    picker.value = week;
    const address = new URL(location.href);
    address.searchParams.set('week',week);
    history.replaceState(null,'',address);
    void chooseWeek(week);
  }
  picker.addEventListener('change', () => selectWeek(picker.value));
  retry.addEventListener('click',openDashboard);
  id('logoutBtn').addEventListener('click', async () => {
    reset();
    try { await KBAuth.logout(); } finally { location.replace('../index.html'); }
  });
  window.addEventListener('pagehide',reset);
  window.addEventListener('pageshow',e=>{if(e.persisted) void openDashboard();});
  window.addEventListener('storage',e=>{
    if (e.key !== null && e.key !== config?.SESSION_KEY) return;
    const saved = window.KBAuth?.loadSession();
    if (!saved?.access_token) { reset(); location.replace(login); }
    else if (saved.user?.id !== auth?.user?.id) void openDashboard();
  });
  void openDashboard();
})();
