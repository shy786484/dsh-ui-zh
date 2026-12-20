window.__ModuleLoader__.load({
  id: 'dsh-ui-zh',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef } = React;
    const BASE = 'api/dsh-ui-zh/';
    const ORIG = Symbol('duiz.originalName');
    const CJK = /[\u3400-\u9fff]/;
    const runtime = {
      state: null,
      statePromise: null,
      diag: { list: false, detail: false, menu: false, menuSources: 0, lastRefresh: null, lastError: null },
      menuCache: new Map(),
      approval: { observer: null, panels: new Map() },
    };
    let runtimeRefresh = null;

    function api(path, options) {
      const opts = options || {};
      const url = new URL(BASE + path, document.baseURI).toString();
      return fetch(url, {
        method: opts.method || 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: opts.body !== undefined ? { 'content-type': 'application/json' } : {},
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: opts.signal,
      }).then(async (res) => {
        const text = await res.text();
        let json;
        try { json = JSON.parse(text); } catch (e) { throw new Error('HTTP ' + res.status + ' ' + text.slice(0, 120)); }
        if (!res.ok || (json && json.ok === false)) {
          const message = json && json.error && json.error.message ? json.error.message : ('HTTP ' + res.status);
          throw new Error(message);
        }
        return json;
      });
    }

    async function ensureState(force) {
      if (!force && runtime.state) return runtime.state;
      if (runtime.statePromise) return runtime.statePromise;
      runtime.statePromise = api('state').then((json) => { runtime.state = json; return json; })
        .finally(() => { runtime.statePromise = null; });
      return runtime.statePromise;
    }

    function clearMenuCache() { runtime.menuCache.clear(); }

    function refreshOfficialViews(reason) {
      runtime.diag.lastRefresh = reason || 'refresh';
      let emitted = false;
      try {
        if (runtimeRefresh) emitted = runtimeRefresh() || emitted;
      } catch (e) { runtime.diag.lastError = String((e && e.message) || e); }
      return emitted;
    }

    async function onLocalChange() {
      try { await ensureState(true); } catch (e) { /* keep last known state */ }
      clearMenuCache();
      try { syncApprovalPanels(); } catch (e) { /* approval panel sync is best-effort */ }
      refreshOfficialViews('settings');
    }

    function wrapSlotMethod(obj, method, label, makeWrapper) {
      if (!obj) return false;
      let current;
      try { current = obj[method]; } catch (e) { current = undefined; }
      if (typeof current !== 'function') return false;
      if (current.__duizWrappedFor === label) { runtime.diag[label] = true; return true; }
      const hadOwn = Object.prototype.hasOwnProperty.call(obj, method);
      const savedDesc = hadOwn ? Object.getOwnPropertyDescriptor(obj, method) : undefined;
      const original = current;
      const wrapped = makeWrapper(original);
      wrapped.__duizWrappedFor = label;
      try {
        Object.defineProperty(obj, method, { configurable: true, writable: true, enumerable: true, value: wrapped });
      } catch (e) {
        try { obj[method] = wrapped; } catch (e2) { return false; }
      }
      runtime.diag[label] = true;
      runtime.cleanups.push(() => {
        try {
          if (obj[method] !== wrapped) return;
          if (savedDesc) Object.defineProperty(obj, method, savedDesc);
          else delete obj[method];
        } catch (e) { /* best effort, original descriptor is re-exposed by deletion */ }
      });
      return true;
    }

    function setupRemotePatches(ctx) {
      const remote = ctx.remote || {};
      const pm = remote.pluginManager;
      if (pm && typeof pm.listBundles === 'function') {
        wrapSlotMethod(pm, 'listBundles', 'list', (original) => async function (...args) {
          try {
            const state = await ensureState(true);
            const flags = state.effective && state.effective.features;
            if (!flags || (!flags.nameZh && !flags.autoDesc)) return original.apply(this, args);
            const json = await api('list-bundles', { method: 'POST', body: { options: args[0] || {}, wait: true } });
            if (json && Array.isArray(json.bundles)) return { ok: true, value: json.bundles };
          } catch (e) { runtime.diag.lastError = 'list:' + String((e && e.message) || e); }
          return original.apply(this, args);
        });
      }
      if (pm && typeof pm.readBundleDetail === 'function') {
        wrapSlotMethod(pm, 'readBundleDetail', 'detail', (original) => async function (...args) {
          try {
            const state = runtime.state || await ensureState(true);
            const flags = state.effective && state.effective.features;
            if (!flags || !flags.readmeZh) return original.apply(this, args);
            const json = await api('read-detail', { method: 'POST', body: { name: args[0], language: args[1], options: args[2] || {} } });
            if (json && json.detail) return { ok: true, value: json.detail };
          } catch (e) { runtime.diag.lastError = 'detail:' + String((e && e.message) || e); }
          return original.apply(this, args);
        });
      }
    }

    function setupInputTriggers(ctx) {
      const svc = ctx.inputTriggers || (typeof ctx.get === 'function' ? ctx.get('inputTriggers') : null);
      if (!svc || runtime.triggersReady) return;
      runtime.triggersReady = true;
      const wrapped = new WeakSet();
      const sourceArrays = [];
      const live = svc.live;
      if (live && Array.isArray(live.sources)) sourceArrays.push(live.sources);
      if (Array.isArray(svc.sources)) sourceArrays.push(svc.sources);
      if (Array.isArray(svc._sources)) sourceArrays.push(svc._sources);

      function wrapSource(src) {
        if (!src || typeof src !== 'object' || wrapped.has(src)) return;
        if (src.trigger !== '/' || (src.name !== 'command' && src.name !== 'skill')) return;
        if (typeof src.candidates !== 'function') return;
        wrapped.add(src);
        runtime.diag.menuSources += 1;
        runtime.diag.menu = true;
        const origCandidates = src.candidates;
        const origPick = typeof src.onPick === 'function' ? src.onPick : null;
        const origMatchSpace = typeof src.matchSpace === 'function' ? src.matchSpace : null;
        const zhToOrig = new Map();

        src.candidates = async function (session, req) {
          const query = req && typeof req.query === 'string' ? req.query : '';
          const state = runtime.state;
          const eff = state && state.effective;
          const active = eff && eff.features && eff.features.commandSkillZh;
          let replacedQuery = false;
          if (active && CJK.test(query)) {
            try { req = Object.assign({}, req, { query: '' }); replacedQuery = true; } catch (e) { /* keep */ }
          }
          let list = await origCandidates.call(this, session, req);
          if (!active || !Array.isArray(list) || list.length === 0) return list;
          const mode = eff.modes && eff.modes.commandSkillZh === 'bilingual' ? 'bilingual' : 'zh';
          const cacheKey = JSON.stringify([state.revision, src.name, mode, list.map((c) => [c.name, c.label, c.description])]);
          let resp = runtime.menuCache.get(cacheKey);
          if (!resp) {
            try {
              resp = await api('menu', { method: 'POST', body: { source: src.name, items: list.map((c) => ({ name: c.name, label: typeof c.label === 'string' ? c.label : undefined, description: typeof c.description === 'string' ? c.description : undefined })) } });
              if (runtime.menuCache.size > 40) runtime.menuCache.clear();
              runtime.menuCache.set(cacheKey, resp);
            } catch (e) { runtime.diag.lastError = 'menu:' + String((e && e.message) || e); return list; }
          }
          if (!resp || resp.enabled === false || !Array.isArray(resp.items)) return list;
          const out = [];
          for (let i = 0; i < list.length; i += 1) {
            const cand = list[i];
            const tr = resp.items[i];
            if (!tr) { out.push(cand); continue; }
            const origName = cand.name;
            const zhName = typeof tr.zhName === 'string' && tr.zhName.trim() ? tr.zhName.trim() : '';
            const zhDesc = typeof tr.zhDescription === 'string' ? tr.zhDescription : '';
            const hasDesc = typeof cand.description === 'string';
            if (mode === 'zh') {
              let next = cand;
              let changed = false;
              if (zhName && !tr.nameNativeChinese) {
                next = Object.assign({}, cand, { name: zhName });
                delete next.label;
                Object.defineProperty(next, ORIG, { value: origName, enumerable: false, configurable: true });
                zhToOrig.set(zhName, origName);
                changed = true;
              } else if (tr.nameNativeChinese && typeof cand.label === 'string' && cand.label.toLowerCase() !== String(cand.name).toLowerCase()) {
                next = Object.assign({}, cand, { name: cand.label });
                delete next.label;
                Object.defineProperty(next, ORIG, { value: origName, enumerable: false, configurable: true });
                zhToOrig.set(String(next.name), origName);
                changed = true;
              }
              if (hasDesc && zhDesc && !tr.descNativeChinese) {
                if (!changed) next = Object.assign({}, cand);
                next.description = zhDesc;
                changed = true;
              }
              out.push(changed ? next : cand);
            } else {
              let next = cand;
              let changed = false;
              if (zhName && !tr.nameNativeChinese) {
                next = Object.assign({}, cand, { label: zhName });
                changed = true;
              }
              if (hasDesc && zhDesc && !tr.descNativeChinese) {
                if (!changed) next = Object.assign({}, cand);
                next.description = zhDesc + ' · 原文：' + cand.description;
                changed = true;
              }
              out.push(changed ? next : cand);
            }
          }
          if (replacedQuery && query.trim()) {
            const q = query.trim().toLowerCase();
            const filtered = out.filter((c) => String(c.label || c.name || '').toLowerCase().includes(q) || String(c.description || '').toLowerCase().includes(q) || String(c.name || '').toLowerCase().includes(q));
            return filtered;
          }
          return out;
        };

        if (origPick) {
          src.onPick = function (pick) {
            try {
              if (pick && pick.candidate) {
                let origName = pick.candidate[ORIG];
                if (origName === undefined) origName = zhToOrig.get(pick.candidate.name);
                if (origName !== undefined && origName !== pick.candidate.name) {
                  const mapped = Object.assign({}, pick.candidate, { name: origName });
                  delete mapped.label;
                  return origPick.call(this, Object.assign({}, pick, { candidate: mapped }));
                }
              }
            } catch (e) { runtime.diag.lastError = 'pick:' + String((e && e.message) || e); }
            return origPick.call(this, pick);
          };
        }
        runtime.cleanups.push(() => {
          try {
            if (src.candidates !== undefined) src.candidates = origCandidates;
            if (origPick && src.onPick) src.onPick = origPick;
            if (origMatchSpace && src.matchSpace) src.matchSpace = origMatchSpace;
          } catch (e) { /* object may already be disposed */ }
          wrapped.delete(src);
          runtime.diag.menuSources = Math.max(0, runtime.diag.menuSources - 1);
          runtime.diag.menu = runtime.diag.menuSources > 0;
        });
      }

      function scan() {
        for (const arr of sourceArrays) for (const src of arr) wrapSource(src);
      }
      scan();
      const timer = setInterval(scan, 1000);
        runtime.cleanups.push(() => clearInterval(timer));
      }

    // ---------------------------------------------------------------------
    // Configuration UI
    // ---------------------------------------------------------------------
    const FEATURES = [
      { key: 'readmeZh', title: 'readme汉化', hint: '英文 README 自动翻译；存在中文版文档时重定向到中文版；原文已是中文时保持不变。' },
      { key: 'autoDesc', title: '自动生成插件描述', hint: '用模型为已安装插件生成一句简明中文简介，作为独立描述层展示。' },
      { key: 'nameZh', title: '插件名称汉化', hint: '把已安装插件的标题与描述翻译成简体中文，原文保留在缓存与还原路径中。' },
      { key: 'commandSkillZh', title: '指令/技能汉化', hint: '汉化 / 菜单中官方指令与技能的名称、描述；调用时还原为原标识，保证指令可用。' },
      { key: 'approvalZh', title: '权限审批弹窗翻译', hint: '出现权限审批弹窗时自动调用模型，用大白话说明要做什么、涉及文件、改动/删除与隐私风险，并给出风险等级和建议；审批内容仅发送给所选模型，不写入缓存；仅作参考，不会自动批准或拒绝。' },
    ];
    const MODE_LABELS = { inherit: '跟随全局', zh: '仅显示汉化', bilingual: '双语同时显示' };
    const KIND_LABELS = {
      readme: 'README 片段', title: '插件名称', description: '插件描述', summary: 'AI 简介',
      command: '指令名称', 'command-description': '指令描述', 'skill-name': '技能名称', 'skill-description': '技能描述',
    };
    const PAGE = 8;

    function Check(props) {
      return h('button', {
        type: 'button', role: 'switch', 'aria-label': props.label, 'aria-checked': props.checked ? 'true' : 'false',
        title: props.title || props.label, disabled: props.disabled,
        className: 'duiz-switch' + (props.checked ? ' on' : ''),
        onClick: props.onClick,
      }, h('span', { className: 'duiz-knob' }));
    }

    function Segmented(props) {
      return h('div', { className: 'duiz-seg', role: 'group', 'aria-label': props.label },
        props.options.map((opt) => h('button', {
          key: opt.value, type: 'button', disabled: props.disabled,
          className: 'duiz-segbtn' + (props.value === opt.value ? ' on' : ''),
          'aria-pressed': props.value === opt.value ? 'true' : 'false',
          onClick: () => { if (props.value !== opt.value) props.onChange(opt.value); },
        }, opt.label)));
    }

    function SectionHead(props) {
      return h('div', { className: 'duiz-sechead' },
        h('div', { className: 'duiz-sechead-main' },
          h('span', { className: 'duiz-secno' }, props.no),
          h('div', { className: 'duiz-sechead-text' },
            h('div', { className: 'duiz-sectitle' }, props.title),
            props.desc ? h('div', { className: 'duiz-secdesc' }, props.desc) : null)),
        props.right ? h('div', { className: 'duiz-sechead-right' }, props.right) : null);
    }

    function QuickJumpAction(props) {
      const subject = props && props.subject;
      if (!subject || subject.kind !== 'bundle' || !subject.pkg || subject.pkg.name !== 'dsh-ui-zh') return null;
      return h('button', {
        type: 'button', className: 'duiz-jump', title: '跳到界面汉化设置',
        onClick: () => {
          const el = document.querySelector('[data-duiz-sec="display"]');
          if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        },
      }, h('span', { className: 'duiz-jump-dot' }), '汉化设置');
    }

    function formatTime(ts) {
      try { return new Date(ts).toLocaleString('zh-CN', { hour12: false }); } catch (e) { return ''; }
    }

    function ConfigView(props) {
      const [state, setState] = useState(() => runtime.state || null);
      const [error, setError] = useState(null);
      const [notice, setNotice] = useState(null);
      const [busy, setBusy] = useState(false);
      const [tick, setTick] = useState(0);
      const [cache, setCache] = useState({ entries: [], total: 0 });
      const [cacheError, setCacheError] = useState(null);
      const [query, setQuery] = useState('');
      const [kindFilter, setKindFilter] = useState('');
      const [offset, setOffset] = useState(0);
      const [drafts, setDrafts] = useState({});
      const [savingId, setSavingId] = useState(null);
      const [errorsOpen, setErrorsOpen] = useState(false);

      useEffect(() => {
        let alive = true;
        api('state').then((json) => { if (alive) { setState(json); runtime.state = json; } })
          .catch((e) => { if (alive) setError(String((e && e.message) || e)); });
        const timer = setInterval(() => { if (runtime.state) setState(runtime.state); }, 1000);
        return () => { alive = false; clearInterval(timer); };
      }, []);

      useEffect(() => {
        if (!notice) return undefined;
        const timer = setTimeout(() => setNotice(null), 4200);
        return () => clearTimeout(timer);
      }, [notice]);

      useEffect(() => {
        if (props.view !== 'page') return undefined;
        const handle = setTimeout(() => {
          let alive = true;
          const params = new URLSearchParams({ q: query || '', kind: kindFilter || '', offset: String(offset), limit: String(PAGE) });
          api('cache/list?' + params.toString()).then((json) => {
            if (!alive) return;
            setCache({ entries: json.entries || [], total: json.total || 0 });
            setCacheError(null);
          }).catch((e) => { if (alive) setCacheError(String((e && e.message) || e)); });
          return () => { alive = false; };
        }, 180);
        return () => clearTimeout(handle);
      }, [query, kindFilter, offset, tick, props.view, state && state.cacheRevision]);

      if (props.view !== 'page') return null;

      async function savePatch(patch, okMessage) {
        setBusy(true); setError(null); setNotice(null);
        try {
          const json = await api('settings', { method: 'POST', body: { patch } });
          setState(json); runtime.state = json;
          clearMenuCache();
          if (props.onLocalChange) await props.onLocalChange(); else refreshOfficialViews('settings');
          setTick((x) => x + 1);
          if (okMessage) setNotice(okMessage);
        } catch (e) { setError(String((e && e.message) || e)); }
        setBusy(false);
      }

      async function action(path, body, okMessage) {
        setBusy(true); setError(null); setNotice(null);
        try {
          await api(path, { method: 'POST', body: body || {} });
          const fresh = await api('state'); setState(fresh); runtime.state = fresh;
          if (props.onLocalChange) await props.onLocalChange(); else refreshOfficialViews('action');
          setTick((x) => x + 1);
          if (okMessage) setNotice(okMessage);
        } catch (e) { setError(String((e && e.message) || e)); }
        setBusy(false);
      }

      async function saveEntry(entry) {
        const draft = drafts[entry.id];
        if (draft === undefined || draft === entry.translation) return;
        setSavingId(entry.id); setCacheError(null);
        try {
          await api('cache/update', { method: 'POST', body: { id: entry.id, translation: draft } });
          setDrafts((prev) => { const next = Object.assign({}, prev); delete next[entry.id]; return next; });
          setTick((x) => x + 1);
          if (props.onLocalChange) await props.onLocalChange();
          setNotice('已保存手动微调；界面上的对应译文已更新。');
        } catch (e) { setCacheError(String((e && e.message) || e)); }
        setSavingId(null);
      }

      async function deleteEntry(entry) {
        setSavingId(entry.id); setCacheError(null);
        try {
          await api('cache/delete', { method: 'POST', body: { id: entry.id } });
          setDrafts((prev) => { const next = Object.assign({}, prev); delete next[entry.id]; return next; });
          setTick((x) => x + 1);
          if (props.onLocalChange) await props.onLocalChange();
          setNotice('已删除该条缓存；下次显示或点击“立即翻译”时会重新生成。');
        } catch (e) { setCacheError(String((e && e.message) || e)); }
        setSavingId(null);
      }

      function jump(key) {
        const el = document.querySelector('[data-duiz-sec="' + key + '"]');
        if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }

      if (!state) {
        return h('div', { className: 'duiz-root' },
          h('style', null, CSS),
          h('div', { className: 'duiz-card duiz-loading', 'aria-busy': 'true' },
            h('div', { className: 'duiz-loading-title' }, error ? '无法读取汉化设置' : '正在读取汉化设置…'),
            error
              ? h('div', { className: 'duiz-alert danger', role: 'alert' }, error)
              : h('div', { className: 'duiz-skeletonwrap' }, h('div', { className: 'duiz-skeleton w70' }), h('div', { className: 'duiz-skeleton w45' }))));
      }

      const settings = state.settings;
      const eff = state.effective;
      const modes = eff.modes || {};
      const progress = state.progress || {};
      const globalLabel = MODE_LABELS[settings.globalMode] || settings.globalMode;
      const engine = state.engine || {};
      const engineKey = engine.provider && engine.model ? engine.provider + '::' + engine.model : '';
      const pageCount = Math.max(1, Math.ceil((cache.total || 0) / PAGE));
      const pct = progress.total ? Math.min(100, Math.round((progress.done || 0) * 100 / progress.total)) : 0;
      const errorList = state.errors || [];
      const manualCount = (state.stats && state.stats.manualEntries) || 0;
      const entryCount = (state.stats && state.stats.entries) || 0;

      return h('div', { className: 'duiz-root' },
        h('style', null, CSS),
        h('header', { className: 'duiz-hero' + (settings.masterEnabled ? '' : ' is-off') },
          h('div', { className: 'duiz-hero-main' },
            h('div', { className: 'duiz-eyebrow' }, 'DSH-UI-ZH  ·  界面汉化'),
            h('div', { className: 'duiz-hero-title' }, '显示与翻译设置'),
            h('div', { className: 'duiz-hero-sub' }, '所有改写只在显示层生效，关闭开关即可恢复原文。'),
            h('div', { className: 'duiz-statusrow' },
              h('span', { className: 'duiz-statuspill' + (settings.masterEnabled ? ' ok' : '') }, h('span', { className: 'duiz-dot' }), settings.masterEnabled ? '汉化已启用' : '已还原原文'),
              h('span', { className: 'duiz-statuspill' + (settings.masterEnabled && settings.promptZh.enabled ? ' ok' : '') }, h('span', { className: 'duiz-dot' }), settings.masterEnabled && settings.promptZh.enabled ? '中文思考已注入' : '中文思考未注入'),
              h('span', { className: 'duiz-statuspill' }, h('span', { className: 'duiz-dot' }), '引擎 ' + (engine.name || engine.model || '未就绪')))),
          h('div', { className: 'duiz-hero-side' },
            h('div', { className: 'duiz-mastercopy' },
              h('div', { className: 'duiz-mastertitle' }, '总开关'),
              h('div', { className: 'duiz-masterhint' }, settings.masterEnabled ? '关掉即可一键还原' : '开启后恢复已保存的配置')),
            h(Check, { checked: !!settings.masterEnabled, disabled: busy, label: '启用界面汉化（总开关）', onClick: () => savePatch({ masterEnabled: !settings.masterEnabled }) })),
          h('nav', { className: 'duiz-nav', 'aria-label': '设置分区' },
            [['display', '显示与语言'], ['engine', '翻译引擎'], ['tasks', '任务与还原'], ['cache', '缓存与微调']].map((pair) => h('button', {
              key: pair[0], type: 'button', className: 'duiz-navbtn', onClick: () => jump(pair[0]),
            }, pair[1])))),
        error ? h('div', { className: 'duiz-alert danger', role: 'alert' }, error) : null,
        notice ? h('div', { className: 'duiz-alert success', role: 'status' }, notice) : null,
        !settings.masterEnabled ? h('div', { className: 'duiz-alert warn', role: 'status' }, '总开关已关闭：界面按原文显示；已保存的开关、模型选择与翻译缓存保留，重新开启即可恢复。') : null,

        h('section', { className: 'duiz-card', 'data-duiz-sec': 'display' },
          SectionHead({
            no: '01', title: '显示与语言', desc: '每个功能默认跟随全局模式，也可以单独设置自己的显示方式。',
            right: h('div', { className: 'duiz-sechead-stack' },
              h('span', { className: 'duiz-control-label' }, '全局显示模式'),
              h(Segmented, { label: '全局显示模式', value: settings.globalMode, disabled: busy, options: [{ value: 'zh', label: '仅显示汉化' }, { value: 'bilingual', label: '双语同时显示' }], onChange: (value) => savePatch({ globalMode: value }) })),
          }),
          h('div', { className: 'duiz-rows' },
            FEATURES.map((f) => {
              const fs = settings.features[f.key] || { enabled: true, mode: 'inherit' };
              const mode = modes[f.key] || 'zh';
              const active = settings.masterEnabled && fs.enabled;
              return h('div', { key: f.key, className: 'duiz-row' + (active ? '' : ' is-off') },
                h('div', { className: 'duiz-rowmain' },
                  h('div', { className: 'duiz-rowtitleline' },
                    h('div', { className: 'duiz-name' }, f.title),
                    h('span', { className: 'duiz-tag' + (active ? ' active' : '') }, active ? '生效中 · ' + MODE_LABELS[mode] : (settings.masterEnabled ? '已关闭' : '已暂停'))),
                  h('div', { className: 'duiz-hint' }, f.hint)),
                h('div', { className: 'duiz-controls' },
                  h('div', { className: 'duiz-control' },
                    h('span', { className: 'duiz-control-label' }, '启用'),
                    h(Check, { checked: !!fs.enabled, disabled: busy, label: f.title + ' 开关', onClick: () => savePatch({ features: { [f.key]: { enabled: !fs.enabled } } }) })),
                  h('div', { className: 'duiz-control' },
                    h('span', { className: 'duiz-control-label' }, '显示模式'),
                    h('select', { className: 'duiz-select', 'aria-label': f.title + ' 显示模式', value: fs.mode || 'inherit', disabled: busy, onChange: (ev) => savePatch({ features: { [f.key]: { mode: ev.target.value } } }) },
                      h('option', { value: 'inherit' }, '跟随全局（' + globalLabel + '）'),
                      h('option', { value: 'zh' }, '仅显示汉化'),
                      h('option', { value: 'bilingual' }, '双语同时显示')))));
            }),
            h('div', { className: 'duiz-row' + (settings.masterEnabled && settings.promptZh.enabled ? '' : ' is-off'), key: 'prompt' },
              h('div', { className: 'duiz-rowmain' },
                h('div', { className: 'duiz-rowtitleline' },
                  h('div', { className: 'duiz-name' }, '提示词注入：强制中文思考'),
                  h('span', { className: 'duiz-tag' + (settings.masterEnabled && settings.promptZh.enabled ? ' active' : '') }, settings.masterEnabled && settings.promptZh.enabled ? '已注入' : '未注入')),
                h('div', { className: 'duiz-hint' }, '向系统提示词注入简体中文思考约束，覆盖推理、思考与回复；关闭后立即卸载注入。')),
              h('div', { className: 'duiz-controls is-single' },
                h('div', { className: 'duiz-control' },
                  h('span', { className: 'duiz-control-label' }, '启用'),
                  h(Check, { checked: !!settings.promptZh.enabled, disabled: busy, label: '提示词注入 开关', onClick: () => savePatch({ promptZh: { enabled: !settings.promptZh.enabled } }) })))))),

        h('div', { className: 'duiz-grid2' },
          h('section', { className: 'duiz-card', 'data-duiz-sec': 'engine' },
            SectionHead({ no: '02', title: '翻译引擎', desc: '手动选择 DSH 已接入的模型服务；未选择时使用默认官方 Flash。' }),
            h('div', { className: 'duiz-field' },
              h('label', { className: 'duiz-fieldlabel', htmlFor: 'duiz-engine-select' }, '翻译模型'),
              h('select', {
                id: 'duiz-engine-select', className: 'duiz-select duiz-select-wide', 'aria-label': '翻译模型', value: engineKey, disabled: busy,
                onChange: (ev) => { const value = ev.target.value; const idx = value.indexOf('::'); if (idx > 0) savePatch({ engine: { provider: value.slice(0, idx), model: value.slice(idx + 2) } }); },
              },
                !engineKey ? h('option', { value: '' }, '暂无可用模型') : null,
                (state.providers || []).map((prov) => h('optgroup', { key: prov.id, label: prov.name || prov.id },
                  (prov.models || []).map((m) => h('option', { key: prov.id + '::' + m.id, value: prov.id + '::' + m.id }, (m.name || m.id) + ' (' + prov.id + '/' + m.id + ')')))))),
            state.engineError ? h('div', { className: 'duiz-alert danger' }, state.engineError) : null,
            h('div', { className: 'duiz-enginebar' },
              h('div', { className: 'duiz-enginestate' },
                h('span', { className: 'duiz-dot ok' }),
                h('div', { className: 'duiz-enginecopy' },
                  h('div', { className: 'duiz-enginename' }, (engine.name || engine.model) || '未就绪'),
                  h('div', { className: 'duiz-monotext' }, engine.provider && engine.model ? engine.provider + ' / ' + engine.model : '等待模型目录'))),
              state.settings.engine
                ? h('button', { type: 'button', className: 'duiz-btn', disabled: busy, onClick: () => savePatch({ engine: null }, '已恢复默认官方 Flash 模型') }, '恢复默认 Flash')
                : h('span', { className: 'duiz-tag active' }, '默认官方 Flash')),
            h('div', { className: 'duiz-hint' }, '密钥由 DSH 管理，本插件不读取、不保存；更换引擎不会清空已有译文缓存。')),

          h('section', { className: 'duiz-card', 'data-duiz-sec': 'tasks' },
            SectionHead({ no: '03', title: '翻译任务与还原', desc: progress.running ? '正在为已安装插件更新译文与简介。' : '译文保存在本地缓存，可随时重试、清理或一键还原。' }),
            h('div', { className: 'duiz-progressbox' },
              h('div', { className: 'duiz-progressline' },
                h('span', { className: 'duiz-progresstext' }, progress.running ? '后台翻译中' : '当前空闲'),
                h('span', { className: 'duiz-progressnum' }, (progress.done || 0) + ' / ' + (progress.total || 0) + ' 项' + (progress.failed ? ' · 失败 ' + progress.failed : ''))),
              h('div', { className: 'duiz-progress' }, h('div', { className: 'duiz-bar', style: { width: pct + '%' } }))),
            errorList.length ? h('div', { className: 'duiz-alert warn' },
              h('div', { className: 'duiz-alert-row' },
                h('span', { className: 'duiz-dot warn' }),
                h('span', { className: 'duiz-alert-text' }, errorList.length + ' 项翻译未完成，相关位置保持原始显示；可重新打开对应内容或点击“立即翻译”重试。'),
                h('button', { type: 'button', className: 'duiz-linkbtn', 'aria-expanded': errorsOpen ? 'true' : 'false', onClick: () => setErrorsOpen(!errorsOpen) }, errorsOpen ? '收起详情' : '查看详情')),
              errorsOpen ? h('div', { className: 'duiz-errdetails' }, errorList.slice(0, 6).map((er, i) => h('div', { key: i }, '· ' + (KIND_LABELS[er.kind] || er.kind) + '：' + er.message + (er.sourcePreview ? ' — ' + er.sourcePreview : '')))) : null) : null,
            h('div', { className: 'duiz-btnrow' },
              h('button', { type: 'button', className: 'duiz-btn primary', disabled: busy, onClick: () => action('warm', { wait: false }, '已触发后台翻译，请稍候查看结果') }, '立即翻译'),
              h('button', { type: 'button', className: 'duiz-btn', disabled: busy, onClick: () => action('cache/clear', {}, '缓存已清空；开启的功能将在再次显示时重新翻译') }, '清空缓存')),
            h('div', { className: 'duiz-stats' },
              h('span', null, '缓存条目 ', h('strong', null, entryCount)),
              h('span', { className: 'duiz-stats-sep' }, '·'),
              h('span', null, '手动微调 ', h('strong', null, manualCount))),
            h('div', { className: 'duiz-datapath', title: state.dataDir || '' },
              h('span', { className: 'duiz-datakey' }, '数据目录'),
              h('code', null, state.dataDir || '—')),
            h('div', { className: 'duiz-restorebar' },
              h('div', { className: 'duiz-restorecopy' }, '一键还原', h('div', { className: 'duiz-muted' }, '关闭总开关并立即恢复原文，配置与缓存保留。')),
              h('button', { type: 'button', className: 'duiz-btn danger', disabled: busy || !settings.masterEnabled, onClick: () => savePatch({ masterEnabled: false }, '已关闭全部汉化，界面已恢复原文') }, '一键还原（关闭全部）')))),

        h('div', { className: 'duiz-health', 'aria-label': '注入状态' },
          h('span', { className: 'duiz-health-title' }, '注入自检'),
          h('span', { className: 'duiz-healthitem' }, h('span', { className: 'duiz-dot' + (runtime.diag.list ? ' ok' : '') }), '列表与描述'),
          h('span', { className: 'duiz-healthitem' }, h('span', { className: 'duiz-dot' + (runtime.diag.detail ? ' ok' : '') }), 'README'),
          h('span', { className: 'duiz-healthitem' }, h('span', { className: 'duiz-dot' + (runtime.diag.menu ? ' ok' : '') }), '指令/技能菜单 ' + (runtime.diag.menuSources || 0) + ' 个来源'),
          runtime.diag.lastError ? h('span', { className: 'duiz-healtherr' }, '最近回退：' + runtime.diag.lastError) : null),

        h('section', { className: 'duiz-card', 'data-duiz-sec': 'cache' },
          SectionHead({
            no: '04', title: '翻译缓存与手动微调',
            desc: '所有译文都缓存在本地。修改后保存即可覆盖显示；删除条目会回退原文，并在下次显示时重新翻译。',
            right: h('div', { className: 'duiz-cachemeta' },
              (query || kindFilter) ? '筛选命中 ' : '共 ', h('strong', null, cache.total || 0), ' 条',
              h('span', { className: 'duiz-stats-sep' }, '·'),
              '手动微调 ', h('strong', null, manualCount), ' 条'),
          }),
          h('div', { className: 'duiz-toolbar' },
            h('input', { className: 'duiz-input duiz-grow', type: 'search', 'aria-label': '搜索缓存', placeholder: '搜索原文、译文或缓存 ID…', value: query, onChange: (ev) => { setQuery(ev.target.value); setOffset(0); } }),
            h('select', { className: 'duiz-select duiz-select-compact', 'aria-label': '缓存类型', value: kindFilter, onChange: (ev) => { setKindFilter(ev.target.value); setOffset(0); } },
              h('option', { value: '' }, '全部类型'),
              Object.keys(KIND_LABELS).map((k) => h('option', { key: k, value: k }, KIND_LABELS[k]))),
            (query || kindFilter) ? h('button', { type: 'button', className: 'duiz-btn duiz-btn-text', onClick: () => { setQuery(''); setKindFilter(''); setOffset(0); } }, '清除筛选') : null),
          cacheError ? h('div', { className: 'duiz-alert danger' }, cacheError) : null,
          cache.entries.length === 0 ? h('div', { className: 'duiz-empty' },
            h('div', { className: 'duiz-empty-title' }, (query || kindFilter) ? '没有匹配的缓存条目' : '暂无缓存条目'),
            h('div', null, (query || kindFilter) ? '试试调整搜索关键词或清除筛选条件。' : '开启功能并完成翻译后，译文会出现在这里。')) : null,
          cache.entries.length ? h('div', { className: 'duiz-entries' }, cache.entries.map((entry) => {
            const draft = drafts[entry.id] !== undefined ? drafts[entry.id] : entry.translation;
            const dirty = draft !== entry.translation;
            return h('article', { className: 'duiz-entry' + (dirty ? ' is-dirty' : ''), key: entry.id },
              h('div', { className: 'duiz-entryhead' },
                h('span', { className: 'duiz-kind' }, KIND_LABELS[entry.kind] || entry.kind),
                entry.manual ? h('span', { className: 'duiz-tag manual' }, '手动微调') : null,
                dirty ? h('span', { className: 'duiz-tag dirty' }, '未保存') : null,
                h('span', { className: 'duiz-time' }, formatTime(entry.updatedAt))),
              h('details', { className: 'duiz-src' },
                h('summary', null, '原文与缓存 ID'),
                h('pre', null, entry.source),
                h('div', { className: 'duiz-id' }, entry.id)),
              h('textarea', {
                className: 'duiz-textarea' + (dirty ? ' is-dirty' : ''), 'aria-label': '译文微调：' + (KIND_LABELS[entry.kind] || entry.kind),
                rows: Math.min(8, Math.max(2, Math.ceil(String(draft || '').length / 72))), value: draft, spellCheck: false,
                onChange: (ev) => setDrafts(Object.assign({}, drafts, { [entry.id]: ev.target.value })),
              }),
              h('div', { className: 'duiz-entryactions' },
                h('span', { className: 'duiz-savehint' + (dirty ? ' is-dirty' : '') }, dirty ? '有未保存的修改' : (entry.manual ? '手动译文已持久化' : '已保存到本地缓存')),
                h('div', { className: 'duiz-entrybtns' },
                  dirty ? h('button', { type: 'button', className: 'duiz-btn duiz-btn-text', disabled: savingId === entry.id, onClick: () => setDrafts((prev) => { const next = Object.assign({}, prev); delete next[entry.id]; return next; }) }, '放弃修改') : null,
                  h('button', { type: 'button', className: 'duiz-btn primary', disabled: busy || savingId === entry.id || !dirty || !String(draft).trim(), onClick: () => saveEntry(entry) }, savingId === entry.id ? '保存中…' : '保存微调'),
                  h('button', { type: 'button', className: 'duiz-btn duiz-btn-danger', disabled: busy || savingId === entry.id, onClick: () => deleteEntry(entry) }, '删除缓存'))));
          })) : null,
          h('div', { className: 'duiz-pager' },
            h('button', { type: 'button', className: 'duiz-btn', disabled: offset <= 0, onClick: () => setOffset(Math.max(0, offset - PAGE)) }, '上一页'),
            h('span', { className: 'duiz-pagerinfo' }, '第 ' + (Math.floor(Math.min(offset, (pageCount - 1) * PAGE) / PAGE) + 1) + ' / ' + pageCount + ' 页 · 共 ' + (cache.total || 0) + ' 条'),
            h('button', { type: 'button', className: 'duiz-btn', disabled: offset + PAGE >= (cache.total || 0), onClick: () => setOffset(offset + PAGE) }, '下一页'))));
    }

    const CSS = `
.duiz-root {
  --duiz-accent: var(--dsw-alias-state-business-primary, #3b6ef5);
  --duiz-danger: var(--dsw-alias-state-error-primary, #c53030);
  --duiz-success: var(--dsw-alias-state-success-primary, #2f855a);
  --duiz-warn: var(--dsw-alias-state-warn-primary, #b7791f);
  --duiz-fg: var(--dsw-alias-label-primary, #1c1f24);
  --duiz-fg2: var(--dsw-alias-label-secondary, #6b7280);
  --duiz-fg3: var(--dsw-alias-label-caption, #8a919c);
  --duiz-line: var(--dsw-alias-settings-card-stroke, rgba(127,127,127,.24));
  --duiz-surface: var(--dsw-alias-settings-card-fill, rgba(127,127,127,.06));
  --duiz-sunken: rgba(127,127,127,.075);
  --duiz-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Cascadia Mono", monospace;
  display: flex; flex-direction: column; gap: 14px; margin: 18px 0 24px; padding: 0;
  font-size: 13px; line-height: 1.55; color: var(--duiz-fg); container-type: inline-size;
}
.duiz-root *, .duiz-root *::before, .duiz-root *::after { box-sizing: border-box; }
.duiz-muted { font-size: 12px; line-height: 1.55; color: var(--duiz-fg2); }
.duiz-card { display: flex; flex-direction: column; gap: 14px; padding: 20px 22px; border: 1px solid var(--duiz-line); border-radius: 14px; background: var(--duiz-surface); scroll-margin-top: 14px; min-width: 0; }
.duiz-hero { position: relative; display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 16px 24px; padding: 20px 22px 12px; border: 1px solid var(--duiz-line); border-radius: 16px; overflow: hidden;
  background: linear-gradient(135deg, color-mix(in srgb, var(--duiz-accent) 9%, transparent), transparent 58%), var(--duiz-surface); }
.duiz-hero::before { content: ''; position: absolute; inset: 0 0 auto 0; height: 2px; background: linear-gradient(90deg, var(--duiz-accent), color-mix(in srgb, var(--duiz-accent) 35%, transparent) 55%, transparent); opacity: .9; }
.duiz-hero.is-off::before { background: var(--duiz-line); }
.duiz-hero-main { flex: 1; min-width: 0; }
.duiz-eyebrow { font-family: var(--duiz-mono); font-size: 10px; font-weight: 600; letter-spacing: .12em; color: var(--duiz-accent); line-height: 1.5; }
.duiz-hero-title { margin-top: 4px; font-size: 22px; font-weight: 680; line-height: 1.3; letter-spacing: -.01em; color: var(--duiz-fg); }
.duiz-hero-sub { margin-top: 4px; font-size: 12px; line-height: 1.6; color: var(--duiz-fg2); }
.duiz-statusrow { display: flex; flex-wrap: wrap; gap: 6px 8px; margin-top: 12px; }
.duiz-statuspill { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; padding: 4px 9px; border-radius: 999px; background: var(--duiz-sunken); color: var(--duiz-fg2); font-size: 11px; line-height: 1.45; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.duiz-statuspill.ok { color: var(--duiz-accent); background: color-mix(in srgb, var(--duiz-accent) 9%, transparent); }
.duiz-statuspill .duiz-dot { background: var(--duiz-fg3); }
.duiz-statuspill.ok .duiz-dot { background: var(--duiz-accent); }
.duiz-dot { display: inline-block; flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--duiz-fg3); }
.duiz-dot.ok { background: var(--duiz-success); }
.duiz-dot.warn { background: var(--duiz-warn); }
.duiz-hero-side { display: flex; align-items: center; gap: 12px; flex: none; padding-top: 4px; }
.duiz-mastercopy { text-align: right; }
.duiz-mastertitle { font-size: 12px; font-weight: 600; color: var(--duiz-fg); line-height: 1.4; }
.duiz-masterhint { font-size: 11px; color: var(--duiz-fg2); line-height: 1.45; margin-top: 1px; white-space: nowrap; }
.duiz-nav { flex-basis: 100%; display: flex; flex-wrap: wrap; gap: 2px 4px; padding-top: 10px; border-top: 1px solid color-mix(in srgb, var(--duiz-line) 75%, transparent); }
.duiz-navbtn { appearance: none; border: 0; background: transparent; color: var(--duiz-fg2); font: inherit; font-size: 12px; line-height: 1.5; padding: 5px 10px; border-radius: 7px; cursor: pointer; transition: background .15s ease, color .15s ease; }
.duiz-navbtn:hover { background: var(--duiz-sunken); color: var(--duiz-fg); }
.duiz-sechead { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px 20px; }
.duiz-sechead-main { display: flex; gap: 11px; min-width: 0; flex: 1 1 240px; }
.duiz-sechead-text { min-width: 0; }
.duiz-secno { flex: none; display: inline-flex; align-items: center; justify-content: center; min-width: 26px; height: 22px; margin-top: 1px; padding: 0 6px; border-radius: 6px; background: color-mix(in srgb, var(--duiz-accent) 10%, transparent); color: var(--duiz-accent); font: 600 10px/1 var(--duiz-mono); letter-spacing: .04em; }
.duiz-sectitle { font-size: 15px; font-weight: 660; line-height: 1.4; letter-spacing: .004em; color: var(--duiz-fg); }
.duiz-secdesc { margin-top: 3px; font-size: 12px; line-height: 1.6; color: var(--duiz-fg2); }
.duiz-sechead-right { flex: none; display: flex; align-items: center; gap: 10px; }
.duiz-sechead-stack { display: flex; flex-direction: column; align-items: flex-start; gap: 5px; }
.duiz-control-label, .duiz-fieldlabel { font-size: 11px; font-weight: 500; line-height: 1.25; letter-spacing: .02em; color: var(--duiz-fg3); }
.duiz-rows { display: flex; flex-direction: column; margin-top: -2px; }
.duiz-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 20px; padding: 15px 2px; border-top: 1px solid color-mix(in srgb, var(--duiz-line) 75%, transparent); }
.duiz-rowmain { flex: 1; min-width: 0; }
.duiz-rowtitleline { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
.duiz-name { font-size: 13.5px; font-weight: 600; line-height: 1.5; letter-spacing: .003em; color: var(--duiz-fg); }
.duiz-row.is-off .duiz-name { color: var(--duiz-fg2); }
.duiz-hint { margin-top: 4px; font-size: 12px; line-height: 1.6; color: var(--duiz-fg2); }
.duiz-tag { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--duiz-line); color: var(--duiz-fg2); background: transparent; font-size: 11px; font-weight: 500; line-height: 1.55; white-space: nowrap; }
.duiz-tag.active { color: var(--duiz-accent); background: color-mix(in srgb, var(--duiz-accent) 10%, transparent); border-color: color-mix(in srgb, var(--duiz-accent) 18%, transparent); }
.duiz-tag.manual { color: var(--duiz-warn); background: color-mix(in srgb, var(--duiz-warn) 11%, transparent); border-color: color-mix(in srgb, var(--duiz-warn) 20%, transparent); }
.duiz-tag.dirty { color: var(--duiz-warn); border-color: color-mix(in srgb, var(--duiz-warn) 45%, transparent); }
      .duiz-controls { flex: none; display: grid; grid-template-columns: 44px 204px; column-gap: 16px; align-items: flex-start; width: 264px; }
      .duiz-controls.is-single { grid-template-columns: 44px; }
.duiz-control { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.duiz-control .duiz-switch { margin-top: 6px; }
.duiz-switch { appearance: none; width: 40px; height: 24px; padding: 2px; border-radius: 999px; border: 1px solid var(--duiz-line); background: color-mix(in srgb, var(--duiz-fg2) 20%, transparent); cursor: pointer; display: inline-flex; align-items: center; flex-shrink: 0; transition: background .18s ease, border-color .18s ease; }
.duiz-switch .duiz-knob { width: 18px; height: 18px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.22); transition: transform .18s ease; display: block; }
.duiz-switch.on { background: var(--duiz-accent); border-color: transparent; }
.duiz-switch.on .duiz-knob { transform: translateX(16px); }
.duiz-switch:disabled { opacity: .5; cursor: default; }
.duiz-seg { display: inline-flex; padding: 2px; gap: 2px; border-radius: 9px; border: 1px solid var(--duiz-line); background: var(--duiz-sunken); flex: none; }
.duiz-segbtn { appearance: none; border: 0; border-radius: 7px; padding: 5px 11px; background: transparent; color: var(--duiz-fg2); cursor: pointer; font: inherit; font-size: 12px; line-height: 1.45; white-space: nowrap; transition: background .15s ease, color .15s ease; }
.duiz-segbtn:hover:not(:disabled):not(.on) { color: var(--duiz-fg); }
.duiz-segbtn.on { background: var(--duiz-accent); color: #fff; font-weight: 600; box-shadow: 0 1px 2px rgba(0,0,0,.12); }
.duiz-segbtn:disabled { opacity: .5; cursor: default; }
.duiz-select, .duiz-input, .duiz-textarea { border: 1px solid var(--duiz-line); border-radius: 8px; background: transparent; color: var(--duiz-fg); font: inherit; outline: none; transition: border-color .15s ease, box-shadow .15s ease; }
.duiz-select:hover, .duiz-input:hover, .duiz-textarea:hover { border-color: color-mix(in srgb, var(--duiz-fg3) 55%, transparent); }
.duiz-select:focus-visible, .duiz-input:focus-visible, .duiz-textarea:focus-visible, .duiz-btn:focus-visible, .duiz-segbtn:focus-visible, .duiz-navbtn:focus-visible, .duiz-linkbtn:focus-visible, .duiz-jump:focus-visible { outline: none; border-color: var(--duiz-accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--duiz-accent) 16%, transparent); }
      .duiz-select { height: 34px; min-width: 196px; max-width: 240px; padding: 0 8px; font-size: 12.5px; cursor: pointer; }
      .duiz-controls .duiz-select { width: 100%; min-width: 0; max-width: none; }
.duiz-select-compact { min-width: 122px; max-width: 150px; }
.duiz-select-wide { width: 100%; max-width: none; min-width: 0; }
.duiz-input { width: 100%; height: 34px; padding: 0 10px; font-size: 12.5px; }
.duiz-grow { flex: 1; min-width: 0; }
.duiz-textarea { width: 100%; min-height: 64px; padding: 10px 11px; resize: vertical; background: var(--duiz-sunken); line-height: 1.65; font-family: var(--duiz-mono); font-size: 12.5px; }
.duiz-textarea.is-dirty { border-color: color-mix(in srgb, var(--duiz-warn) 55%, transparent); }
.duiz-btn { appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 32px; padding: 0 12px; border: 1px solid var(--duiz-line); border-radius: 8px; background: transparent; color: var(--duiz-fg); font: inherit; font-size: 12px; font-weight: 500; line-height: 1.2; white-space: nowrap; cursor: pointer; transition: background .15s ease, border-color .15s ease, color .15s ease; }
.duiz-btn:hover:not(:disabled) { background: var(--duiz-sunken); }
.duiz-btn.primary { background: var(--duiz-accent); border-color: transparent; color: #fff; font-weight: 600; }
.duiz-btn.primary:hover:not(:disabled) { background: color-mix(in srgb, var(--duiz-accent) 88%, #000); }
.duiz-btn.danger { color: var(--duiz-danger); border-color: color-mix(in srgb, var(--duiz-danger) 24%, var(--duiz-line)); }
.duiz-btn.danger:hover:not(:disabled) { background: color-mix(in srgb, var(--duiz-danger) 8%, transparent); }
.duiz-btn-text { border-color: transparent; padding: 0 8px; color: var(--duiz-fg2); }
      .duiz-btn-text:hover:not(:disabled) { background: var(--duiz-sunken); color: var(--duiz-fg); }
      .duiz-btn-danger { color: var(--duiz-fg2); }
      .duiz-btn-danger:hover:not(:disabled) { color: var(--duiz-danger); background: color-mix(in srgb, var(--duiz-danger) 7%, transparent); border-color: color-mix(in srgb, var(--duiz-danger) 24%, var(--duiz-line)); }
      .duiz-btn:disabled { opacity: .45; cursor: default; }
.duiz-linkbtn { appearance: none; border: 0; background: transparent; padding: 2px 4px; border-radius: 5px; color: var(--duiz-accent); font: inherit; font-size: 12px; cursor: pointer; white-space: nowrap; }
.duiz-linkbtn:hover { text-decoration: underline; }
.duiz-alert { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border: 1px solid var(--duiz-line); border-radius: 10px; background: var(--duiz-sunken); font-size: 12px; line-height: 1.6; color: var(--duiz-fg2); overflow-wrap: anywhere; }
.duiz-alert.danger { border-left: 3px solid var(--duiz-danger); background: color-mix(in srgb, var(--duiz-danger) 6%, transparent); color: var(--duiz-fg); }
.duiz-alert.success { border-left: 3px solid var(--duiz-accent); background: color-mix(in srgb, var(--duiz-accent) 6%, transparent); color: var(--duiz-fg); }
.duiz-alert.warn { border-left: 3px solid var(--duiz-warn); background: color-mix(in srgb, var(--duiz-warn) 6%, transparent); color: var(--duiz-fg); }
.duiz-alert-row { display: flex; align-items: flex-start; gap: 8px; }
.duiz-alert-row .duiz-dot { margin-top: 6px; }
.duiz-alert-text { flex: 1; min-width: 0; }
.duiz-errdetails { display: flex; flex-direction: column; gap: 4px; padding: 8px 2px 0 14px; margin-top: 2px; border-top: 1px dashed var(--duiz-line); font-size: 11.5px; color: var(--duiz-fg2); overflow-wrap: anywhere; }
.duiz-grid2 { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); align-items: stretch; gap: 14px; }
.duiz-field { display: flex; flex-direction: column; gap: 6px; }
.duiz-enginebar { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 12px; border-radius: 10px; background: var(--duiz-sunken); }
.duiz-enginestate { display: flex; align-items: flex-start; gap: 8px; min-width: 0; flex: 1; }
.duiz-enginestate .duiz-dot { margin-top: 6px; }
.duiz-enginecopy { min-width: 0; }
.duiz-enginename { font-size: 12.5px; font-weight: 600; line-height: 1.45; color: var(--duiz-fg); overflow-wrap: anywhere; }
.duiz-monotext { margin-top: 2px; font-family: var(--duiz-mono); font-size: 10.5px; line-height: 1.5; color: var(--duiz-fg3); overflow-wrap: anywhere; }
.duiz-progressbox { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: 10px; background: var(--duiz-sunken); }
.duiz-progressline { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 4px 10px; }
.duiz-progresstext { font-size: 12px; font-weight: 600; color: var(--duiz-fg); }
.duiz-progressnum { font-size: 11px; color: var(--duiz-fg2); font-variant-numeric: tabular-nums; }
.duiz-progress { height: 6px; border-radius: 999px; background: color-mix(in srgb, var(--duiz-line) 70%, transparent); overflow: hidden; }
.duiz-bar { height: 100%; border-radius: 999px; background: var(--duiz-accent); transition: width .25s ease; }
.duiz-btnrow { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.duiz-stats { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; font-size: 12px; line-height: 1.6; color: var(--duiz-fg2); }
.duiz-stats strong, .duiz-cachemeta strong { color: var(--duiz-fg); font-weight: 600; font-variant-numeric: tabular-nums; }
.duiz-stats-sep { color: var(--duiz-fg3); }
.duiz-datapath { display: flex; align-items: baseline; gap: 8px; min-width: 0; font-size: 11px; line-height: 1.5; color: var(--duiz-fg3); }
.duiz-datakey { flex: none; }
.duiz-datapath code { font-family: var(--duiz-mono); font-size: 10.5px; color: var(--duiz-fg3); overflow-wrap: anywhere; word-break: break-all; }
.duiz-restorebar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 14px; padding-top: 12px; border-top: 1px solid color-mix(in srgb, var(--duiz-line) 75%, transparent); margin-top: 2px; }
.duiz-restorecopy { font-size: 12px; font-weight: 550; color: var(--duiz-fg); line-height: 1.45; min-width: 0; }
.duiz-restorecopy .duiz-muted { margin-top: 2px; font-weight: 400; }
.duiz-health { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; padding: 0 2px; font-size: 11px; line-height: 1.5; color: var(--duiz-fg3); }
.duiz-health-title { font-weight: 600; color: var(--duiz-fg2); letter-spacing: .03em; }
.duiz-healthitem { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.duiz-healtherr { color: var(--duiz-warn); overflow-wrap: anywhere; }
.duiz-cachemeta { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 3px 4px; padding: 3px 9px; border-radius: 999px; background: var(--duiz-sunken); font-size: 11px; line-height: 1.5; color: var(--duiz-fg2); white-space: nowrap; }
.duiz-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.duiz-toolbar .duiz-input { flex: 1 1 190px; min-width: 0; }
.duiz-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; padding: 26px 16px; border: 1px dashed var(--duiz-line); border-radius: 11px; background: var(--duiz-sunken); text-align: center; font-size: 12px; line-height: 1.6; color: var(--duiz-fg2); }
.duiz-empty-title { font-size: 13px; font-weight: 600; color: var(--duiz-fg); }
.duiz-entries { display: flex; flex-direction: column; gap: 10px; }
.duiz-entry { display: flex; flex-direction: column; gap: 9px; padding: 14px; border: 1px solid var(--duiz-line); border-radius: 12px; transition: border-color .15s ease; }
.duiz-entry.is-dirty { border-color: color-mix(in srgb, var(--duiz-warn) 38%, var(--duiz-line)); }
.duiz-entryhead { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-width: 0; }
.duiz-kind { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 6px; background: color-mix(in srgb, var(--duiz-accent) 10%, transparent); color: var(--duiz-accent); font-size: 11px; font-weight: 600; line-height: 1.55; white-space: nowrap; }
.duiz-time { margin-left: auto; font-size: 11px; line-height: 1.5; color: var(--duiz-fg3); font-variant-numeric: tabular-nums; white-space: nowrap; }
.duiz-src { font-size: 11.5px; color: var(--duiz-fg2); }
.duiz-src summary { width: fit-content; padding: 1px 2px; border-radius: 4px; cursor: pointer; user-select: none; line-height: 1.55; }
.duiz-src summary:hover { color: var(--duiz-fg); }
.duiz-src pre { max-height: 170px; margin: 8px 0 6px; padding: 10px; border-radius: 8px; background: var(--duiz-sunken); white-space: pre-wrap; overflow-wrap: anywhere; overflow: auto; font-family: var(--duiz-mono); font-size: 11px; line-height: 1.55; color: var(--duiz-fg); }
.duiz-id { padding: 0 2px 2px; font-family: var(--duiz-mono); font-size: 10px; line-height: 1.5; color: var(--duiz-fg3); overflow-wrap: anywhere; }
.duiz-entryactions { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 10px; }
.duiz-savehint { font-size: 11px; line-height: 1.5; color: var(--duiz-fg3); }
.duiz-savehint.is-dirty { color: var(--duiz-warn); }
.duiz-entrybtns { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-left: auto; }
.duiz-pager { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding-top: 4px; }
.duiz-pagerinfo { flex: 1; text-align: center; font-size: 11.5px; line-height: 1.5; color: var(--duiz-fg2); font-variant-numeric: tabular-nums; }
.duiz-pager .duiz-btn { height: 30px; padding: 0 11px; }
.duiz-jump { display: inline-flex; align-items: center; gap: 7px; height: 32px; padding: 0 12px; border: 1px solid var(--duiz-line); border-radius: 8px; background: transparent; color: var(--duiz-fg); font: inherit; font-size: 12px; font-weight: 550; line-height: 1; white-space: nowrap; cursor: pointer; transition: background .15s ease; }
.duiz-jump:hover { background: var(--duiz-sunken); }
.duiz-jump-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--duiz-accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--duiz-accent) 16%, transparent); }
.duiz-loading { gap: 10px; }
.duiz-loading-title { font-size: 13px; font-weight: 600; color: var(--duiz-fg); }
.duiz-skeletonwrap { display: flex; flex-direction: column; gap: 8px; }
.duiz-skeleton { height: 12px; border-radius: 6px; background: linear-gradient(90deg, var(--duiz-sunken) 25%, var(--duiz-line) 37%, var(--duiz-sunken) 63%); background-size: 400% 100%; animation: duiz-shimmer 1.5s ease infinite; }
.duiz-skeleton.w70 { width: 70%; }
.duiz-skeleton.w45 { width: 45%; }
@keyframes duiz-shimmer { 0% { background-position: 100% 0; } 100% { background-position: 0 0; } }
@media (max-width: 900px) { .duiz-grid2 { grid-template-columns: 1fr; } }
@container (max-width: 720px) {
  .duiz-grid2 { grid-template-columns: 1fr; }
  .duiz-card { padding: 16px; }
  .duiz-hero { padding: 18px 16px 11px; }
  .duiz-hero-title { font-size: 20px; }
}
@container (max-width: 560px) {
  .duiz-row { flex-direction: column; gap: 12px; }
  .duiz-rowmain { flex: none; }
  .duiz-sechead { gap: 10px; }
  .duiz-hero-side { width: 100%; justify-content: space-between; }
  .duiz-mastercopy { text-align: left; }
  .duiz-entryactions { align-items: flex-start; flex-direction: column; }
  .duiz-entrybtns { margin-left: 0; }
  .duiz-time { order: 5; width: 100%; margin-left: 0; }
  .duiz-enginebar { align-items: flex-start; flex-direction: column; }
  .duiz-btnrow .duiz-btn { flex: 1; }
}
@media (prefers-reduced-motion: reduce) { .duiz-skeleton { animation: none; } .duiz-switch, .duiz-knob, .duiz-bar, .duiz-btn, .duiz-navbtn { transition: none; } }
`;

    // ---------------------------------------------------------------------
    // Approval popup analysis (DOM observer + non-blocking AI panel)
    // ---------------------------------------------------------------------
    const APPROVAL_CSS = `
.duiz-approval-panel { margin: 0 16px 12px; padding: 12px 14px; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28)); border-radius: 12px; background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #3b6ef5) 5%, var(--dsw-specific-input-major, transparent)); color: var(--dsw-alias-label-primary, #1c1f24); font-size: 12.5px; line-height: 1.6; max-height: 260px; overflow-y: auto; box-sizing: border-box; }
.duiz-approval-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; margin-bottom: 6px; }
.duiz-approval-title { font-size: 12.5px; font-weight: 650; letter-spacing: .01em; }
.duiz-approval-badge { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; line-height: 1.55; white-space: nowrap; border: 1px solid transparent; }
.duiz-approval-badge.loading { color: var(--dsw-alias-label-secondary, #6b7280); background: rgba(127,127,127,.12); }
.duiz-approval-badge.risk-low { color: var(--dsw-alias-state-success-primary, #2f855a); background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #2f855a) 12%, transparent); }
.duiz-approval-badge.risk-medium { color: var(--dsw-alias-state-warn-primary, #b7791f); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b7791f) 14%, transparent); }
.duiz-approval-badge.risk-high { color: var(--dsw-alias-state-error-primary, #c53030); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #c53030) 12%, transparent); }
.duiz-approval-badge.rec-allow { color: var(--dsw-alias-state-success-primary, #2f855a); background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #2f855a) 12%, transparent); }
.duiz-approval-badge.rec-reject { color: var(--dsw-alias-state-error-primary, #c53030); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #c53030) 12%, transparent); }
.duiz-approval-note { font-size: 11px; color: var(--dsw-alias-label-tertiary, #8a919c); margin-bottom: 8px; }
.duiz-approval-loading { display: flex; align-items: center; gap: 8px; color: var(--dsw-alias-label-secondary, #6b7280); padding: 4px 0; }
.duiz-approval-spinner { width: 12px; height: 12px; border-radius: 50%; border: 2px solid color-mix(in srgb, var(--dsw-alias-label-tertiary, #8a919c) 35%, transparent); border-top-color: var(--dsw-alias-state-business-primary, #3b6ef5); animation: duiz-approval-spin .8s linear infinite; flex: none; }
@keyframes duiz-approval-spin { to { transform: rotate(360deg); } }
.duiz-approval-summary { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, #1c1f24); margin-bottom: 8px; }
.duiz-approval-grid { display: grid; grid-template-columns: 1fr; gap: 6px; }
.duiz-approval-item { display: flex; flex-direction: column; gap: 1px; }
.duiz-approval-label { font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-secondary, #6b7280); letter-spacing: .02em; }
.duiz-approval-value { color: var(--dsw-alias-label-primary, #1c1f24); overflow-wrap: anywhere; }
.duiz-approval-value ul { margin: 2px 0 0; padding-left: 18px; }
.duiz-approval-value li { margin: 1px 0; }
.duiz-approval-tags { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 2px; }
.duiz-approval-tag { display: inline-flex; padding: 0 6px; border-radius: 5px; font-size: 10.5px; line-height: 1.6; background: rgba(127,127,127,.12); color: var(--dsw-alias-label-secondary, #6b7280); }
.duiz-approval-tag.warn { color: var(--dsw-alias-state-warn-primary, #b7791f); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #b7791f) 12%, transparent); }
.duiz-approval-tag.danger { color: var(--dsw-alias-state-error-primary, #c53030); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #c53030) 12%, transparent); }
.duiz-approval-error { color: var(--dsw-alias-state-error-primary, #c53030); display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.duiz-approval-retry { appearance: none; border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3)); border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary, #1c1f24); font: inherit; font-size: 11.5px; padding: 2px 9px; cursor: pointer; }
.duiz-approval-retry:hover { background: rgba(127,127,127,.12); }
.duiz-approval-original { margin-top: 8px; border-top: 1px dashed var(--dsw-alias-border-l2, rgba(127,127,127,.28)); padding-top: 6px; font-size: 11px; color: var(--dsw-alias-label-secondary, #6b7280); }
.duiz-approval-original summary { cursor: pointer; width: fit-content; }
.duiz-approval-original pre { margin: 6px 0 0; padding: 8px; border-radius: 8px; background: rgba(127,127,127,.08); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 120px; overflow: auto; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 11px; line-height: 1.55; color: var(--dsw-alias-label-primary, #1c1f24); }
@media (prefers-reduced-motion: reduce) { .duiz-approval-spinner { animation: none; } }
`;

    const APPROVAL_RISK_LABELS = { low: '低风险', medium: '中风险', high: '高风险' };
    const APPROVAL_REC_LABELS = { allow: '建议允许', reject: '建议拒绝' };

    function approvalFeatureActive() {
      const eff = runtime.state && runtime.state.effective;
      return !!(eff && eff.features && eff.features.approvalZh);
    }

    function approvalMode() {
      const eff = runtime.state && runtime.state.effective;
      return (eff && eff.modes && eff.modes.approvalZh) || 'zh';
    }

    function ensureApprovalStyles() {
      if (typeof document === 'undefined' || !document.head) return null;
      let style = document.getElementById('duiz-approval-style');
      if (!style) {
        style = document.createElement('style');
        style.id = 'duiz-approval-style';
        style.textContent = APPROVAL_CSS;
        document.head.appendChild(style);
        runtime.cleanups.push(() => { try { style.remove(); } catch (e) { /* ignore */ } });
      }
      return style;
    }

    function approvalEl(tag, className, text) {
      const el = document.createElement(tag);
      if (className) el.className = className;
      if (text !== undefined) el.textContent = text;
      return el;
    }

    function approvalList(items) {
      const ul = document.createElement('ul');
      for (const item of items) {
        const li = document.createElement('li');
        li.textContent = item;
        ul.appendChild(li);
      }
      return ul;
    }

    function approvalValue(text, items) {
      const wrap = approvalEl('div', 'duiz-approval-value');
      if (text) wrap.appendChild(approvalEl('div', '', text));
      if (items && items.length) wrap.appendChild(approvalList(items));
      return wrap;
    }

    function approvalItem(label, valueNode) {
      const item = approvalEl('div', 'duiz-approval-item');
      item.appendChild(approvalEl('div', 'duiz-approval-label', label));
      item.appendChild(valueNode);
      return item;
    }

    function extractApprovalText(root) {
      const body = root && root.querySelector ? root.querySelector('[data-approval-scroll]') : null;
      const source = body || root;
      if (!source) return '';
      return String(source.innerText || source.textContent || '').trim();
    }

    function removeApprovalPanel(state) {
      if (!state) return;
      try { if (state.controller) state.controller.abort(); } catch (e) { /* ignore */ }
      try { if (state.panel && state.panel.parentNode) state.panel.parentNode.removeChild(state.panel); } catch (e) { /* ignore */ }
      runtime.approval.panels.delete(state.root);
    }

    function renderApprovalPanel(state, view) {
      const panel = state.panel;
      if (!panel) return;
      panel.replaceChildren();
      panel.setAttribute('aria-busy', view.status === 'loading' ? 'true' : 'false');
      panel.setAttribute('data-duiz-approval-status', view.status);
      const head = approvalEl('div', 'duiz-approval-head');
      head.appendChild(approvalEl('span', 'duiz-approval-title', 'AI 审批助手'));
      if (view.status === 'loading') {
        head.appendChild(approvalEl('span', 'duiz-approval-badge loading', '分析中…'));
      } else if (view.status === 'error') {
        head.appendChild(approvalEl('span', 'duiz-approval-badge risk-high', '分析失败'));
      } else if (view.analysis) {
        const a = view.analysis;
        head.appendChild(approvalEl('span', 'duiz-approval-badge risk-' + a.riskLevel, APPROVAL_RISK_LABELS[a.riskLevel] || a.riskLevel));
        head.appendChild(approvalEl('span', 'duiz-approval-badge rec-' + a.recommendation, APPROVAL_REC_LABELS[a.recommendation] || a.recommendation));
      }
      panel.appendChild(head);
      panel.appendChild(approvalEl('div', 'duiz-approval-note', 'AI 建议仅供参考，不会自动批准或拒绝；请自行核对后选择。'));
      if (view.status === 'loading') {
        const loading = approvalEl('div', 'duiz-approval-loading');
        loading.appendChild(approvalEl('span', 'duiz-approval-spinner'));
        loading.appendChild(approvalEl('span', '', '正在用大白话分析这次操作…'));
        panel.appendChild(loading);
        return;
      }
      if (view.status === 'error') {
        const err = approvalEl('div', 'duiz-approval-error');
        err.appendChild(approvalEl('span', '', '分析失败：' + (view.error || '未知错误')));
        const retry = approvalEl('button', 'duiz-approval-retry', '重试');
        retry.type = 'button';
        retry.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); void requestApprovalAnalysis(state); });
        err.appendChild(retry);
        panel.appendChild(err);
        return;
      }
      const a = view.analysis;
      if (!a) return;
      panel.appendChild(approvalEl('div', 'duiz-approval-summary', a.summary));
      const grid = approvalEl('div', 'duiz-approval-grid');
      grid.appendChild(approvalItem('做什么', approvalValue(a.whatItDoes, null)));
      grid.appendChild(approvalItem('涉及文件 / 路径', a.files && a.files.length ? approvalValue('', a.files) : approvalValue('未发现明确文件路径', null)));
      const changeValue = approvalEl('div', 'duiz-approval-value');
      const tags = approvalEl('div', 'duiz-approval-tags');
      if (a.willDelete) tags.appendChild(approvalEl('span', 'duiz-approval-tag danger', '可能删除'));
      if (a.willModify) tags.appendChild(approvalEl('span', 'duiz-approval-tag warn', '可能修改'));
      if (!a.willDelete && !a.willModify) tags.appendChild(approvalEl('span', 'duiz-approval-tag', '不修改 / 不删除'));
      changeValue.appendChild(tags);
      changeValue.appendChild(approvalEl('div', '', a.modificationSummary));
      grid.appendChild(approvalItem('会不会改动或删除', changeValue));
      grid.appendChild(approvalItem('隐私风险', a.privacyRisks && a.privacyRisks.length ? approvalValue('', a.privacyRisks) : approvalValue('模型未发现明显隐私风险', null)));
      grid.appendChild(approvalItem('建议理由', approvalValue(a.recommendationReason, null)));
      if (a.caveats && a.caveats.length) grid.appendChild(approvalItem('需要留意', approvalValue('', a.caveats)));
      panel.appendChild(grid);
      if (view.mode === 'bilingual' && view.text) {
        const details = approvalEl('details', 'duiz-approval-original');
        details.appendChild(approvalEl('summary', '', '原始审批信息'));
        details.appendChild(approvalEl('pre', '', view.text));
        panel.appendChild(details);
      }
    }

    async function requestApprovalAnalysis(state) {
      if (!approvalFeatureActive()) { removeApprovalPanel(state); return; }
      if (state.controller) { try { state.controller.abort(); } catch (e) { /* ignore */ } }
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      state.controller = controller;
      const requestId = ++state.requestId;
      state.text = extractApprovalText(state.root);
      state.mode = approvalMode();
      if (!state.text) {
        state.status = 'error'; state.error = '未读取到审批内容'; state.analysis = null;
        renderApprovalPanel(state, state);
        return;
      }
      state.status = 'loading'; state.error = null; state.analysis = null;
      renderApprovalPanel(state, state);
      try {
        const json = await api('approval/analyze', { method: 'POST', body: { text: state.text }, signal: controller ? controller.signal : undefined });
        if (requestId !== state.requestId || !state.root.isConnected) return;
        if (!json || json.enabled === false) { removeApprovalPanel(state); return; }
        state.mode = json.mode || approvalMode();
        state.analysis = json.analysis;
        state.status = 'ready';
        renderApprovalPanel(state, state);
      } catch (error) {
        if (requestId !== state.requestId) return;
        if (error && (error.name === 'AbortError' || /abort/i.test(String(error.message || '')))) return;
        state.status = 'error';
        state.error = String((error && error.message) || error || '分析失败');
        renderApprovalPanel(state, state);
      }
    }

    function createApprovalPanel(root) {
      if (!root || !root.isConnected || runtime.approval.panels.has(root)) return;
      const existing = root.querySelector ? root.querySelector('[data-duiz-approval-panel]') : null;
      if (existing) existing.remove();
      const body = root.querySelector ? root.querySelector('[data-approval-scroll]') : null;
      if (!body || typeof body.insertAdjacentElement !== 'function') return;
      ensureApprovalStyles();
      const panel = approvalEl('div', 'duiz-approval-panel');
      panel.setAttribute('data-duiz-approval-panel', '');
      panel.setAttribute('role', 'region');
      panel.setAttribute('aria-label', 'AI 审批分析');
      panel.setAttribute('aria-live', 'polite');
      panel.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === 'Escape') event.stopPropagation();
      });
      body.insertAdjacentElement('afterend', panel);
      const state = { root, panel, controller: null, requestId: 0, text: '', status: 'loading', analysis: null, error: null, mode: approvalMode() };
      runtime.approval.panels.set(root, state);
      void requestApprovalAnalysis(state);
    }

    function syncApprovalPanels() {
      if (typeof document === 'undefined' || !document.body || typeof document.querySelectorAll !== 'function') return;
      if (!approvalFeatureActive()) {
        for (const state of [...runtime.approval.panels.values()]) removeApprovalPanel(state);
        return;
      }
      ensureApprovalStyles();
      for (const [root, state] of [...runtime.approval.panels]) {
        if (!root.isConnected || !state.panel.isConnected) { removeApprovalPanel(state); continue; }
        if (state.status === 'ready' && state.mode !== approvalMode()) {
          state.mode = approvalMode();
          renderApprovalPanel(state, state);
        }
      }
      for (const root of document.querySelectorAll('[data-approval-key]')) {
        if (!runtime.approval.panels.has(root)) createApprovalPanel(root);
      }
    }

    function setupApprovalObserver() {
      if (typeof document === 'undefined' || !document.body || typeof MutationObserver === 'undefined') return;
      if (runtime.approval.observer) return;
      let scheduled = false;
      const schedule = () => {
        if (scheduled) return;
        scheduled = true;
        const run = () => {
          scheduled = false;
          try { syncApprovalPanels(); } catch (e) { runtime.diag.lastError = 'approval:' + String((e && e.message) || e); }
        };
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
        else setTimeout(run, 30);
      };
      const observer = new MutationObserver(schedule);
      observer.observe(document.body, { childList: true, subtree: true });
      runtime.approval.observer = observer;
      runtime.cleanups.push(() => {
        try { observer.disconnect(); } catch (e) { /* ignore */ }
        runtime.approval.observer = null;
        for (const state of [...runtime.approval.panels.values()]) removeApprovalPanel(state);
        const style = document.getElementById('duiz-approval-style');
        if (style) { try { style.remove(); } catch (e) { /* ignore */ } }
      });
      schedule();
    }


    // ---------------------------------------------------------------------
    // Client plugin lifecycle
    // ---------------------------------------------------------------------
    function apply(ctx) {
      runtime.cleanups = [];
      runtimeRefresh = () => {
        let emitted = false;
        const ev = { source: 'dsh-ui-zh' };
        try {
          if (typeof ctx.emit === 'function') { ctx.emit('connection/reset', ev); emitted = true; }
        } catch (e) { runtime.diag.lastError = 'refresh:' + String((e && e.message) || e); }
        return emitted;
      };

      ctx.effect(() => {
        let disposed = false;
        const start = async () => {
          try { await ensureState(true); } catch (e) { runtime.diag.lastError = 'state:' + String((e && e.message) || e); }
          if (disposed) return;
          try { setupRemotePatches(ctx); } catch (e) { runtime.diag.lastError = 'remote:' + String((e && e.message) || e); }
          try { setupInputTriggers(ctx); } catch (e) { runtime.diag.lastError = 'triggers:' + String((e && e.message) || e); }
          try { setupApprovalObserver(); syncApprovalPanels(); } catch (e) { runtime.diag.lastError = 'approval:' + String((e && e.message) || e); }
        };
        void start();
        const retry = setInterval(() => {
          runtime.cleanups = runtime.cleanups || [];
          try { setupRemotePatches(ctx); } catch (e) { runtime.diag.lastError = 'remote:' + String((e && e.message) || e); }
          try { setupInputTriggers(ctx); } catch (e) { runtime.diag.lastError = 'triggers:' + String((e && e.message) || e); }
          try { setupApprovalObserver(); syncApprovalPanels(); } catch (e) { runtime.diag.lastError = 'approval:' + String((e && e.message) || e); }
          if (!runtime.state) { void ensureState(true).catch(() => {}); }
        }, 1500);
        let lastRevision = runtime.state ? runtime.state.revision : null;
        let lastBoot = runtime.state ? runtime.state.bootId : null;
        const poll = setInterval(async () => {
          try {
            const fresh = await ensureState(true);
            if (disposed) return;
            const changed = (lastRevision !== fresh.revision) || (lastBoot !== fresh.bootId);
            lastRevision = fresh.revision; lastBoot = fresh.bootId;
            try { syncApprovalPanels(); } catch (e) { runtime.diag.lastError = 'approval:' + String((e && e.message) || e); }
            if (changed) { clearMenuCache(); refreshOfficialViews('poll'); }
          } catch (e) { /* host sleep or restart: retry next tick */ }
        }, 3000);
        runtime.cleanups.push(() => { disposed = true; clearInterval(retry); clearInterval(poll); });
        return () => {
          disposed = true;
          clearInterval(retry); clearInterval(poll);
          clearMenuCache();
          for (const fn of runtime.cleanups.splice(0).reverse()) {
            try { fn(); } catch (e) { /* ignore */ }
          }
          runtime.triggersReady = false;
          runtime.approval = { observer: null, panels: new Map() };
          runtime.diag = { list: false, detail: false, menu: false, menuSources: 0, lastRefresh: null, lastError: null };
        };
      }, 'dsh-ui-zh: client injection lifecycle');

      ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: 'dsh-ui-zh',
        inject: () => ({ onLocalChange }),
      }, ConfigView)), 'dsh-ui-zh: settings panel');

      ctx.effect(() => ctx.slots.inject('plugins.detail.actions', () => ctx.slots.register({
        name: 'plugins.detail.actions',
        id: 'dsh-ui-zh-settings-jump',
      }, QuickJumpAction)), 'dsh-ui-zh: quick settings jump');
    }

    return { inject: ['slots', 'remote', 'remote.pluginManager', 'inputTriggers'], apply };
  },
});
