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
  let validating;

  // KBAuth may rotate the refresh token. Bid reads, budgets, goals and the
  // action panel must never race that rotation for the same signed-in user.
  // Keep the in-flight check until KBAuth settles, even if one frame times out.
  function validateOnce(account) {
    if (validating?.account === account) return validating.check;
    const check = KBAuth.getValidSession().catch(() => null);
    validating = {account,check};
    check.then(() => { if (validating?.check === check) validating = null; });
    return check;
  }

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

  async function rpc(name, args, signal, revalidate) {
    const token = auth.session.access_token;
    const res = await fetch(project + '/rest/v1/rpc/' + name, {
      method: 'POST', cache: 'no-store', redirect: 'error', signal,
      headers: {'Content-Type':'application/json', apikey:config.SUPABASE_PUBLISHABLE_KEY,
        Authorization:'Bearer ' + token}, body:JSON.stringify(args)
    });
    // A concurrent tab can refresh the active user's token while a cached
    // snapshot is loading. Only strictly read-only calls may be repeated,
    // once, after a 401 and a verified token change. Never requeue a job.
    if (res.status === 401 && revalidate &&
        ['mc_ads_budget_snapshot','mc_ads_goals_read','mc_adops_status','mc_adops_poll'].includes(name)) {
      await revalidate();
      if (!signal.aborted && auth?.session?.access_token && token !== auth.session.access_token) {
        return rpc(name,args,signal);
      }
    }
    if (!res.ok && ['mc_adops_status','mc_adops_inspect','mc_adops_submit','mc_adops_poll'].includes(name)) {
      throw operationFailure(res.status,await res.json().catch(()=>null),name==='mc_adops_submit');
    }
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
    const res = await fetch('../assets/mc-ads-view.html?v=20261225-inline152', {signal,redirect:'error'});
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


  function opProblem(message,code='') {return Object.assign(new Error(message),{ops:true,code});}

  // Return only fixed messages, never a raw database response.
  function operationFailure(http,info,write) {
    const errors=new Map([
      ['MC_ADOPS_DENIED','当前看板账号没有广告操作权限。请联系管理员核对授权。'],
      ['MC_ADOPS_REPEAT','该编号已被使用，请核对操作记录。'],
      ['MC_ADOPS_STALE','当前设置已过期或已被使用，请重新读取。'],
      ['MC_ADOPS_LOCKED','该活动有待核对的操作，请联系管理员核对结果。'],
      ['MC_ADOPS_BUSY','该活动正在处理其他操作，请先查看进度。'],
      ['MC_ADOPS_OFFLINE','操作服务暂未就绪，请检查服务器任务。'],
      ['MC_ADOPS_NO_CHANGE','新值与当前设置一致，无需提交。'],
      ['MC_ADOPS_DUPLICATE','已有相同的设置或请求，请核对后再操作。'],
      ['MC_ADOPS_INVALID','请核对活动与操作参数。']
    ]);
    return opProblem(errors.get(info?.message)||
      (http===401?'登录已过期，请重新登录。':
       http===403||info?.code==='42501'?'当前账号没有广告操作权限。':
       http===404?'请确认广告操作数据库更新已安装。':
       write?'未确认提交结果，请先查看操作记录，切勿重复提交。':'广告操作读取失败，请刷新记录。'));
  }

  function operationClient(allowed,call,signalOfPage,validPage) {

    const has=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
    const exact=(o,keys)=>o&&typeof o==='object'&&!Array.isArray(o)&&
      Object.keys(o).length===keys.length&&keys.every(k=>has(o,k));
    const id=x=>typeof x==='string'&&/^[1-9]\d{0,29}$/.test(x);
    const uuid=x=>typeof x==='string'&&/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(x);
    const plain=x=>typeof x==='string'&&x.length<=10000;
    const stamp=x=>typeof x==='string'&&x.length<=50&&Number.isFinite(Date.parse(x));
    const amount=(n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
    const bid=n=>amount(n,2,100000);
    const readN=n=>n===null||amount(n,0,100000000);
    const word=t=>typeof t==='string'&&t===t.trim()&&t.length>0&&[...t].length<=80&&
      !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(t);
    const normalize=s=>s.normalize('NFKC').trim().replace(/\s+/gu,' ').toLowerCase();
    const usd=n=>'$'+(n/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
    const states={ENABLED:'开启',PAUSED:'暂停'};
    const directions={LEGACY_FOR_SALES:'动态竞价 · 只降低',AUTO_FOR_SALES:'动态竞价 · 提高和降低',MANUAL:'固定竞价'};
    const slots={top:'搜索结果顶部',rest:'其余搜索结果',product:'商品页面'};
    const positive={EXACT:'精准',PHRASE:'词组',BROAD:'广泛'};
    const negative={NEGATIVE_EXACT:'否定精准',NEGATIVE_PHRASE:'否定词组'};
    const oneOf=(o,key)=>typeof key==='string'&&has(o,key);
    let confirming=false;
    const reads=new Map();
    function requireTrue(ok,message='请检查所选广告活动和操作参数。'){
      if(!ok)throw opProblem(message);
    }
    function verifyAction(a) {
      if(!exact(a,['kind','group','entity','value','match','text']))return false;
      const {kind,group:g,entity:e,value:v,match:m,text:t}=a;
      const empty=m===''&&t==='';
      switch(kind){
        case 'campaign_state':return g===''&&e===''&&empty&&oneOf(states,v);
        case 'group_state':return id(g)&&e===''&&empty&&oneOf(states,v);
        case 'keyword_state':case 'target_state':return id(g)&&id(e)&&empty&&oneOf(states,v);
        case 'budget':return g===''&&e===''&&empty&&amount(v,100,100000000);
        case 'strategy':return g===''&&e===''&&empty&&oneOf(directions,v);
        case 'top':case 'rest':case 'product':return g===''&&e===''&&empty&&amount(v,0,900);
        case 'group_bid':return id(g)&&e===''&&empty&&bid(v);
        case 'keyword_bid':case 'target_bid':return id(g)&&id(e)&&empty&&bid(v);
        case 'add_keyword':return id(g)&&e===''&&oneOf(positive,m)&&word(t)&&t.split(/\s+/u).length<=10&&bid(v);
        case 'negative':return (id(g)||g==='')&&e===''&&oneOf(negative,m)&&word(t)&&
          t.split(/\s+/u).length<=(m==='NEGATIVE_PHRASE'?4:10)&&v===null;
        default:return false;
      }
    }
    const same=(a,b)=>Object.keys(a).every(key=>a[key]===b[key]);
    function verifySnapshot(s,cid){
      if(!exact(s,['campaign','name','state','targeting','budgetC','strategy','placements','groups','keywords','targets','negatives'])||
          s.campaign!==cid||!plain(s.name)||!oneOf(states,s.state)||!['AUTO','MANUAL',null].includes(s.targeting)||
          !readN(s.budgetC)||!(s.strategy===null||oneOf(directions,s.strategy))||
          !exact(s.placements,['top','rest','product'])||
          !Object.values(s.placements).every(v=>v===null||amount(v,0,900))||
          ![s.groups,s.keywords,s.targets].every(Array.isArray)||!(s.negatives===null||Array.isArray(s.negatives)))return false;
      const groups=new Set(),keys=new Set(),targets=new Set();
      const unique=(set,k)=>!set.has(k)&&!!set.add(k);
      const row=r=>id(r.id)&&oneOf(states,r.state)&&readN(r.bidC);
      return s.groups.every(g=>exact(g,['id','name','state','bidC'])&&row(g)&&plain(g.name)&&unique(groups,g.id))&&
        s.keywords.every(k=>exact(k,['id','group','text','match','state','bidC'])&&row(k)&&groups.has(k.group)&&
          plain(k.text)&&oneOf(positive,k.match)&&unique(keys,k.id))&&
        s.targets.every(t=>exact(t,['id','group','text','state','bidC'])&&row(t)&&groups.has(t.group)&&
          plain(t.text)&&unique(targets,t.id))&&
        (s.negatives===null||s.negatives.every(n=>exact(n,['group','text','match'])&&
          (n.group===''||groups.has(n.group))&&plain(n.text)&&oneOf(negative,n.match)));
    }
    function receipt(r,method){
      const invalid=method==='submit'?'提交回执不完整，请先查看操作记录，切勿重复提交。':'操作回执格式不正确，请检查服务版本。';
      requireTrue(exact(r,['id','campaign','kind','state','at','reason','action','snapshot'])&&
        uuid(r.id)&&id(r.campaign)&&['inspect','change'].includes(r.kind)&&
        ['queued','checking','sending','succeeded','failed','review'].includes(r.state)&&stamp(r.at)&&
        (r.reason===null||typeof r.reason==='string'&&/^[A-Z0-9_]{1,120}$/.test(r.reason))&&
        (r.kind==='inspect'?r.action===null:verifyAction(r.action)),invalid);
      if(r.snapshot!==null)requireTrue(method==='poll'&&r.kind==='inspect'&&r.state==='succeeded'&&
        verifySnapshot(r.snapshot,r.campaign),invalid);
      return r;
    }


    // Reconstruct the review from an authenticated snapshot kept by the
    // parent, never from an iframe-provided label or "current" amount.
    function describe(s,a){
      const {kind,group,entity,value,match,text}=a;
      const g=group&&s.groups.find(x=>x.id===group);
      requireTrue(!group||g,'请重新读取，未匹配到该广告组。');
      const keyword=kind.startsWith('keyword_');
      const t=entity&&(keyword?s.keywords:s.targets).find(x=>x.id===entity&&x.group===group);
      requireTrue(!entity||t,'请重新读取，该投放与所选广告组不匹配。');
      const lines=[['广告活动',s.name+' · '+s.campaign]];
      if(g)lines.push(['广告组',g.name+' · '+g.id]);
      if(t)lines.push([keyword?'关键词':'商品投放',t.text+(keyword?' · '+positive[t.match]:'')+' · '+t.id]);
      const scope=entity?'仅此投放':group?'该广告组':'整个广告活动';
      let title,before,after,extra='';
      function change(name,old,format){
        requireTrue(old!==null&&old!==undefined,'当前设置未返回，无法提交该项。');
        requireTrue(old!==value,'新值与当前值一致。');
        title=name;before=format(old);after=format(value);
      }
      if(kind.endsWith('_state')){
        const name=({campaign_state:'广告活动',group_state:'广告组',keyword_state:'关键词',target_state:'商品投放'})[kind];
        change(states[value]+name,(t||g||s).state,v=>states[v]);
      }else if(kind==='budget'){
        change('调整每日预算',s.budgetC,v=>usd(v)+' / 天');
      }else if(kind==='strategy'){
        change('调整竞价策略',s.strategy,v=>directions[v]);
      }else if(oneOf(slots,kind)){
        requireTrue(s.strategy!==null,'当前竞价方式不支持修改广告位。');
        change('调整广告位加价 · '+slots[kind],s.placements[kind],v=>v+'%');
      }else if(kind.endsWith('_bid')){
        change(t?(keyword?'调整关键词竞价':'调整商品投放竞价'):'调整广告组默认竞价',(t||g).bidC,usd);
        if(!t)extra='已单独设置竞价的投放沿用原设置。';
      }else{
        const add=kind==='add_keyword';
        requireTrue(s.negatives!==null,'否定词列表读取不完整，暂无法添加。');
        if(add)requireTrue(s.targeting==='MANUAL'&&!s.targets.some(x=>x.group===group),'所选广告组不支持添加关键词。');
        const eq=x=>normalize(x.text)===normalize(text);
        requireTrue(!(add?s.keywords:s.negatives).some(x=>x.group===group&&x.match===match&&eq(x)),'相同范围内已有该关键词与匹配方式。');
        title=add?'添加关键词':group?'添加广告组否定词':'添加活动否定词';
        lines.push([add?'关键词':'否定词',text],['匹配方式',add?positive[match]:negative[match]]);
        before='未添加该匹配方式';after=add?'开启 · '+usd(value)+' / 点击':'加入否定词列表';
        if(add?s.negatives.some(x=>(!x.group||x.group===group)&&eq(x)):s.keywords.some(x=>(!group||x.group===group)&&eq(x))){
          extra='相同文字同时出现在投放词和否定词中，请核对投放范围。';
        }
      }
      lines.push(['当前设置',before],['提交后',after]);
      return {title,lines,scope,extra};
    }

    function confirmChange(info,signal,expires){
      requireTrue(!confirming,'请先完成当前修改。');
      requireTrue(window.top===window.self,'请在独立窗口打开 MC 广告看板后再确认。');
      return new Promise((resolve,reject)=>{
        const dialog=document.createElement('dialog');
        dialog.id='mc-live-review';dialog.setAttribute('aria-labelledby','mc-live-title');
        const add=(parent,tag,text='',cls='')=>{
          const n=document.createElement(tag);
          n.textContent=text;n.className=cls;parent.append(n);return n;
        };
        add(dialog,'p','MC 美国站  /  SP 广告　·　最终确认','market');
        add(dialog,'h2',info.title).id='mc-live-title';
        const dl=add(dialog,'dl');
        for(const [label,value] of info.lines){
          add(dl,'dt',label);add(dl,'dd',value,label==='提交后'?'new':'');
        }
        add(dialog,'p','影响范围为'+info.scope+'。如有多个产品共用这一范围，修改将一并生效。'+info.extra,'scope');
        const label=add(dialog,'label'),check=add(label,'input');
        check.type='checkbox';
        add(label,'span','我已核对活动编号和修改内容，确认将这项更改提交给亚马逊。');
        const buttons=add(dialog,'div','','buttons'),cancel=add(buttons,'button','取消');
        const send=add(buttons,'button','确认提交到亚马逊','confirm');
        send.type=cancel.type='button';send.disabled=true;cancel.autofocus=true;
        let finished=false,checked=false;
        const expired=()=>done(opProblem('确认时间已过，请重新读取当前设置。'));
        const invalidated=()=>done(opProblem('页面或请求已失效，请核对操作记录。'));
        const dismissed=()=>done(opProblem('已取消本次修改。','cancelled'));
        const timeout=setTimeout(expired,Math.max(0,expires-Date.now()));
        function done(err){
          if(finished)return;
          finished=true;confirming=false;clearTimeout(timeout);
          signal.removeEventListener('abort',invalidated);
          signalOfPage.removeEventListener('abort',invalidated);
          if(dialog.open)dialog.close();
          dialog.remove();
          if(err)reject(err);else resolve();
        }
        signal.addEventListener('abort',invalidated,{once:true});
        signalOfPage.addEventListener('abort',invalidated,{once:true});
        if(signal.aborted||signalOfPage.aborted)return invalidated();
        dialog.addEventListener('cancel',e=>{e.preventDefault();dismissed();});
        dialog.addEventListener('close',dismissed);
        cancel.addEventListener('click',dismissed);
        check.addEventListener('change',e=>{checked=e.isTrusted===true&&check.checked;send.disabled=!checked;});
        send.addEventListener('click',e=>{
          if(!e.isTrusted||!checked||!check.checked||send.disabled||!dialog.open||!send.isConnected||finished)return;
          if(Date.now()>=expires)return expired();
          if(document.hidden||signal.aborted||signalOfPage.aborted||!validPage())return invalidated();
          send.disabled=true;done();
        });
        confirming=true;
        try{document.body.append(dialog);dialog.showModal();dialog.scrollTop=0;}
        catch{done(opProblem('无法打开确认窗口，请使用新版浏览器。'));}
      });
    }


    const spent=new Set();
    function assertActive(signal) {
      requireTrue(!signal.aborted&&!signalOfPage.aborted&&validPage(),'登录状态或报表周已切换，请重新加载。');
    }
    return async (q,signal)=>{
      assertActive(signal);
      requireTrue(exact(q,['method','args']));
      const {method,args}=q;
      if(method==='status'){
        requireTrue(exact(args,[]));
        const r=await call('mc_adops_status',{},signal);
        requireTrue(exact(r,['allowed','online','jobs'])&&typeof r.allowed==='boolean'&&typeof r.online==='boolean'&&
          Array.isArray(r.jobs)&&r.jobs.length<=20,'请检查广告操作服务版本。');
        if(!r.allowed)reads.clear();
        return {allowed:r.allowed,online:r.online,jobs:r.jobs.map(row=>receipt(row,method)).filter(row=>allowed.has(row.campaign))};
      }
      if(method==='poll'){
        requireTrue(exact(args,['id'])&&uuid(args.id));
        const row=receipt(await call('mc_adops_poll',{p_id:args.id},signal),method);
        requireTrue(row.id===args.id&&allowed.has(row.campaign),'这条操作不属于当前可见活动。');
        if(row.snapshot&&!spent.has(row.id)){
          // Bound the number of snapshots retained by the host even for long sessions.
          if(!reads.has(row.id)&&reads.size>=4)reads.delete(reads.keys().next().value);
          const until=reads.get(row.id)?.until??(Date.now()+300000);
          reads.set(row.id,{snapshot:row.snapshot,until});
        }else if(row.state==='failed')reads.delete(row.id);
        return row;
      }
      requireTrue(method==='inspect'||method==='submit');
      requireTrue(exact(args,method==='inspect'?['id','campaign']:['id','campaign','snapshotId','action'])&&
        uuid(args.id)&&id(args.campaign)&&allowed.has(args.campaign),'该活动不在当前报表范围，或操作编号不正确。');
      const {id:job,campaign,snapshotId,action}=args;
      if(method==='inspect'){
        const row=receipt(await call('mc_adops_inspect',{p_id:job,p_campaign:campaign},signal),method);
        requireTrue(row.id===job&&row.campaign===campaign&&row.kind==='inspect','未能核对活动，请查看操作记录。');
        return row;
      }
      requireTrue(uuid(snapshotId)&&snapshotId!==job&&verifyAction(action));
      const read=reads.get(snapshotId);
      requireTrue(read?.snapshot?.campaign===campaign&&Date.now()<read.until,'请先重新读取该活动的当前设置。');
      const deadline=Math.min(read.until,Date.now()+90000);
      await confirmChange(describe(read.snapshot,action),signal,deadline);
      assertActive(signal);
      requireTrue(reads.get(snapshotId)===read&&Date.now()<deadline,'设置已刷新或过期，请重新读取。');
      // Never reuse a submitted snapshot locally, even if the response is lost.
      // The database also binds submission IDs and snapshots to the signed-in editor.
      reads.delete(snapshotId);spent.add(snapshotId);
      const row=receipt(await call('mc_adops_submit',{p_id:job,p_campaign:campaign,p_snapshot:snapshotId,p_action:action},signal,
        Math.min(read.until,Date.now()+18000)),method);
      requireTrue(row.id===job&&row.campaign===campaign&&row.kind==='change'&&same(action,row.action),
        '提交回执与请求不符，请先核对操作记录，切勿重复提交。');
      return row;
    };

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
      function validOperationPage() {
        const saved=KBAuth.loadSession();
        return selection===run&&!run.signal.aborted&&auth?.user?.id===account&&
          !!saved?.access_token&&(!saved.user?.id||saved.user.id===account);
      }
      function checkPage(signal) {
        const saved = KBAuth.loadSession();
        if (selection !== run || run.signal.aborted || signal.aborted || auth?.user?.id !== account ||
            (saved?.user?.id && saved.user.id !== account)) {
          throw opProblem('登录状态或报表周已切换，请重新加载。');
        }
        if (!saved?.access_token) throw opProblem('登录已过期，请重新登录。');
        return saved;
      }
      async function verifySession(signal) {
        checkPage(signal);
        const session = await validateOnce(account);
        const saved = checkPage(signal);
        if (session?.user?.id !== account || !session.session?.access_token ||
            saved.access_token !== session.session.access_token) {
          throw opProblem('无法核实当前登录，请刷新看板或重新登录。');
        }
        auth = session;
      }
      async function callShared(name,args,signal,deadline=Infinity) {
        const check = () => checkPage(signal);
        const cached = check();
        // Reads reuse the active account's already validated, unexpired
        // token. The RPC still checks membership on every poll.
        if (name === 'mc_ads_goal_set' || name === 'mc_adops_submit' || cached.user?.id !== account ||
            cached.access_token !== auth.session.access_token ||
            !(Number(cached.expires_at) > Date.now()/1000 + 90)) {
          await verifySession(signal);
          check();
        }
        if (name==='mc_adops_submit' &&
            (signal.aborted || Date.now()>=deadline || !validOperationPage() || document.hidden ||
             KBAuth.loadSession()?.access_token!==auth.session.access_token)) {
          throw opProblem('登录、页面或确认时间已改变，已停止提交。请重新读取。');
        }
        let data;
        try {
          data = await rpc(name,args,signal,()=>verifySession(signal));
        } catch (error) {
          check();
          if (error?.ops) throw error;
          if (name.startsWith('mc_adops_')) {
            throw opProblem(name==='mc_adops_submit'?'未收到提交回执，请先核对操作记录，切勿重复提交。':'广告服务暂不可用，请刷新记录。');
          }
          if (error?.shared) throw error;
          throw new Error(name === 'mc_ads_goal_set' ? '保存未确认，请重新读取目标后核对。' : '读取共享数据失败，请稍后重试。');
        }
        check();
        return data;
      }
      const aba = {
        operation:operationClient(bidIds,callShared,run.signal,validOperationPage),
        shared:sharedData(feed.actualPack,validProduct,bidIds,callShared),
        async readBid({campaign,kind,mode}) {
          const valid=()=>selection===run && !run.signal.aborted && auth?.user?.id===account;
          if(!valid()||typeof campaign!=='string'||!/^[1-9]\d{0,29}$/.test(campaign)||!bidIds.has(campaign)||
            !['keyword','product','placement'].includes(kind)||!['refresh','open','poll'].includes(mode))
            throw new Error('当前活动无法读取，请刷新看板。');
          await verifySession(run.signal);
          checkPage(run.signal);
          const data=await rpc('mc_sp_bid_read',{p_campaign:campaign,p_kind:kind,p_mode:mode},run.signal);
          checkPage(run.signal);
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
          await verifySession(run.signal);
          checkPage(run.signal);
          const data = await rpc(action === 'save' ? 'mc_aba_save' : 'mc_aba_read',args,run.signal);
          checkPage(run.signal);
          return data;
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
