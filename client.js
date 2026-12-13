/**
 * Browser half of `dsh-advisor`: the four Client parts and the code that mounts them.
 *
 * The parts are inlined rather than loaded as package-local chunks: a chunk request only
 * resolves when the boot graph serves this package's own one-resource URL, and a package
 * folded into a batch URL has none, so the request would throw and every part would be lost.
 * One factory holds all four instead, each in its own scope.
 *
 * A part that fails to mount leaves the others working, and nothing here imports a Harness
 * Client package: their primitives change without notice, and a throwing component blanks the
 * slot entry it was registered on.
 *
 * @module @aurora0/dsh-advisor/client
 */
window.__ModuleLoader__.load({
  id: '@aurora0/dsh-advisor',
  factory(require) {
    /** Namespace of this plugin's locale slices and slot entries. */
    const NS = 'dsh-advisor'

    /** This package's npm name: the identity a Remote contribution is filed under. */
    const PACKAGE = '@aurora0/dsh-advisor'

    /**
     * The Host methods this half calls, declared for the Gateway.
     *
     * A Remote namespace exists on the Client only after the half that uses it mounts a
     * contribution for it, so `remote.advisor` is absent until this descriptor is mounted.
     * The codecs are identity passthroughs: the wire values are already JSON, and the strict
     * mode is what the Gateway requires of every declared parameter and result.
     */
    const CONTRIBUTION = {
      package: PACKAGE,
      descriptors: [
        descriptor('getSelection', 'request'),
        descriptor('getMode'),
        descriptor('setMode', 'request'),
        descriptor('setSelection', 'request'),
        descriptor('setEnabled', 'request'),
        descriptor('listReviews', 'request'),
        descriptor('getActivity', 'request'),
      ],
    }

    /**
     * One Remote method descriptor with identity codecs.
     * @param {string} method the Host method name
     * @param {string} [parameter] its single wire parameter, absent for a method that takes none
     * @returns {object} the descriptor
     */
    function descriptor(method, parameter) {
      const passthrough = () => ({ parse: (value) => value })
      const codec = (symbol) => ({ mode: 'strict', typeSymbol: PACKAGE + '/remote#' + symbol, create: passthrough })
      return {
        id: PACKAGE + '#advisor/' + method,
        service: 'advisor',
        namespace: 'advisor',
        method,
        invocation: { kind: 'direct' },
        parameters: parameter === undefined
          ? []
          : [{ name: parameter, wire: parameter, source: 'json', codec: codec(method + '.request') }],
        result: codec(method + '.result'),
      }
    }

    /** The `advisor` Remote namespace, or undefined while the Host half is absent. */
    function advisorRemote(ctx) {
      try {
        // `remote.advisor` is a child namespace: Cordis answers that property form only for a
        // plugin that injected it, and this one mounts the namespace itself, so it reads the
        // service key instead. A Context without the service throws rather than answering
        // undefined, which is why the read stays inside the try.
        const advisor = ctx.get('remote.advisor')
        return advisor === undefined || advisor === null ? undefined : advisor
      } catch {
        return undefined
      }
    }

    /**
     * Call one `advisor` Remote method and unwrap its envelope.
     * @param ctx - Client plugin context.
     * @param method - Remote method name.
     * @param request - Request payload; absent for a method that declares none.
     * @returns the response value.
     */
    async function callAdvisor(ctx, method, request) {
      const remote = advisorRemote(ctx)
      if (remote === undefined) throw new Error('advisor remote is not mounted')
      const call = remote[method]
      if (typeof call !== 'function') throw new Error(`advisor remote has no ${method}`)
      // The Gateway compares the argument count with the descriptor's declared parameters and
      // refuses any difference, and an `undefined` argument still counts as one, so a method
      // that declares no parameter is called with no argument at all.
      const response = request === undefined ? await call.call(remote) : await call.call(remote, request)
      if (response === null || typeof response !== 'object' || response.ok !== true) {
        throw new Error(String(response?.error?.code ?? 'advisor remote refused the call'))
      }
      return response.value
    }

    /** One Client part, kept in its own scope so its helpers stay private. */
    const advisorRow = (() => {
      /**
       * 模型菜单里的「顾问」行：左侧标签、右侧当前顾问模型、最右 chevron。
       * 点开在本行下方展开模型列表，首行「无」表示这一行没有顾问模型；
       * 悬停（或键盘聚焦）某个模型行时，在其右侧展开推理强度飞出层。
       *
       * 这一行只在会话的顾问模式开启时出现，模式由 hero 开关打开；模式未知或关闭时整行不渲染。
       *
       * 这是 client 半的一个 part，只导出 mount(ctx, shared) 与自己的文案；
       * locale 合并与入口注册由 client.js 负责。
       */
      
      const SLOT = 'conversation.input.model.options'
      const ENTRY_ID = 'advisor'
      const STYLE_ID = 'dsh-advisor-row-style'
      /**
       * 菜单行自身的排版，写成行内声明。
       *
       * 宿主给自己菜单里的按钮定了排版，那条规则盖过插件的类名：字号大一号、行的内边距也被换成
       * 宿主的，文字因此被推到偏右、右侧只剩一条。行内声明是宿主规则唯一盖不住的写法，所以
       * 布局与字号都放在这里，类名只留配色与状态。
       */
      const ITEM_STYLE = Object.freeze({
        boxSizing: 'border-box',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'flex-start',
        gap: '8px',
        width: '100%',
        minHeight: '32px',
        padding: '0 8px',
        border: 0,
        borderRadius: 'var(--dsw-radius-md)',
        background: 'transparent',
        color: 'inherit',
        textAlign: 'left',
        fontFamily: 'inherit',
        fontSize: '13px',
        fontWeight: 400,
        lineHeight: '18px',
        cursor: 'pointer',
      })
      /** 指针在模型行与飞出层之间的缝隙里移动时，收起动作的宽限时间。 */
      const FLYOUT_CLOSE_DELAY = 160
      /** 飞出层最大宽度。 */
      /** 飞出层宽度（px）。行内声明，宿主对菜单内固定定位元素的规则盖不住行内样式。 */
      const FLYOUT_WIDTH = 172
      /** 飞出层与模型行之间的水平间距。 */
      const FLYOUT_GAP = 6
      /** 飞出层与视口边缘的最小留白。 */
      const VIEWPORT_MARGIN = 8
      
      const locale = {
        zh: {
          'row.title': '顾问',
          'row.none': '无',
          'row.empty': '暂无可用模型',
          'row.error': '保存失败，请重试',
          'row.unavailable': '顾问服务尚未就绪',
          'row.effortTitle': '推理强度',
        },
        en: {
          'row.title': 'Advisor',
          'row.none': 'None',
          'row.empty': 'No models available',
          'row.error': 'Could not save, try again',
          'row.unavailable': 'Advisor service is not ready',
          'row.effortTitle': 'Reasoning effort',
        },
      }
      
      const CSS = `
      .dsh-advisor-cell {
        display: flex;
        flex-direction: column;
      }
      .dsh-advisor-row {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        min-height: 34px;
        padding: 0 8px;
        box-sizing: border-box;
        border: 0;
        border-radius: var(--dsw-radius-md);
        background: transparent;
        color: var(--dsw-alias-label-primary);
        font-family: inherit;
        font-size: 13px;
        font-weight: 400;
        line-height: 20px;
        text-align: left;
        cursor: pointer;
      }
      /* The menu styles its own buttons, and it wins over this class whatever the specificity
         shuffle, so the native typography is declared here as final. Values are the native root
         cells of this menu: 13px/20px at weight 400 in the inherited family. */
      .dsh-advisor-cell .dsh-advisor-row,
      .dsh-advisor-cell .dsh-advisor-row-label,
      .dsh-advisor-cell .dsh-advisor-row-value {
        font-family: inherit !important;
        font-size: 13px !important;
        font-weight: 400 !important;
        line-height: 20px !important;
      }
      .dsh-advisor-row:hover:not(:disabled) {
        background: var(--dsw-alias-interactive-bg-hover);
      }
      .dsh-advisor-row:disabled {
        cursor: default;
        opacity: 0.6;
      }
      .dsh-advisor-row-label {
        flex: 1 1 auto;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .dsh-advisor-row-value {
        flex: 0 1 auto;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--dsw-alias-label-secondary);
      }
      .dsh-advisor-row-chevron {
        flex: 0 0 auto;
        width: 12px;
        height: 12px;
        color: var(--dsw-alias-label-tertiary);
      }
      .dsh-advisor-list {
        display: flex;
        flex-direction: column;
        max-height: min(320px, calc(100dvh - 200px));
        overflow-y: auto;
        padding: 4px 0 2px;
      }
      .dsh-advisor-group-title {
        padding: 6px 8px 2px;
        font-size: 12px;
        color: var(--dsw-alias-label-tertiary);
      }
      /* Element-qualified menu rules outrank a single class, so the list rows are scoped to the cell. */
      .dsh-advisor-cell .dsh-advisor-item {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        min-height: 32px;
        padding: 0 8px;
        box-sizing: border-box;
        border: 0;
        border-radius: var(--dsw-radius-md);
        background: transparent;
        color: var(--dsw-alias-label-primary);
        /* Same typography as the native model rows this list duplicates: 13px/18px, weight 400. */
        font-family: inherit;
        font-size: 13px;
        font-weight: 400;
        line-height: 18px;
        text-align: left;
        cursor: pointer;
      }
      .dsh-advisor-item:hover:not([aria-disabled="true"]) {
        background: var(--dsw-alias-interactive-bg-hover);
      }
      .dsh-advisor-item[aria-disabled="true"] {
        cursor: default;
        opacity: 0.5;
      }
      /* Element-qualified menu rules outrank a single class, so the list rows are scoped to the cell. */
      .dsh-advisor-cell .dsh-advisor-item,
      .dsh-advisor-cell .dsh-advisor-item-label {
        font-family: inherit !important;
        font-size: 13px !important;
        font-weight: 400 !important;
        line-height: 18px !important;
      }
      .dsh-advisor-item-check {
        flex: 0 0 auto;
        width: 14px;
        height: 14px;
        color: var(--dsw-alias-brand-primary);
      }
      .dsh-advisor-item-label {
        flex: 1 1 auto;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .dsh-advisor-flyout {
        position: fixed;
        z-index: 1000;
        display: flex;
        flex-direction: column;
        /* 宽度由组件行内给出（见 FLYOUT_WIDTH）：宿主对菜单内固定定位元素的规则会盖过类名，
           写在样式表里的宽度不会生效。 */
        padding: 4px;
        box-sizing: border-box;
        border: 1px solid var(--dsw-alias-border-l1);
        border-radius: var(--dsw-radius-md);
        background: var(--dsw-alias-bg-layer-2);
        box-shadow: 0 6px 20px var(--dsw-alias-bg-mask-1);
        overflow-y: auto;
      }
      .dsh-advisor-flyout-title {
        padding: 4px 8px 2px;
        font-size: 12px;
        color: var(--dsw-alias-label-tertiary);
      }
      .dsh-advisor-note {
        padding: 4px 8px 6px;
        font-size: 12px;
        color: var(--dsw-alias-label-tertiary);
      }
      .dsh-advisor-note[data-tone="error"] {
        color: var(--dsw-alias-state-error-primary);
      }
      `
      
      function ensureStyles() {
        if (typeof document === 'undefined') return
        if (document.getElementById(STYLE_ID) !== null) return
        const style = document.createElement('style')
        style.id = STYLE_ID
        style.textContent = CSS
        document.head.appendChild(style)
      }
      
      /** 顾问选择读写面。读结果带 `enabled`（模式标志）与 `selection`；Host 半缺失时整体降级为只读。 */
      function selectionApi(ctx) {
        // A child namespace is reached by service key: Cordis refuses the `ctx.remote.advisor`
        // property form unless the plugin injected that exact service, and this plugin declares
        // only `remote` because it mounts the namespace itself. The read stays inside a try
        // because a Context without the service throws instead of answering undefined.
        let service
        try {
          service = ctx === undefined || ctx === null ? undefined : ctx.get('remote.advisor')
        } catch {
          service = undefined
        }
        const available = service !== undefined && service !== null
          && typeof service.getSelection === 'function'
          && typeof service.setSelection === 'function'
        const readValue = (response) => {
          if (response === undefined || response === null || response.ok !== true) {
            return { ok: false, error: response === undefined || response === null ? undefined : response.error }
          }
          const value = response.value === undefined || response.value === null ? {} : response.value
          const selection = value.selection === undefined || value.selection === null ? null : value.selection
          return {
            ok: true,
            // The mode flag is read straight from the Host: the row belongs to a session only
            // while that session's advisor mode is on, whatever model may be stored already.
            enabled: value.enabled === true,
            selection: normalizeSelection(selection),
          }
        }
        return {
          available,
          async get(sessionId) {
            try {
              return readValue(await service.getSelection({ sessionId }))
            } catch (error) {
              return { ok: false, error }
            }
          },
          async set(sessionId, selection) {
            try {
              return readValue(await service.setSelection({ sessionId, selection }))
            } catch (error) {
              return { ok: false, error }
            }
          },
        }
      }
      
      /** 只保留协议认识的字段；provider/model 缺失时视为「无」。 */
      function normalizeSelection(value) {
        if (value === undefined || value === null) return null
        if (typeof value.provider !== 'string' || value.provider === '') return null
        if (typeof value.model !== 'string' || value.model === '') return null
        const selection = { provider: value.provider, model: value.model }
        if (typeof value.effort === 'string' && value.effort !== '') selection.effort = value.effort
        if (typeof value.contextWindow === 'string' && value.contextWindow !== '') selection.contextWindow = value.contextWindow
        return selection
      }
      
      /** 模型目录：一次加载，进程内共享，失败不抛。 */
      function createCatalog(ctx) {
        let value
        let inflight
        return {
          peek() {
            return value
          },
          load() {
            if (value !== undefined) return Promise.resolve(value)
            if (inflight !== undefined) return inflight
            // The model directory is a child namespace of `remote`; the property form is refused
            // for a plugin that did not inject it, so the service key is read instead. DSH 0.3.0
            // moved the directory from `session.modelCatalog()` to the `models` namespace.
            let models
            try {
              models = ctx === undefined || ctx === null ? undefined : ctx.get('remote.models')
            } catch {
              models = undefined
            }
            if (models === undefined || models === null || typeof models.catalog !== 'function') {
              return Promise.resolve(undefined)
            }
            const operation = Promise.resolve()
              .then(() => models.catalog())
              .then((response) => {
                if (response === undefined || response === null || response.ok !== true) return undefined
                const next = response.value
                if (next === undefined || next === null || !Array.isArray(next.groups)) return undefined
                value = next
                return next
              })
              .catch(() => undefined)
              .finally(() => {
                if (inflight === operation) inflight = undefined
              })
            inflight = operation
            return operation
          },
        }
      }
      
      function modelNameOf(model) {
        return typeof model.name === 'string' && model.name !== '' ? model.name : model.id
      }
      
      /** 目录里的模型条目；找不到时返回 undefined。 */
      function findModel(catalog, provider, model) {
        const groups = catalog === undefined || catalog === null ? undefined : catalog.groups
        if (!Array.isArray(groups)) return undefined
        for (const group of groups) {
          if (group === undefined || group === null || group.id !== provider) continue
          const models = Array.isArray(group.models) ? group.models : []
          for (const entry of models) {
            if (entry !== undefined && entry !== null && entry.id === model) return entry
          }
        }
        return undefined
      }
      
      /** 选中项在目录里的显示名；目录未就位时退回模型标识本身。 */
      function modelLabelOf(catalog, selection) {
        if (selection === null) return undefined
        const model = findModel(catalog, selection.provider, selection.model)
        return model === undefined ? selection.model : modelNameOf(model)
      }
      
      /** 模型支持的推理强度，按目录顺序；不支持时为[]。 */
      function effortsOf(model) {
        const reasoning = model === undefined || model === null ? undefined : model.reasoning
        const efforts = reasoning === undefined || reasoning === null ? undefined : reasoning.efforts
        if (!Array.isArray(efforts)) return []
        const out = []
        for (const effort of efforts) {
          if (effort === undefined || effort === null) continue
          if (typeof effort.id !== 'string' || effort.id === '') continue
          out.push({ id: effort.id, name: typeof effort.name === 'string' && effort.name !== '' ? effort.name : effort.id })
        }
        return out
      }
      
      /**
       * 可丢弃参数：模型不支持某个推理强度时退回该模型的默认值，而不是让整个模型不可用。
       * 目录里没有 contextWindow 数据，因此该字段只在已有值时原样透传。
       */
      function applyDroppable(selection, catalog) {
        if (selection === null) return null
        const next = { provider: selection.provider, model: selection.model }
        const model = findModel(catalog, selection.provider, selection.model)
        const supported = effortsOf(model)
        if (typeof selection.effort === 'string' && selection.effort !== '') {
          if (supported.some((effort) => effort.id === selection.effort)) next.effort = selection.effort
        }
        if (typeof selection.contextWindow === 'string' && selection.contextWindow !== '') {
          next.contextWindow = selection.contextWindow
        }
        return next
      }
      
      /** 当前生效的推理强度：显式设置优先，否则是该模型的默认档。 */
      function effectiveEffortOf(selection, model) {
        const supported = effortsOf(model)
        if (selection !== null && typeof selection.effort === 'string' && selection.effort !== '') {
          if (supported.some((effort) => effort.id === selection.effort)) return selection.effort
        }
        const reasoning = model === undefined || model === null ? undefined : model.reasoning
        const fallback = reasoning === undefined || reasoning === null ? undefined : reasoning.defaultEffort
        if (typeof fallback === 'string' && supported.some((effort) => effort.id === fallback)) return fallback
        return undefined
      }
      
      function chevronIcon(h) {
        return h('svg', {
          className: 'dsh-advisor-row-chevron',
          viewBox: '0 0 12 12',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        }, h('path', { d: 'M2.5 4.5L6 8l3.5-3.5' }))
      }
      
      function checkIcon(h, className) {
        return h('svg', {
          className,
          viewBox: '0 0 14 14',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        }, h('path', { d: 'M2.5 7.5l3 3 6-6' }))
      }
      
      /**
       * 飞出层定位：优先贴在模型行右侧，右侧放不下时翻到左侧，
       * 纵向限制在视口内。用 position: fixed 绕开菜单容器的裁剪。
       *
       * 宽度固定为 FLYOUT_WIDTH，由组件写在行内；这里的翻边判断直接用同一个值，
       * 不再依赖测量结果，元素也就不会被自己的测量值钉住。
       */
      function flyoutPosition(rect) {
        const width = FLYOUT_WIDTH
        const viewWidth = typeof window === 'undefined' ? 0 : window.innerWidth
        const viewHeight = typeof window === 'undefined' ? 0 : window.innerHeight
        let left = rect.right + FLYOUT_GAP
        if (viewWidth > 0 && left + width > viewWidth - VIEWPORT_MARGIN) {
          left = Math.max(VIEWPORT_MARGIN, rect.left - width - FLYOUT_GAP)
        }
        let top = rect.top
        if (viewHeight > 0) top = Math.max(VIEWPORT_MARGIN, Math.min(top, viewHeight - VIEWPORT_MARGIN - 96))
        return { left: left + 'px', top: top + 'px' }
      }
      
      function createAdvisorRow(ctx, shared) {
        const React = shared.React
        const h = shared.h === undefined ? React.createElement : shared.h
        const useLayoutEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect
        const fallbackT = (key) => key
        const catalog = createCatalog(ctx)
      
        return function AdvisorRow(props) {
          const t = typeof props.t === 'function' ? props.t : (typeof shared.t === 'function' ? shared.t : fallbackT)
          const sessionId = props.sessionId
          const locked = props.locked === true
          const dismiss = typeof props.dismiss === 'function' ? props.dismiss : undefined
          const reportFailure = typeof props.reportFailure === 'function' ? props.reportFailure : undefined
      
          const alive = React.useRef(true)
          const closeTimer = React.useRef(null)
          const flyoutRef = React.useRef(null)
          // 飞出层由键盘打开时，用来把焦点送回触发它的模型行。
          const anchorRef = React.useRef(null)
          const firstEffortRef = React.useRef(null)
          // 键盘进入飞出层时置位，等飞出层真正挂载后再搬焦点。
          const pendingFocus = React.useRef(false)
          const [selection, setSelection] = React.useState(null)
          // 顾问模式是否开启。undefined 表示本轮还没读到 Host 的状态：此时整行不渲染，
          // 避免先闪出一行、再因为模式其实是关的而消失。
          const [modeOn, setModeOn] = React.useState(undefined)
          const [models, setModels] = React.useState(catalog.peek())
          const [open, setOpen] = React.useState(false)
          const [busy, setBusy] = React.useState(false)
          const [note, setNote] = React.useState(null)
          // { key, rect } — 当前展开推理强度飞出层的模型行
          const [flyout, setFlyout] = React.useState(null)
        
          React.useEffect(() => {
            alive.current = true
            return () => {
              alive.current = false
              if (closeTimer.current !== null) {
                clearTimeout(closeTimer.current)
                closeTimer.current = null
              }
            }
          }, [])
      
          /**
           * 把一次 getSelection 的读结果落到本行：模式标志决定这一行是否存在，
           * 选择决定右侧显示哪个模型。读失败时按「模式未知」处理，整行不渲染。
           */
          const applyStatus = (response) => {
            setModeOn(response.ok ? response.enabled === true : undefined)
            setSelection(response.ok ? response.selection : null)
          }

          React.useEffect(() => {
            const api = selectionApi(ctx)
            if (!api.available || sessionId === undefined || sessionId === null) return undefined
            let cancelled = false
            api.get(sessionId).then((response) => {
              if (cancelled || !alive.current) return
              applyStatus(response)
            })
            return () => {
              cancelled = true
            }
          }, [sessionId])
      
          React.useEffect(() => {
            let cancelled = false
            catalog.load().then((value) => {
              if (cancelled || !alive.current) return
              if (value !== undefined) setModels(value)
            })
            return () => {
              cancelled = true
            }
          }, [])
      
          // 把键盘进入时暂存的焦点搬到第一个推理强度项。
          useLayoutEffect(() => {
            if (flyout === null || flyoutRef.current === null) return
            if (!pendingFocus.current) return
            const target = firstEffortRef.current
            if (target === null || target === undefined || typeof target.focus !== 'function') return
            pendingFocus.current = false
            try {
              target.focus()
            } catch {
              /* 焦点搬不过去时飞出层仍可用鼠标操作 */
            }
          })
      
          const cancelClose = () => {
            if (closeTimer.current === null) return
            clearTimeout(closeTimer.current)
            closeTimer.current = null
          }
      
          const scheduleClose = () => {
            cancelClose()
            closeTimer.current = setTimeout(() => {
              closeTimer.current = null
              if (alive.current) setFlyout(null)
            }, FLYOUT_CLOSE_DELAY)
          }
      
          const openFlyout = (key, element) => {
            cancelClose()
            if (element === null || element === undefined || typeof element.getBoundingClientRect !== 'function') return
            setFlyout({ key, rect: element.getBoundingClientRect() })
          }
      
          // 飞出层坐标取自打开瞬间，宿主列表滚动后就会与模型行脱位。
          // 滚动事件不冒泡，用捕获阶段监听，滚动时直接收起，比追着重算坐标更稳。
          React.useEffect(() => {
            if (flyout === null || typeof window === 'undefined') return undefined
            const close = () => {
              cancelClose()
              setFlyout(null)
            }
            window.addEventListener('scroll', close, true)
            window.addEventListener('resize', close)
            return () => {
              window.removeEventListener('scroll', close, true)
              window.removeEventListener('resize', close)
            }
          }, [flyout])
      
          /** 从模型行用键盘进入飞出层：飞出层在 DOM 末尾，Tab 顺序接不上，只能显式搬焦点。 */
          const focusFlyout = (element) => {
            anchorRef.current = element
            pendingFocus.current = true
            const target = firstEffortRef.current
            if (target !== null && target !== undefined && typeof target.focus === 'function') {
              try {
                target.focus()
                pendingFocus.current = false
              } catch {
                /* 焦点搬不过去时飞出层仍可用鼠标操作 */
              }
            }
          }
      
          const closeFlyoutAndRestore = () => {
            cancelClose()
            setFlyout(null)
            const anchor = anchorRef.current
            anchorRef.current = null
            if (anchor !== null && anchor !== undefined && typeof anchor.focus === 'function') {
              try {
                anchor.focus()
              } catch {
                /* 锚点已卸载时保持现状 */
              }
            }
          }
      
          const refreshSelection = () => {
            const api = selectionApi(ctx)
            if (!api.available || sessionId === undefined || sessionId === null) return
            api.get(sessionId).then((response) => {
              if (!alive.current) return
              applyStatus(response)
            })
          }
      
          const toggle = () => {
            if (locked || busy) return
            const next = !open
            setOpen(next)
            cancelClose()
            setFlyout(null)
            if (next) {
              setNote(null)
              refreshSelection()
              catalog.load().then((value) => {
                if (!alive.current) return
                if (value !== undefined) setModels(value)
              })
            }
          }
      
          /**
           * 重选同一个模型时保留既有的可丢弃参数（推理强度、上下文窗口），
           * 换模型时不带过去——旧模型的参数对新模型没有意义。
           */
          const mergeCurrent = (next) => {
            if (next === null) return null
            if (selection === null) return next
            if (selection.provider !== next.provider || selection.model !== next.model) return next
            const merged = { provider: next.provider, model: next.model }
            const effort = next.effort === undefined ? selection.effort : next.effort
            if (effort !== undefined) merged.effort = effort
            const contextWindow = next.contextWindow === undefined ? selection.contextWindow : next.contextWindow
            if (contextWindow !== undefined) merged.contextWindow = contextWindow
            return merged
          }
      
          /** 提交选择：先按可丢弃参数规则收敛，再写入。成功后收起菜单并关闭宿主菜单。 */
          const choose = (next) => {
            if (locked || busy) return
            const api = selectionApi(ctx)
            if (!api.available || sessionId === undefined || sessionId === null) {
              setNote({ tone: 'error', text: t('row.unavailable') })
              return
            }
            const payload = applyDroppable(mergeCurrent(next), models)
            setBusy(true)
            setNote(null)
            api.set(sessionId, payload).then((response) => {
              if (!alive.current) return
              setBusy(false)
              if (!response.ok) {
                const message = t('row.error')
                setNote({ tone: 'error', text: message })
                if (reportFailure !== undefined) {
                  // 宿主的 reportFailure 把参数直接当 React children 渲染（setToast({ text })），
                  // 传 Error 实例会让宿主菜单渲染崩溃，因此这里只传字符串。
                  try {
                    reportFailure(message)
                  } catch {
                    /* 上报失败不影响本行呈现 */
                  }
                }
                return
              }
              setSelection(response.selection === undefined ? payload : response.selection)
              cancelClose()
              setFlyout(null)
              setOpen(false)
              if (dismiss !== undefined) {
                try {
                  dismiss()
                } catch {
                  /* 关闭失败时菜单保持打开，用户可自行关掉 */
                }
              }
            })
          }
      
          const valueText = selection === null ? t('row.none') : (modelLabelOf(models, selection) ?? selection.model)
      
          // 提交期间用 aria-disabled 而不是 disabled：后者会让当前焦点元素失效，
          // 键盘用户的焦点会掉回 body。点击在 onSelect 里由 busy 拦下。
          const item = (key, label, checked, onSelect, options) => h('button', {
            key,
            type: 'button',
            className: 'dsh-advisor-item',
            style: ITEM_STYLE,
            role: 'menuitemradio',
            'aria-checked': checked,
            'aria-disabled': busy,
            onClick: () => onSelect(),
            onMouseEnter: options === undefined || options.onMouseEnter === undefined ? undefined : options.onMouseEnter,
            onFocus: options === undefined || options.onFocus === undefined ? undefined : options.onFocus,
            onMouseLeave: options === undefined || options.onMouseLeave === undefined ? undefined : options.onMouseLeave,
            onBlur: options === undefined || options.onBlur === undefined ? undefined : options.onBlur,
            onKeyDown: options === undefined || options.onKeyDown === undefined ? undefined : options.onKeyDown,
          }, h('span', { className: 'dsh-advisor-item-check' }, checked ? checkIcon(h, 'dsh-advisor-item-check') : null),
            h('span', { className: 'dsh-advisor-item-label', style: { fontSize: '13px', lineHeight: '18px' } }, label))
      
          const listItems = [item('none', t('row.none'), selection === null, () => choose(null), {
            onMouseEnter: scheduleClose,
            onFocus: scheduleClose,
          })]
          const groups = models === undefined || models === null ? [] : models.groups
          for (const group of groups) {
            if (group === undefined || group === null) continue
            const groupModels = Array.isArray(group.models) ? group.models : []
            if (groupModels.length === 0) continue
            if (typeof group.name === 'string' && group.name !== '') {
              listItems.push(h('div', { key: 'group:' + group.id, className: 'dsh-advisor-group-title' }, group.name))
            }
            for (const model of groupModels) {
              if (model === undefined || model === null) continue
              const modelKey = 'model:' + group.id + '/' + model.id
              const checked = selection !== null && selection.provider === group.id && selection.model === model.id
              const hoverable = effortsOf(model).length > 0
              listItems.push(item(modelKey, modelNameOf(model), checked, () => choose({ provider: group.id, model: model.id }), {
                onMouseEnter: hoverable
                  ? (event) => openFlyout(modelKey, event === undefined || event === null ? null : event.currentTarget)
                  : scheduleClose,
                onFocus: hoverable
                  ? (event) => openFlyout(modelKey, event === undefined || event === null ? null : event.currentTarget)
                  : scheduleClose,
                onMouseLeave: scheduleClose,
                // 飞出层在 DOM 末尾，Tab 顺序接不上；用右方向键进入，Escape 退出。
                onKeyDown: hoverable
                  ? (event) => {
                    if (event === undefined || event === null) return
                    if (event.key === 'ArrowRight' || event.key === 'Right') {
                      if (typeof event.preventDefault === 'function') event.preventDefault()
                      openFlyout(modelKey, event.currentTarget)
                      focusFlyout(event.currentTarget)
                    } else if (event.key === 'Escape' || event.key === 'Esc') {
                      if (typeof event.preventDefault === 'function') event.preventDefault()
                      setFlyout(null)
                    }
                  }
                  : undefined,
                onBlur: scheduleClose,
              }))
            }
          }
          if (listItems.length === 1) {
            listItems.push(h('div', { key: 'empty', className: 'dsh-advisor-note' }, t('row.empty')))
          }
      
          const flyoutNode = flyout === null ? null : (() => {
            const key = flyout.key
            if (key.indexOf('model:') !== 0) return null
            const parts = key.slice('model:'.length).split('/')
            const provider = parts[0]
            const modelId = parts.slice(1).join('/')
            const model = findModel(models, provider, modelId)
            if (model === undefined) return null
            const efforts = effortsOf(model)
            if (efforts.length === 0) return null
            const current = effectiveEffortOf(selection !== null && selection.provider === provider && selection.model === modelId ? selection : null, model)
            const entries = efforts.map((effort, index) => {
              const checked = current === effort.id
              return h('button', {
                key: 'effort:' + effort.id,
                ref: index === 0 ? firstEffortRef : undefined,
                type: 'button',
                className: 'dsh-advisor-item',
                style: ITEM_STYLE,
                role: 'menuitemradio',
                'aria-checked': checked,
                'aria-disabled': busy,
                onClick: () => choose({ provider, model: modelId, effort: effort.id }),
                onMouseEnter: cancelClose,
                onFocus: cancelClose,
                onKeyDown: (event) => {
                  if (event === undefined || event === null) return
                  if (event.key === 'Escape' || event.key === 'Esc') {
                    if (typeof event.preventDefault === 'function') event.preventDefault()
                    closeFlyoutAndRestore()
                  }
                },
              }, h('span', { className: 'dsh-advisor-item-check' }, checked ? checkIcon(h, 'dsh-advisor-item-check') : null),
                h('span', { className: 'dsh-advisor-item-label', style: { fontSize: '13px', lineHeight: '18px' } }, effort.name))
            })
            return h('div', {
              ref: flyoutRef,
              className: 'dsh-advisor-flyout',
              role: 'menu',
              'aria-label': t('row.effortTitle'),
              // The width is declared here, not in the stylesheet: the host's rules reach a fixed
              // element inside its menu and won over the class, so a CSS width would silently lose
              // and leave the panel sized by whatever the host decided.
              style: { ...flyoutPosition(flyout.rect), width: FLYOUT_WIDTH + 'px' },
              onMouseEnter: cancelClose,
              onMouseLeave: scheduleClose,
              // 宿主的 onRootKeyDown 对 Escape 不检查 defaultPrevented，所以这里的
              // preventDefault 拦不住外层菜单一并关闭。这是宿主行为，不在本组件内处理；
              // 这里只负责收起飞出层并归还焦点。
              onKeyDown: (event) => {
                if (event === undefined || event === null) return
                if (event.key === 'Escape' || event.key === 'Esc') {
                  if (typeof event.preventDefault === 'function') event.preventDefault()
                  closeFlyoutAndRestore()
                }
              },
            },
              h('div', { className: 'dsh-advisor-flyout-title' }, t('row.effortTitle')),
              entries)
          })()
      
          // 顾问行是「选模型」的地方，只属于已开启顾问模式的会话；模式未知时也不渲染。
          if (modeOn !== true) return null

          return h('div', { className: 'dsh-advisor-cell' },
            h('button', {
              type: 'button',
              className: 'dsh-advisor-row',
              // The menu styles the buttons it owns, and that styling reached this row instead of
              // the class: the row came out a size larger than its neighbours. An inline declaration
              // is the one form the menu cannot outrank, so the native 13px/20px is set here too.
              style: { fontFamily: 'inherit', fontSize: '13px', fontWeight: 400, lineHeight: '20px' },
              'aria-haspopup': 'menu',
              'aria-expanded': open,
              disabled: locked,
              onClick: toggle,
            },
              h('span', { className: 'dsh-advisor-row-label', style: { fontSize: '13px', lineHeight: '20px' } }, t('row.title')),
              h('span', { className: 'dsh-advisor-row-value', style: { fontSize: '13px', lineHeight: '20px' } }, valueText),
              chevronIcon(h)),
            open
              ? h('div', { className: 'dsh-advisor-list', role: 'menu', 'aria-label': t('row.title') },
                listItems,
                note === null ? null : h('div', { className: 'dsh-advisor-note', 'data-tone': note.tone }, note.text))
              : null,
            flyoutNode)
        }
      }
      
      /**
       * @param {object} ctx 插件上下文（携带 slots）
       * @param {{ React: object, h: Function, NS: string, t: Function }} shared
       */
      function mount(ctx, shared) {
        if (shared === undefined || shared === null || shared.React === undefined || shared.React === null) {
          console.warn('[dsh-advisor] advisor row skipped: React is unavailable')
          return
        }
        ensureStyles()
        const AdvisorRow = createAdvisorRow(ctx, shared)
        // 注册失败只意味着顾问行不出现，绝不能连累宿主菜单。
        // 回调可能在插槽稍后才声明时才执行，因此内层同样要兜住，不能只包外层。
        const register = () => {
          try {
            return ctx.slots.inject(SLOT, () => ctx.slots.register(
              {
                // name 是目标插槽键，条目标识由 id 承担。
                name: SLOT,
                id: ENTRY_ID,
                locale: shared.NS,
                // 会话作用域插槽的标准 props 已带 sessionId；插槽额外给出时再补一份。
                inject: (sessionId) => (typeof sessionId === 'string' && sessionId !== '' ? { sessionId } : {}),
              },
              AdvisorRow,
            ))
          } catch (error) {
            console.error('[dsh-advisor] advisor row registration failed:', error)
            return undefined
          }
        }
        try {
          ctx.effect(register, 'dsh-advisor: advisor row')
        } catch (error) {
          console.error('[dsh-advisor] advisor row effect failed:', error)
        }
      }

      return { locale, mount }
    })()

    /** One Client part, kept in its own scope so its helpers stay private. */
    const heroSwitch = (() => {
      /**
       * Advisor switch for the New Session row.
       *
       * One entry in `conversation.hero.options` — the compact cluster the New
       * Session row keeps to the right of the workspace and preset controls, so the
       * switch sits beside the creator-mode switch. The switch mirrors that switch's
       * shape, size, spacing, hover and focus behaviour exactly, and adds an info
       * icon whose explanation appears on hover and on keyboard focus.
       *
       * Flipping it turns the advisor on or off for the current Session. Turning it on
       * needs no model: the model is picked in the advisor row of the model menu, which
       * appears only while the mode is on. A Session that never picked one uses the
       * configured default; with neither, the mode is on but no review runs.
       */
      
      /** Copy owned by this part; `client.js` merges every part's dictionary. */
      const locale = {
        zh: {
          'hero.switch': '顾问模式',
          'hero.switchHint': '由另一个模型审阅当前工作并给出建议。',
          'hero.hint': '开启后，另一个模型会定期审阅当前工作，并在对话流里留下可展开的审阅记录。顾问的建议不会直接出现在对话里。',
          'hero.switchFailed': '切换失败，请重试',
        },
        en: {
          'hero.switch': 'Advisor mode',
          'hero.switchHint': 'A second model reviews the work in progress and advises the main model.',
          'hero.hint': 'When on, a second model reviews the work at intervals and leaves an expandable record in the conversation. Its advice never appears in the conversation directly.',
          'hero.switchFailed': 'Could not switch. Try again.',
        },
      }
      
      const SLOT = 'conversation.hero.options'
      const STYLE_ATTR = 'dsh-advisor-hero-switch'
      
      const CSS = `
      .dsh-advisor-inline{display:flex;align-items:center;gap:8px;min-width:0;margin-left:6px}
      [class*="_heroOptions"]:has(.dsh-advisor-inline){margin-left:0}
      .dsh-advisor-switch{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px 0 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:0 0;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:22px;cursor:pointer;transition:color .15s ease,border-color .15s ease,background-color .15s ease}
      .dsh-advisor-switch:hover{background:var(--dsw-alias-bg-layer-2)}
      .dsh-advisor-switch:disabled{opacity:.5;cursor:default}
      .dsh-advisor-switch[aria-checked="true"]{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-brand-primary)}
      .dsh-advisor-track{box-sizing:border-box;position:relative;flex:none;width:26px;height:14px;border-radius:999px;background:var(--dsw-alias-state-idle-primary);transition:background-color .15s ease}
      .dsh-advisor-track[data-on="true"]{background:var(--dsw-alias-brand-primary)}
      .dsh-advisor-thumb{position:absolute;top:2px;left:2px;width:10px;height:10px;border-radius:50%;background:var(--dsw-alias-bg-base);transition:transform .15s ease}
      .dsh-advisor-track[data-on="true"] .dsh-advisor-thumb{transform:translateX(12px)}
      .dsh-advisor-error{min-width:0;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px}
      .dsh-advisor-info{box-sizing:border-box;position:relative;display:inline-flex;align-items:center;justify-content:center;flex:none;width:16px;height:16px;padding:0;border:0;border-radius:50%;background:0 0;color:var(--dsw-alias-label-caption);cursor:pointer;transition:color .15s ease}
      .dsh-advisor-info:hover,.dsh-advisor-info:focus-visible{color:var(--dsw-alias-label-secondary)}
      .dsh-advisor-info:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:2px}
      .dsh-advisor-info svg{display:block;width:14px;height:14px}
      .dsh-advisor-tip{position:absolute;right:0;bottom:calc(100% + 8px);z-index:2;width:max-content;max-width:260px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;text-align:left;opacity:0;visibility:hidden;pointer-events:none;transition:opacity .12s ease,visibility .12s ease}
      .dsh-advisor-info:hover .dsh-advisor-tip,.dsh-advisor-info:focus-visible .dsh-advisor-tip,.dsh-advisor-tip[data-open="true"]{opacity:1;visibility:visible}
      @media (prefers-reduced-motion:reduce){.dsh-advisor-switch,.dsh-advisor-track,.dsh-advisor-thumb,.dsh-advisor-tip{transition:none}}
      `
      
      /**
       * Install this part's stylesheet once for the plugin's lifetime.
       * @param ctx - Client plugin context.
       */
      function installStyles(ctx) {
        ctx.effect(() => {
          if (typeof document === 'undefined') return undefined
          const selector = `style[data-plugin-css="${STYLE_ATTR}"]`
          if (document.querySelector(selector) !== null) return undefined
          const tag = document.createElement('style')
          tag.dataset.plugin = STYLE_ATTR
          tag.dataset.pluginCss = STYLE_ATTR
          tag.textContent = CSS
          document.head.appendChild(tag)
          return () => {
            tag.remove()
          }
        }, 'advisor: hero switch styles')
      }
      
      /**
       * Keep one broken switch from blanking the New Session row.
       * @param props - React props with the wrapped subtree.
       * @returns the subtree, or nothing after a failure.
       */
      function createBoundary(React) {
        return class HeroSwitchBoundary extends React.Component {
          constructor(props) {
            super(props)
            this.state = { failed: false }
          }
      
          static getDerivedStateFromError() {
            return { failed: true }
          }
      
          componentDidCatch(error) {
            console.error('[advisor] hero switch crashed', error)
          }
      
          render() {
            return this.state.failed === true ? null : this.props.children
          }
        }
      }
      
      /**
       * Mount the advisor switch into the New Session row.
       * @param ctx - Client plugin context.
       * @param shared - Cross-part helpers supplied by `client.js`.
       */
      function mount(ctx, shared) {
        const { React, h } = shared
        const NS = shared.NS
        const fallbackT = shared.t
        const Boundary = createBoundary(React)
      
        /** The "顾问模式" switch beside the creator-mode switch. */
        function HeroSwitch(props) {
          const t = typeof props.t === 'function' ? props.t : fallbackT
          const sessionId = props.sessionId
          const [enabled, setEnabled] = React.useState(false)
          const [busy, setBusy] = React.useState(false)
          const [error, setError] = React.useState(null)
          const [tipOpen, setTipOpen] = React.useState(false)
          const tipId = `dsh-advisor-tip-${sessionId}`
      
          const load = React.useCallback(async () => {
            if (typeof sessionId !== 'string' || sessionId === '') return
            try {
              const value = await callAdvisor(ctx, 'getSelection', { sessionId })
              if (value === null || typeof value !== 'object') return
              // The switch only mirrors the mode flag: which model the session uses is the
              // advisor row's business, and a mode that is on without a model is a valid state.
              setEnabled(value.enabled === true)
            } catch {
              // The Host half may not be mounted yet; the switch stays off.
            }
          }, [sessionId])
      
          React.useEffect(() => {
            if (typeof sessionId !== 'string' || sessionId === '') return undefined
            void load()
            return undefined
          }, [load, sessionId])
      
          if (typeof sessionId !== 'string' || sessionId === '') return null
      
          const onClick = async () => {
            if (busy) return
            setBusy(true)
            setError(null)
            try {
              // The mode is the only thing this switch owns: it needs no model to turn on, and
              // turning it off leaves the chosen model where it is.
              await callAdvisor(ctx, 'setEnabled', { sessionId, enabled: !enabled })
              await load()
              // The header pill reads the same flag; it is told rather than kept polling.
              if (shared.advisorState !== undefined) shared.advisorState.publish(sessionId)
            } catch (failure) {
              console.error('[advisor] switch failed', failure)
              setError(t('hero.switchFailed'))
            }
            setBusy(false)
          }
      
          return h('div', { className: 'dsh-advisor-inline' },
            error === null ? null : h('span', { className: 'dsh-advisor-error', role: 'alert' }, error),
            h('button', {
              type: 'button',
              role: 'switch',
              className: 'dsh-advisor-switch',
              'aria-checked': enabled,
              'aria-label': t('hero.switch'),
              title: t('hero.switchHint'),
              disabled: busy,
              onClick,
            },
              h('span', { className: 'dsh-advisor-track', 'data-on': enabled ? 'true' : 'false' },
                h('span', { className: 'dsh-advisor-thumb' })),
              h('span', { className: 'dsh-advisor-switch-text' }, t('hero.switch'))),
            h('button', {
              type: 'button',
              className: 'dsh-advisor-info',
              'aria-label': t('hero.hint'),
              'aria-describedby': tipId,
              onClick: () => setTipOpen((open) => !open),
            },
              h('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' },
                h('circle', {
                  cx: 8, cy: 8, r: 6.25, fill: 'none', stroke: 'currentColor', strokeWidth: 1.25,
                }),
                h('circle', { cx: 8, cy: 4.9, r: 0.85, fill: 'currentColor' }),
                h('path', {
                  d: 'M8 7.1v4.2', fill: 'none', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round',
                })),
              h('span', {
                className: 'dsh-advisor-tip',
                id: tipId,
                role: 'tooltip',
                'data-open': tipOpen ? 'true' : 'false',
              }, t('hero.hint'))))
        }
      
        installStyles(ctx)
      
        ctx.slots.inject(SLOT, () => {
          try {
            return ctx.slots.register({
              name: SLOT,
              id: 'advisor-switch',
              order: 10,
              locale: NS,
            }, (props) => h(Boundary, null, h(HeroSwitch, props)))
          } catch (failure) {
            console.error('[advisor] hero switch registration failed', failure)
            return () => {}
          }
        })
      }

      return { locale, mount }
    })()

    /** One Client part, kept in its own scope so its helpers stay private. */
    const headerBadge = (() => {
      /**
       * The Advisor pill beside a Session's mode label.
       *
       * One entry in `conversation.session.header.actions`, ordered one step after the
       * agent-preset label so it reads as that label's right-hand neighbour rather than a
       * separate action. It is status, not a control: the header reports what a Session runs,
       * the switch that writes the flag lives on the New Session row, and a second switch here
       * would give the mode two writers.
       *
       * The pill borrows the preset label's height, tokens and row-width breakpoint, because
       * both are passive chrome in a row the title also needs.
       */

      /** Copy owned by this part; `client.js` merges every part's dictionary. */
      const locale = {
        zh: {
          'header.badge': '顾问',
          'header.badgeHint': '顾问模式已开启；点开查看审阅记录',
          'header.badgeWorking': '顾问正在审阅当前工作',
          'header.badgeNew': '有新的审阅记录',
          'panel.title': '顾问',
          'panel.state.idle': '已开启',
          'panel.state.reviewing': '正在审阅',
          'panel.state.consulting': '正在咨询',
          'panel.status.reviewing': '正在审阅（{kind}）· 已 {elapsed}',
          'panel.status.consulting': '正在咨询 · 已 {elapsed}',
          'panel.trigger': '触发方式',
          'panel.model': '顾问模型',
          'panel.model.none': '本会话未选择顾问模型，暂不会发起审阅',
          'panel.recent': '最近审阅',
          'panel.empty': '本会话还没有审阅记录',
          'panel.kind.tool': '按需咨询',
          'time.now': '刚刚',
          'time.seconds': '{n} 秒',
          'time.minutes': '{n} 分钟',
          'time.hours': '{n} 小时',
          'time.days': '{n} 天',
          'time.ago': '{time}前',
        },
        en: {
          'header.badge': 'Advisor',
          'header.badgeHint': 'Advisor mode is on; open to see its reviews',
          'header.badgeWorking': 'The advisor is reviewing the work in progress',
          'header.badgeNew': 'New review',
          'panel.title': 'Advisor',
          'panel.state.idle': 'On',
          'panel.state.reviewing': 'Reviewing',
          'panel.state.consulting': 'Consulting',
          'panel.status.reviewing': 'Reviewing ({kind}) · {elapsed} elapsed',
          'panel.status.consulting': 'Consulting · {elapsed} elapsed',
          'panel.trigger': 'Trigger',
          'panel.model': 'Advisor model',
          'panel.model.none': 'No advisor model is selected, so no review will start',
          'panel.recent': 'Recent reviews',
          'panel.empty': 'No reviews yet in this session',
          'panel.kind.tool': 'On request',
          'time.now': 'just now',
          'time.seconds': '{n}s',
          'time.minutes': '{n} min',
          'time.hours': '{n} h',
          'time.days': '{n} d',
          'time.ago': '{time} ago',
        },
      }

      const SLOT = 'conversation.session.header.actions'
      const ENTRY_ID = 'advisor-badge'

      /**
       * One step after the agent-preset label. The row sorts ascending, the label takes `-10`,
       * and the shipped actions take `0` and above, so `-9` lands directly to its right.
       */
      const ORDER = -9
      const STYLE_ATTR = 'dsh-advisor-header-badge'

      const CSS = `
      .dsh-advisor-badge{position:relative;box-sizing:border-box;display:inline-flex;align-items:center;gap:4px;flex:none;height:22px;max-width:180px;padding:0 8px 0 6px;border:0;border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-fill-tsp-secondary);color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;line-height:22px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
      .dsh-advisor-badge svg{display:block;flex:none;color:var(--dsw-alias-brand-primary)}
      @media (hover:hover){.dsh-advisor-badge:hover{color:var(--dsw-alias-label-primary)}}
      .dsh-advisor-badge:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:2px}
      .dsh-advisor-badge[data-busy="true"] svg{animation:dsh-advisor-breathe 2s ease-in-out infinite}
      @keyframes dsh-advisor-breathe{0%,100%{opacity:.4}50%{opacity:1}}
      @media (prefers-reduced-motion:reduce){.dsh-advisor-badge[data-busy="true"] svg{animation:none}}
      .dsh-advisor-badge-dot{position:absolute;top:2px;right:2px;width:4px;height:4px;border-radius:50%;background:var(--dsw-alias-state-business-primary)}
      .dsh-advisor-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
      @container (max-width:540px){.dsh-advisor-badge{display:none}}
      .dsh-advisor-panel{position:fixed;z-index:60;box-sizing:border-box;display:flex;flex-direction:column;gap:10px;width:min(380px,calc(100vw - 24px));max-height:min(60vh,520px);overflow:auto;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);box-shadow:0 8px 24px var(--dsw-alias-bg-mask-1);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:18px}
      .dsh-advisor-panel-head{display:flex;align-items:center;gap:8px}
      .dsh-advisor-panel-title{font-size:13px;font-weight:600;line-height:20px}
      .dsh-advisor-panel-chip{flex:none;margin-left:auto;padding:0 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-xs);color:var(--dsw-alias-label-caption);font-size:12px;line-height:16px}
      .dsh-advisor-panel-chip[data-busy="true"]{border-color:currentColor;color:var(--dsw-alias-state-business-primary)}
      .dsh-advisor-panel-status{display:flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
      .dsh-advisor-panel-led{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-business-primary)}
      .dsh-advisor-panel-facts{display:flex;flex-direction:column;gap:4px;margin:0;font-size:12px;line-height:18px}
      .dsh-advisor-panel-fact{display:flex;align-items:baseline;gap:12px}
      .dsh-advisor-panel-fact-label{flex:none;color:var(--dsw-alias-label-caption)}
      .dsh-advisor-panel-fact-value{flex:1 1 auto;min-width:0;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right;color:var(--dsw-alias-label-secondary)}
      .dsh-advisor-panel-section{display:flex;flex-direction:column;gap:6px;padding-top:10px;border-top:.5px solid var(--dsw-alias-border-l2)}
      .dsh-advisor-panel-section-title{color:var(--dsw-alias-label-caption);font-size:12px;line-height:18px}
      .dsh-advisor-panel-item{display:flex;flex-direction:column;gap:2px;width:100%;box-sizing:border-box;padding:6px 8px;border:0;border-radius:var(--dsw-radius-xs);background:0 0;color:inherit;font:inherit;text-align:left;cursor:pointer}
      @media (hover:hover){.dsh-advisor-panel-item:hover{background:var(--dsw-alias-fill-tsp-secondary)}}
      .dsh-advisor-panel-item:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:1px}
      .dsh-advisor-panel-item-line{display:flex;align-items:center;gap:8px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-caption)}
      .dsh-advisor-panel-item-outcome{flex:none;margin-left:auto;color:var(--dsw-alias-label-secondary)}
      .dsh-advisor-panel-item-outcome[data-advice="true"]{color:var(--dsw-alias-state-business-primary)}
      .dsh-advisor-panel-item-outcome[data-failed="true"]{color:var(--dsw-alias-state-error-primary)}
      .dsh-advisor-panel-item-preview{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:16px}
      .dsh-advisor-panel-item-body{margin:4px 0 0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere}
      .dsh-advisor-panel-empty{color:var(--dsw-alias-label-caption);font-size:12px;line-height:18px}
      `

      /**
       * Install this part's stylesheet once for the plugin's lifetime.
       * @param ctx - Client plugin context.
       */
      function installStyles(ctx) {
        ctx.effect(() => {
          if (typeof document === 'undefined') return undefined
          const selector = `style[data-plugin-css="${STYLE_ATTR}"]`
          if (document.querySelector(selector) !== null) return undefined
          const tag = document.createElement('style')
          tag.dataset.plugin = STYLE_ATTR
          tag.dataset.pluginCss = STYLE_ATTR
          tag.textContent = CSS
          document.head.appendChild(tag)
          return () => {
            tag.remove()
          }
        }, 'advisor: header badge styles')
      }

      /**
       * Mount the Advisor pill, and the panel it opens, into the Session header's action row.
       *
       * The pill reports state: whether the mode is on and whether a consultation is running
       * right now. Opening it shows what the advisor is doing, which model does it, how it is
       * triggered, and what it has said. The trigger itself stays where it was: the New Session
       * row and Settings own that write, and the panel only reads.
       * @param ctx - Client plugin context.
       * @param shared - Cross-part helpers supplied by `client.js`.
       */
      function mount(ctx, shared) {
        const { React, h } = shared
        const fallbackT = shared.t
        const advisorState = shared.advisorState
        const NS = shared.NS
        /**
         * The review feed the review rows keep. It is filled by that part when it mounts, which
         * happens before anyone opens this panel; until then it answers with nothing.
         */
        const feed = shared.reviews
        /** Portal into `document.body`: the header clips overflow, so the panel cannot live inside it. */
        const portal = shared.portal
        /** How often the header asks what the advisor is doing while work is in progress. */
        const POLL_MS = 2500
        /** Misses in a row after which the runs are forgotten, so an idle Session stops asking. */
        const FAILURES_BEFORE_IDLE = 3
        /** How many reviews the panel lists, newest first. */
        const PANEL_ROWS = 5
        const modelNames = createModelNames(ctx)
        const useLayoutEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect
        /** The panel previews an advice line; the shared helper keeps the cut in one place. */
        const previewOf = (text) => shared.preview(text, 60)

        /**
         * Read one run out of an untrusted activity answer.
         * @param value - candidate run.
         * @returns the run, or null when the answer carries none this build understands.
         */
        function readRun(value) {
          if (value === null || typeof value !== 'object') return null
          if (!Number.isFinite(value.startedAt)) return null
          const kind = value.kind === 'final' || value.kind === 'tool' ? value.kind : 'mid'
          return { kind, startedAt: value.startedAt }
        }

        /**
         * Read a whole activity answer.
         * @param value - the unwrapped Remote value.
         * @returns the runs in progress and where the review list ends.
         */
        function readActivity(value) {
          if (value === null || typeof value !== 'object') {
            return { reviewing: null, consulting: null, pending: false, lastReviewAt: null }
          }
          return {
            reviewing: readRun(value.reviewing),
            consulting: readRun(value.consulting),
            // Work the Host has accepted but not started: a pre-delivery review queued behind a
            // periodic one. Without it the Session looks idle in the gap before it starts.
            pending: value.pending === true,
            lastReviewAt: Number.isFinite(value.lastReviewAt) ? value.lastReviewAt : null,
          }
        }

        /**
         * Whether two activity readings say the same thing.
         * @param left - one reading.
         * @param right - the other.
         * @returns true when nothing moved, so the caller can skip a render.
         */
        function sameActivity(left, right) {
          const same = (one, other) => one === null
            ? other === null
            : other !== null && one.kind === other.kind && one.startedAt === other.startedAt
          return same(left.reviewing, right.reviewing)
            && same(left.consulting, right.consulting)
            && left.pending === right.pending
            && left.lastReviewAt === right.lastReviewAt
        }

        /**
         * How long a run has been going, as the panel states it.
         * @param t - translator of this entry.
         * @param startedAt - the instant the run began.
         * @returns the duration label.
         */
        function elapsedLabel(t, startedAt) {
          const seconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000))
          if (seconds < 60) return t('time.seconds', { n: seconds })
          const minutes = Math.floor(seconds / 60)
          if (minutes < 60) return t('time.minutes', { n: minutes })
          return t('time.hours', { n: Math.floor(minutes / 60) })
        }

        /**
         * When a review landed, as the panel states it.
         * @param t - translator of this entry.
         * @param at - the review's instant.
         * @returns the relative label.
         */
        function agoLabel(t, at) {
          const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
          if (seconds < 60) return t('time.now')
          const minutes = Math.floor(seconds / 60)
          if (minutes < 60) return t('time.ago', { time: t('time.minutes', { n: minutes }) })
          const hours = Math.floor(minutes / 60)
          if (hours < 24) return t('time.ago', { time: t('time.hours', { n: hours }) })
          return t('time.ago', { time: t('time.days', { n: Math.floor(hours / 24) }) })
        }

        /**
         * Which kind of consultation one record is.
         * @param t - translator of this entry.
         * @param kind - `mid`, `final`, or `tool`.
         * @returns the kind label.
         */
        function kindLabel(t, kind) {
          if (kind === 'tool') return t('panel.kind.tool')
          return t(kind === 'final' ? 'review.final' : 'review.mid')
        }

        /**
         * Put the panel under its pill and keep it inside the viewport.
         *
         * The header clips overflow, so the panel is portalled and placed against the pill's own
         * box instead of the flow it came from.
         * @param node - the portalled panel.
         * @param anchor - the pill it belongs to.
         */
        function placePanel(node, anchor) {
          if (node === null || anchor === null || typeof window === 'undefined') return
          const rect = anchor.getBoundingClientRect()
          const gap = 6
          const margin = 8
          const width = node.offsetWidth
          const height = node.offsetHeight
          const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin))
          const below = rect.bottom + gap
          const above = rect.top - height - gap
          const top = below + height > window.innerHeight - margin ? Math.max(margin, above) : below
          node.style.left = Math.round(left) + 'px'
          node.style.top = Math.round(top) + 'px'
        }

        /**
         * The model directory, read once for the model name the panel shows.
         * @param scope - Client plugin context.
         * @returns the peek/load pair.
         */
        function createModelNames(scope) {
          let value
          let inflight
          return {
            load() {
              if (value !== undefined) return Promise.resolve(value)
              if (inflight !== undefined) return inflight
              let models
              try {
                // The model directory is a child namespace of `remote`; the property form is
                // refused for a plugin that did not inject it, so the service key is read instead.
                // DSH 0.3.0 moved the directory from `session.modelCatalog()` to `models.catalog()`.
                models = scope.get('remote.models')
              } catch {
                models = undefined
              }
              if (models === undefined || models === null || typeof models.catalog !== 'function') {
                return Promise.resolve(undefined)
              }
              const operation = Promise.resolve()
                .then(() => models.catalog())
                .then((response) => {
                  if (response === undefined || response === null || response.ok !== true) return undefined
                  const next = response.value
                  if (next === undefined || next === null || !Array.isArray(next.groups)) return undefined
                  value = next
                  return next
                })
                .catch(() => undefined)
                .finally(() => {
                  if (inflight === operation) inflight = undefined
                })
              inflight = operation
              return operation
            },
          }
        }

        /**
         * The selected model's display name, from the directory when it has one.
         * @param catalog - the model directory, when it was read.
         * @param selection - the advisor selection.
         * @returns the name, or undefined to fall back to the model id.
         */
        function modelLabelOf(catalog, selection) {
          if (selection === null || selection === undefined) return undefined
          const groups = catalog === undefined || catalog === null ? undefined : catalog.groups
          if (!Array.isArray(groups)) return undefined
          for (const group of groups) {
            if (group === undefined || group === null || group.id !== selection.provider) continue
            const models = Array.isArray(group.models) ? group.models : []
            for (const entry of models) {
              if (entry === undefined || entry === null || entry.id !== selection.model) continue
              return typeof entry.name === 'string' && entry.name !== '' ? entry.name : entry.id
            }
          }
          return undefined
        }

        /**
         * The Session's running signal, as a hook.
         *
         * Every Session-scoped slot entry receives the selector over its own Session. Without it
         * the pill simply never polls: reviews only happen while the Session works, so there is
         * nothing to ask about otherwise.
         * @param props - the entry's props.
         * @returns whether the Session is working.
         */
        function useRunningStatus(props) {
          const useSession = props.useSession
          if (typeof useSession !== 'function') return false
          return useSession((snapshot) => snapshot !== undefined && snapshot !== null && snapshot.running === true)
        }

        /** The pill itself, rendered only while this Session's advisor mode is on. */
        function HeaderBadge(props) {
          const t = typeof props.t === 'function' ? props.t : fallbackT
          const sessionId = props.sessionId
          const [enabled, setEnabled] = React.useState(false)
          /** The panel's id, so the trigger can point at what it opens. */
          const panelId = 'dsh-advisor-panel-' + (typeof sessionId === 'string' ? sessionId : 'session')
          const [mode, setMode] = React.useState(undefined)
          const [selection, setSelection] = React.useState(undefined)
          const [catalog, setCatalog] = React.useState(undefined)
          const [activity, setActivity] = React.useState(null)
          const [reviews, setReviews] = React.useState(() => feed.of(sessionId))
          const [open, setOpen] = React.useState(false)
          const [hasNew, setHasNew] = React.useState(false)
          const [expandedKey, setExpandedKey] = React.useState(null)
          const activityRef = React.useRef(null)
          const openRef = React.useRef(false)
          /** The newest review instant already accounted for; the first reading only primes it. */
          const primedRef = React.useRef(false)
          const seenRef = React.useRef(null)
          /** Activity reads that failed in a row, so a silent Host cannot hold the timer open. */
          const failuresRef = React.useRef(0)
          const badgeRef = React.useRef(null)
          const panelRef = React.useRef(null)
          const running = useRunningStatus(props)

          React.useEffect(() => {
            openRef.current = open
          }, [open])

          const load = React.useCallback(async () => {
            if (typeof sessionId !== 'string' || sessionId === '') return
            try {
              const value = await callAdvisor(ctx, 'getSelection', { sessionId })
              if (value === null || typeof value !== 'object') return
              // The flag alone decides the pill. A Session whose mode is on but that has no
              // advisor model yet is a valid state - the Host may still resolve the default -
              // and the panel, not the pill, is where that difference is explained.
              setEnabled(value.enabled === true)
              setMode(value.mode === 'proactive' ? 'proactive' : value.mode === 'tool' ? 'tool' : undefined)
              setSelection(value.selection === null || typeof value.selection !== 'object' ? null : value.selection)
            } catch {
              // The Host half may not be mounted yet; the pill stays away until it is.
            }
          }, [sessionId])

          React.useEffect(() => {
            void load()
            // The switch that writes this flag is another part of this same plugin, so the two
            // stay in step through a client-local signal instead of a Host round trip.
            if (advisorState === undefined || typeof advisorState.subscribe !== 'function') return undefined
            return advisorState.subscribe((changed) => {
              if (typeof changed === 'string' && changed !== sessionId) return
              void load()
            })
          }, [load, sessionId])

          /** Take one activity answer: publish it, and follow a review that just landed. */
          const applyActivity = React.useCallback((value) => {
            failuresRef.current = 0
            const next = readActivity(value)
            const previous = activityRef.current
            if (previous === null || !sameActivity(previous, next)) {
              activityRef.current = next
              setActivity(next)
            }
            const stamp = next.lastReviewAt
            // The first reading only says where the list currently ends; it must not read as a
            // review that arrived while the page was opening. A Session with no reviews primes
            // with null, so the first review it ever gets still counts as new.
            if (!primedRef.current) {
              primedRef.current = true
              seenRef.current = stamp
              return
            }
            if (stamp === null || seenRef.current === stamp) return
            seenRef.current = stamp
            void feed.refresh(sessionId, true)
            if (!openRef.current) setHasNew(true)
          }, [sessionId])

          const reviewing = activity === null ? null : activity.reviewing
          const consulting = activity === null ? null : activity.consulting
          const busy = reviewing !== null || consulting !== null

          const pending = activity === null ? false : activity.pending

          // Ask while anything can still change: the Session is working, a call is out, or the
          // Host has accepted work it has not started yet. Idle and quiet means zero requests.
          React.useEffect(() => {
            if (!enabled || typeof sessionId !== 'string' || sessionId === '') return undefined
            if (!running && !busy && !pending) return undefined
            let cancelled = false
            const read = () => {
              Promise.resolve()
                .then(() => callAdvisor(ctx, 'getActivity', { sessionId }))
                .then((value) => {
                  if (!cancelled) applyActivity(value)
                })
                .catch(() => {
                  if (cancelled) return
                  // A Host that stopped answering must not hold this timer open: after a few
                  // misses the runs are forgotten, and an idle Session stops asking.
                  failuresRef.current += 1
                  if (failuresRef.current < FAILURES_BEFORE_IDLE) return
                  activityRef.current = null
                  setActivity(null)
                })
            }
            read()
            const timer = setInterval(read, POLL_MS)
            return () => {
              cancelled = true
              clearInterval(timer)
            }
          }, [enabled, running, busy, pending, sessionId, applyActivity])

          /**
           * A second-scale clock for the open panel.
           *
           * The elapsed label is a render value, and an activity reading that has not moved
           * produces none: without this the panel would freeze at "已 3 秒" while a review runs.
           */
          const [, setClock] = React.useState(0)
          React.useEffect(() => {
            if (!open || !busy) return undefined
            const timer = setInterval(() => setClock((value) => value + 1), 1000)
            return () => clearInterval(timer)
          }, [open, busy])

          // The panel lists reviews: follow the Session's feed while it is open.
          React.useEffect(() => {
            if (!open) return undefined
            setReviews(feed.of(sessionId))
            const stop = feed.subscribe(sessionId, () => setReviews(feed.of(sessionId)))
            void feed.refresh(sessionId, false)
            return stop
          }, [open, sessionId])

          // Placement, dismissal, and the Escape key belong to the open panel.
          useLayoutEffect(() => {
            if (!open) return undefined
            const place = () => placePanel(panelRef.current, badgeRef.current)
            place()
            // A dialog takes the focus: it is portalled to the end of the body, so a keyboard
            // user would otherwise tab through the whole page to reach it.
            if (panelRef.current !== null && typeof panelRef.current.focus === 'function') {
              panelRef.current.focus({ preventScroll: true })
            }
            const onKeyDown = (event) => {
              if (event.key !== 'Escape') return
              // Escape is also the host's "cancel this Turn" key. Only take it while the panel or
              // its trigger holds the focus.
              const active = document.activeElement
              const holds = (node) => node !== null && node !== undefined && node.contains(active)
              if (!holds(panelRef.current) && !holds(badgeRef.current)) return
              setOpen(false)
            }
            const onPointerDown = (event) => {
              const target = event.target
              if (panelRef.current !== null && panelRef.current.contains(target)) return
              if (badgeRef.current !== null && badgeRef.current.contains(target)) return
              setOpen(false)
            }
            window.addEventListener('resize', place)
            window.addEventListener('scroll', place, true)
            document.addEventListener('keydown', onKeyDown)
            document.addEventListener('pointerdown', onPointerDown, true)
            return () => {
              window.removeEventListener('resize', place)
              window.removeEventListener('scroll', place, true)
              document.removeEventListener('keydown', onKeyDown)
              document.removeEventListener('pointerdown', onPointerDown, true)
              // The focus goes back where it came from, so the header keeps its place.
              if (badgeRef.current !== null && typeof badgeRef.current.focus === 'function') {
                badgeRef.current.focus({ preventScroll: true })
              }
            }
          }, [open])

          if (typeof sessionId !== 'string' || sessionId === '') return null
          if (!enabled) return null

          /** Open the panel, or close it: opening is also the moment to re-read what is shown. */
          const toggle = () => {
            if (open) {
              setOpen(false)
              return
            }
            setOpen(true)
            setHasNew(false)
            setExpandedKey(null)
            void feed.refresh(sessionId, true)
            void modelNames.load().then((value) => {
              if (value !== undefined) setCatalog(value)
            })
          }

          const badge = h('button', {
            type: 'button',
            ref: badgeRef,
            className: 'dsh-advisor-badge',
            'data-busy': busy ? 'true' : 'false',
            title: busy ? t('header.badgeWorking') : t('header.badgeHint'),
            'aria-haspopup': 'dialog',
            'aria-expanded': open ? 'true' : 'false',
            'aria-controls': panelId,
            onClick: toggle,
          },
            // A speech bubble holding a spark: a second voice with something to add. Drawn from
            // the same 16-unit grid and 1.2 stroke the header's own icons use, so it reads as
            // chrome at 14px.
            h('svg', {
              viewBox: '0 0 16 16',
              width: 14,
              height: 14,
              'aria-hidden': 'true',
              focusable: 'false',
              fill: 'none',
            },
              h('path', {
                d: 'M3.1 2.6h9.8a1.5 1.5 0 0 1 1.5 1.5v5a1.5 1.5 0 0 1-1.5 1.5H6.6L5.2 12.5 3.8 10.6H3.1a1.5 1.5 0 0 1-1.5-1.5v-5a1.5 1.5 0 0 1 1.5-1.5Z',
                stroke: 'currentColor',
                strokeWidth: 1.2,
                strokeLinejoin: 'round',
              }),
              h('path', {
                d: 'M8 4.4 8.78 5.72 10.1 6.5 8.78 7.28 8 8.6 7.22 7.28 5.9 6.5 7.22 5.72Z',
                fill: 'currentColor',
              })),
            h('span', null, t('header.badge')),
            hasNew ? h('span', { className: 'dsh-advisor-badge-dot', 'aria-hidden': 'true' }) : null,
            // Always mounted: a live region only announces text that arrives after it exists.
            h('span', { className: 'dsh-advisor-sr', 'aria-live': 'polite' },
              hasNew ? t('header.badgeNew') : ''))

          if (!open) return badge

          const modelText = selection === undefined
            ? ''
            : selection === null
              ? t('panel.model.none')
              : modelLabelOf(catalog, selection) ?? selection.model
          const status = busy
            ? h('div', { className: 'dsh-advisor-panel-status' },
              h('span', { className: 'dsh-advisor-panel-led', 'aria-hidden': 'true' }),
              h('span', null, reviewing !== null
                ? t('panel.status.reviewing', {
                  kind: kindLabel(t, reviewing.kind),
                  elapsed: elapsedLabel(t, reviewing.startedAt),
                })
                : t('panel.status.consulting', { elapsed: elapsedLabel(t, consulting.startedAt) })))
            : null
          // Oldest first while mapping, so the key carries the record's own position, then
          // reversed for display: the newest review sits at the top.
          const rows = reviews.slice(-PANEL_ROWS)
          const items = rows.map((review, index) => {
            const key = String(review.at ?? 'review') + '-' + review.kind + '-' + index
            const outcomeKey = feed.outcomeKey(review.outcome)
            const outcomeText = outcomeKey === undefined ? '' : t(outcomeKey)
            const advanced = expandedKey === key
            const preview = advanced ? '' : previewOf(review.text)
            const toggleItem = () => setExpandedKey(advanced ? null : key)
            // A div, not a button: the open item holds a <pre>, which a button may not contain.
            return h('div', {
              key,
              className: 'dsh-advisor-panel-item',
              role: 'button',
              tabIndex: 0,
              'aria-expanded': advanced ? 'true' : 'false',
              onClick: toggleItem,
              onKeyDown: (event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return
                event.preventDefault()
                toggleItem()
              },
            },
              h('span', { className: 'dsh-advisor-panel-item-line' },
                h('span', null, review.at === undefined
                  ? kindLabel(t, review.kind)
                  : agoLabel(t, review.at) + ' · ' + kindLabel(t, review.kind)),
                outcomeText === '' ? null : h('span', {
                  className: 'dsh-advisor-panel-item-outcome',
                  'data-advice': review.outcome === 'advice' || review.outcome === 'truncated' ? 'true' : 'false',
                  'data-failed': review.failed ? 'true' : 'false',
                }, outcomeText)),
              preview === '' ? null : h('span', { className: 'dsh-advisor-panel-item-preview' }, preview),
              advanced
                ? h('pre', { className: 'dsh-advisor-panel-item-body' },
                  review.text.trim() === '' ? t('review.empty') : review.text)
                : null)
          }).reverse()

          const panel = h('div', {
            className: 'dsh-advisor-panel',
            id: panelId,
            role: 'dialog',
            'aria-label': t('panel.title'),
            tabIndex: -1,
            ref: panelRef,
          },
            h('div', { className: 'dsh-advisor-panel-head' },
              h('span', { className: 'dsh-advisor-panel-title' }, t('panel.title')),
              h('span', { className: 'dsh-advisor-panel-chip', 'data-busy': busy ? 'true' : 'false' },
                busy
                  ? (reviewing !== null ? t('panel.state.reviewing') : t('panel.state.consulting'))
                  : t('panel.state.idle'))),
            status,
            h('div', { className: 'dsh-advisor-panel-facts' },
              mode === undefined
                ? null
                : h('div', { className: 'dsh-advisor-panel-fact' },
                  h('span', { className: 'dsh-advisor-panel-fact-label' }, t('panel.trigger')),
                  h('span', { className: 'dsh-advisor-panel-fact-value' },
                    t(mode === 'proactive' ? 'settings.mode.proactive' : 'settings.mode.tool'))),
              h('div', { className: 'dsh-advisor-panel-fact' },
                h('span', { className: 'dsh-advisor-panel-fact-label' }, t('panel.model')),
                h('span', { className: 'dsh-advisor-panel-fact-value' }, modelText))),
            h('div', { className: 'dsh-advisor-panel-section' },
              h('span', { className: 'dsh-advisor-panel-section-title' }, t('panel.recent')),
              items.length === 0
                ? h('span', { className: 'dsh-advisor-panel-empty' }, t('panel.empty'))
                : items))

          return h(React.Fragment, null,
            badge,
            portal === null ? panel : portal(panel, document.body))
        }

        installStyles(ctx)

        ctx.slots.inject(SLOT, () => {
          try {
            return ctx.slots.register({
              name: SLOT,
              id: ENTRY_ID,
              order: ORDER,
              locale: NS,
            }, (props) => h(HeaderBadge, props))
          } catch (failure) {
            console.error('[advisor] header badge registration failed', failure)
            return () => {}
          }
        })
      }

      return { locale, mount }
    })()

    /** One Client part, kept in its own scope so its helpers stay private. */
    const advisorCallRow = (() => {
      /**
       * 按需咨询在对话流里的那一行。
       *
       * 宿主把 `tool.call.toolview` 按工具名分发，没有登记名字的调用落到通用行；通用行与别的
       * 工具同形，扫视时看不出哪一行是顾问。这里只换这一种调用的呈现：行高、字号、行内节奏
       * 沿用宿主工具行，换上顾问自己的图标与标题，展开仍是建议全文。不新增行，也不动别的行。
       */

      /** Copy owned by this part; `client.js` merges every part's dictionary. */
      const locale = {
        zh: {
          'call.title': '顾问咨询',
          'call.running': '正在咨询',
          'call.failed': '没有得出结论',
          'call.empty': '这次咨询没有返回内容',
        },
        en: {
          'call.title': 'Advisor consultation',
          'call.running': 'Consulting',
          'call.failed': 'No conclusion',
          'call.empty': 'This consultation returned nothing',
        },
      }

      const SLOT = 'tool.call.toolview'
      /** The wire Tool name this view is keyed by. */
      const KEY = 'advisor'
      const STYLE_ATTR = 'dsh-advisor-call-row'

      const CSS = `
      .dsh-advisor-call{display:flex;flex-direction:column;min-width:0}
      .dsh-advisor-call-row{box-sizing:border-box;display:flex;align-items:center;gap:6px;width:100%;min-width:0;padding:0;border:0;border-radius:var(--dsw-radius-xs);background:0 0;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px));text-align:left;cursor:pointer}
      @media (hover:hover){.dsh-advisor-call-row:hover{background:var(--dsw-alias-fill-tsp-secondary)}}
      .dsh-advisor-call-row:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:2px}
      .dsh-advisor-call-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;width:16px;height:16px;color:var(--dsw-alias-brand-primary)}
      .dsh-advisor-call-row[data-running="true"] .dsh-advisor-call-icon{animation:dsh-advisor-call-breathe 2s ease-in-out infinite}
      @keyframes dsh-advisor-call-breathe{0%,100%{opacity:.4}50%{opacity:1}}
      @media (prefers-reduced-motion:reduce){.dsh-advisor-call-row[data-running="true"] .dsh-advisor-call-icon{animation:none}}
      .dsh-advisor-call-title{flex:none}
      .dsh-advisor-call-sep{flex:none;width:2px;height:2px;border-radius:1px;margin:0 2px;background:var(--dsw-alias-label-caption)}
      .dsh-advisor-call-state{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-caption)}
      .dsh-advisor-call-state[data-failed="true"]{color:var(--dsw-alias-state-error-primary)}
      .dsh-advisor-call-chevron{flex:none;display:inline-flex;align-items:center;color:var(--dsw-alias-label-caption);transition:transform .12s ease}
      .dsh-advisor-call-row[aria-expanded="true"] .dsh-advisor-call-chevron{transform:rotate(180deg)}
      .dsh-advisor-call-body{margin:0 0 6px 22px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(20px + var(--dsh-content-font-delta,0px));white-space:pre-wrap;overflow-wrap:anywhere}
      `

      /**
       * Install this part's stylesheet once for the plugin's lifetime.
       * @param ctx - Client plugin context.
       */
      function installStyles(ctx) {
        ctx.effect(() => {
          if (typeof document === 'undefined') return undefined
          const selector = `style[data-plugin-css="${STYLE_ATTR}"]`
          if (document.querySelector(selector) !== null) return undefined
          const tag = document.createElement('style')
          tag.dataset.plugin = STYLE_ATTR
          tag.dataset.pluginCss = STYLE_ATTR
          tag.textContent = CSS
          document.head.appendChild(tag)
          return () => {
            tag.remove()
          }
        }, 'advisor: advisor call styles')
      }

      /**
       * The advice a settled call returned.
       * @param block - the settled result node.
       * @returns its text, empty when the result carries none.
       */
      function adviceText(block) {
        const content = block === null || block === undefined ? undefined : block.content
        if (!Array.isArray(content)) return ''
        const parts = []
        for (const entry of content) {
          if (entry === null || typeof entry !== 'object') continue
          if (entry.type !== 'text') continue
          if (typeof entry.text === 'string') parts.push(entry.text)
        }
        return parts.join('\n').trim()
      }

      /**
       * Mount the advisor consultation row into the Tool view slot.
       * @param ctx - Client plugin context.
       * @param shared - Cross-part helpers supplied by `client.js`.
       */
      function mount(ctx, shared) {
        const { React, h } = shared
        const fallbackT = shared.t
        const NS = shared.NS
        /** The collapsed row shows one line of the advice; the shared helper cuts it. */
        const previewOf = (text) => shared.preview(text, 80)

        /** One advisor consultation, as the conversation flow renders it. */
        function AdvisorCallRow(props) {
          const t = typeof props.t === 'function' ? props.t : fallbackT
          const block = props.block
          const disclosure = typeof props.useDisclosure === 'function'
            ? props.useDisclosure()
            : { expanded: false, toggle: () => {} }
          // The stage rides on the props, not on the block: `phase: 'result'` is the only one
          // whose block is a settled result with content.
          const phase = props.phase
          const running = phase !== 'result'
          const failed = phase === 'result' && block.isError === true
          const advice = phase === 'result' ? adviceText(block) : ''
          const open = disclosure.expanded && advice !== ''
          const stateText = failed
            ? t('call.failed')
            : advice === ''
              ? (running ? t('call.running') : t('call.empty'))
              : previewOf(advice)
          return h('div', { className: 'dsh-advisor-call' },
            h('button', {
              type: 'button',
              className: 'dsh-advisor-call-row',
              'aria-expanded': advice === '' ? undefined : (open ? 'true' : 'false'),
              'data-running': running ? 'true' : 'false',
              onClick: () => {
                // Nothing to show until the call settles; until then the row is a status line.
                if (advice !== '') disclosure.toggle()
              },
            },
              // The pill's glyph, so the flow and the header read as the same voice.
              h('span', { className: 'dsh-advisor-call-icon', 'aria-hidden': 'true' },
                h('svg', {
                  viewBox: '0 0 16 16',
                  width: 14,
                  height: 14,
                  focusable: 'false',
                  fill: 'none',
                },
                  h('path', {
                    d: 'M3.1 2.6h9.8a1.5 1.5 0 0 1 1.5 1.5v5a1.5 1.5 0 0 1-1.5 1.5H6.6L5.2 12.5 3.8 10.6H3.1a1.5 1.5 0 0 1-1.5-1.5v-5a1.5 1.5 0 0 1 1.5-1.5Z',
                    stroke: 'currentColor',
                    strokeWidth: 1.2,
                    strokeLinejoin: 'round',
                  }),
                  h('path', {
                    d: 'M8 4.4 8.78 5.72 10.1 6.5 8.78 7.28 8 8.6 7.22 7.28 5.9 6.5 7.22 5.72Z',
                    fill: 'currentColor',
                  }))),
              h('span', { className: 'dsh-advisor-call-title' }, t('call.title')),
              // Expanded, the body below already opens with this line; the row keeps its title
              // and the chevron instead of repeating itself.
              open ? null : h('span', { className: 'dsh-advisor-call-sep', 'aria-hidden': 'true' }),
              open ? null : h('span', {
                className: 'dsh-advisor-call-state',
                'data-failed': failed ? 'true' : 'false',
              }, stateText),
              advice === '' ? null : h('span', { className: 'dsh-advisor-call-chevron', 'aria-hidden': 'true' },
                h('svg', { viewBox: '0 0 10 10', width: 10, height: 10, fill: 'none' },
                  h('path', {
                    d: 'M2.5 4 5 6.5 7.5 4',
                    stroke: 'currentColor',
                    strokeWidth: 1.2,
                    strokeLinecap: 'round',
                    strokeLinejoin: 'round',
                  })))),
            open ? h('pre', { className: 'dsh-advisor-call-body' }, advice) : null)
        }

        try {
          installStyles(ctx)
        } catch (failure) {
          console.error('[advisor] advisor call styles failed', failure)
        }

        ctx.slots.inject(SLOT, () => {
          try {
            return ctx.slots.register({
              name: SLOT,
              key: KEY,
              locale: NS,
            }, (props) => h(AdvisorCallRow, props))
          } catch (failure) {
            console.error('[advisor] advisor call row registration failed', failure)
            return () => {}
          }
        })
      }

      return { locale, mount }
    })()

    /** One Client part, kept in its own scope so its helpers stay private. */
    const reviewRow = (() => {
      /**
       * Advisor reviews under the conversation flow.
       *
       * One `conversation.chat.turnTail` entry per completed Turn, showing the
       * reviews that Turn received. Collapsed, a review names itself and previews
       * its advice; expanded, it shows the advice in full. The advice never appears
       * anywhere else in the conversation, so this entry is the only place it can
       * be read.
       *
       * The Host keeps the reviews and hands them over through the `advisor` Remote,
       * so nothing is written into the Session: this part reads, it never records.
       */

      /** Copy owned by this part; `client.js` merges every part's dictionary. */
      const locale = {
        zh: {
          'review.title': '顾问审阅',
          'review.mid': '中途审阅',
          'review.final': '交付前审阅',
          'review.outcome.advice': '有建议',
          'review.outcome.truncated': '建议已截断',
          'review.outcome.no_concerns': '无异议',
          'review.outcome.timed_out': '审阅超时',
          'review.outcome.cancelled': '审阅已取消',
          'review.outcome.steered': '审阅被新消息打断',
          'review.outcome.context_overflow': '内容超出顾问窗口',
          'review.outcome.model_unavailable': '顾问模型不可用',
          'review.outcome.provider_error': '顾问调用失败',
          'review.outcome.withheld': '顾问这次没有给出建议',
          'review.outcome.skipped_same_model': '顾问与主模型相同，未发起审阅',
          'review.noConcerns': '顾问认为当前工作没有问题。',
          'review.expand': '展开建议',
          'review.collapse': '收起建议',
          'review.empty': '这次审阅没有留下建议内容。',
        },
        en: {
          'review.title': 'Advisor review',
          'review.mid': 'Mid-work review',
          'review.final': 'Pre-delivery review',
          'review.outcome.advice': 'Advice',
          'review.outcome.truncated': 'Advice truncated',
          'review.outcome.no_concerns': 'No concerns',
          'review.outcome.timed_out': 'Review timed out',
          'review.outcome.cancelled': 'Review cancelled',
          'review.outcome.steered': 'Review interrupted',
          'review.outcome.context_overflow': 'Over the advisor window',
          'review.outcome.model_unavailable': 'Advisor model unavailable',
          'review.outcome.provider_error': 'Advisor call failed',
          'review.outcome.withheld': 'The advisor had no advice this time',
          'review.outcome.skipped_same_model': 'Advisor matched the main model, so no review ran',
          'review.noConcerns': 'The advisor found nothing to raise.',
          'review.expand': 'Show advice',
          'review.collapse': 'Hide advice',
          'review.empty': 'This review left no advice.',
        },
      }

      /** Completed-Turn extension point; a list, so one entry beside the other features. */
      const SLOT = 'conversation.chat.turnTail'
      /** This entry's cell key in that list. */
      const ENTRY_ID = 'advisor-reviews'
      const STYLE_ATTR = 'dsh-advisor-review-row'

      const CSS = `
      .dsh-advisor-review-list{display:flex;flex-direction:column;gap:6px;min-width:0}
      .dsh-advisor-review{display:flex;flex-direction:column;gap:6px;min-width:0}
      .dsh-advisor-review-head{display:flex;align-items:center;gap:8px;min-height:calc(24px + var(--dsh-content-font-delta,0px));font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(18px + var(--dsh-content-font-delta,0px));color:var(--dsw-alias-label-caption)}
      .dsh-advisor-review-led{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-business-primary)}
      .dsh-advisor-review-led[data-failed="true"]{background:var(--dsw-alias-state-error-primary)}
      .dsh-advisor-review-title{flex:none;color:var(--dsw-alias-label-secondary)}
      .dsh-advisor-review-badge{flex:none;padding:0 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-xs);color:var(--dsw-alias-label-caption);font-size:12px;line-height:16px}
      .dsh-advisor-review-note{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-caption)}
      .dsh-advisor-review-more{flex:none;margin-left:auto;padding:0;border:0;background:0 0;color:var(--dsw-alias-link);font:inherit;font-size:12px;line-height:inherit;cursor:pointer}
      @media (hover:hover){.dsh-advisor-review-more:hover{text-decoration:underline}}
      .dsh-advisor-review-more:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:2px;border-radius:var(--dsw-radius-xs)}
      .dsh-advisor-review-body{margin:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(20px + var(--dsh-content-font-delta,0px));white-space:pre-wrap;overflow-wrap:anywhere;font-family:inherit}
      .dsh-advisor-review-empty{color:var(--dsw-alias-label-caption)}
      `

      const OUTCOME_KEYS = {
        advice: 'review.outcome.advice',
        truncated: 'review.outcome.truncated',
        no_concerns: 'review.outcome.no_concerns',
        timed_out: 'review.outcome.timed_out',
        cancelled: 'review.outcome.cancelled',
        steered: 'review.outcome.steered',
        context_overflow: 'review.outcome.context_overflow',
        model_unavailable: 'review.outcome.model_unavailable',
        provider_error: 'review.outcome.provider_error',
        withheld: 'review.outcome.withheld',
        skipped_same_model: 'review.outcome.skipped_same_model',
      }

      /**
       * Read one string field from an untrusted record.
       * @param record - candidate record.
       * @param key - field name.
       * @returns the string value, or undefined.
       */
      function readString(record, key) {
        if (record === null || typeof record !== 'object') return undefined
        const value = record[key]
        return typeof value === 'string' ? value : undefined
      }

      /**
       * Normalize one advisor review into the data a row renders.
       * @param raw - untrusted review payload.
       * @returns normalized review data, or undefined when the payload carries nothing.
       */
      function normalizeReview(raw) {
        if (raw === null || typeof raw !== 'object') return undefined
        const declared = readString(raw, 'kind')
        // `tool` is an on-demand consultation, kept in the same list so the header panel can
        // report one history; the Turn tails show reviews only.
        const kind = declared === 'final' ? 'final' : declared === 'tool' ? 'tool' : 'mid'
        const outcome = readString(raw, 'outcome') ?? ''
        const text = readString(raw, 'text') ?? ''
        if (outcome === '' && text === '') return undefined
        const at = Number.isFinite(raw.at) ? raw.at : undefined
        return { kind, outcome, text, failed: raw.failed === true, at }
      }

      /**
       * First meaningful line of the advice, trimmed for the collapsed row.
       * @param text - advice text.
       * @returns the preview line.
       */
      function summarize(text) {
        if (typeof text !== 'string') return ''
        for (const line of text.split('\n')) {
          const trimmed = line.replace(/[*_`#>]/gu, '').trim()
          if (trimmed !== '') return trimmed.length > 80 ? `${trimmed.slice(0, 79)}…` : trimmed
        }
        return ''
      }

      /** The `advisor` Remote namespace, or undefined while the Host half is absent. */
      function advisorRemote(ctx) {
        try {
          // `remote.advisor` is a child namespace: Cordis answers that property form only for a
          // plugin that injected it, and this one mounts the namespace itself, so it reads the
          // service key instead. A Context without the service throws rather than answering
          // undefined, which is why the read stays inside the try.
          const advisor = ctx.get('remote.advisor')
          return advisor === undefined || advisor === null ? undefined : advisor
        } catch {
          return undefined
        }
      }

      /**
       * Reviews read for one Session, shared by every Turn tail of that Session.
       *
       * A conversation renders one tail per Turn, so reading per tail would ask the
       * Host once per Turn on every open. One read per Session serves them all.
       */
      const sessionReviews = new Map()
      const sessionWaiters = new Map()
      const sessionReads = new Map()
      const sessionReadAt = new Map()
      /**
       * How long a read stays good enough to reuse. Tails mount and unmount as the
       * conversation scrolls; without this, scrolling would ask the Host each time.
       */
      const READ_FRESH_MS = 5000
      /** Shared empty result, so a Session without reviews keeps a stable value. */
      const NO_REVIEWS = Object.freeze([])

      /**
       * The reviews already read for a Session.
       * @param sessionId - Session id.
       * @returns the reviews, empty before the first successful read.
       */
      function reviewsOf(sessionId) {
        const reviews = sessionReviews.get(sessionId)
        return reviews === undefined ? NO_REVIEWS : reviews
      }

      /**
       * Follow the reviews of one Session.
       * @param sessionId - Session id.
       * @param listener - called after every successful read.
       * @returns the unsubscribe function.
       */
      function subscribeReviews(sessionId, listener) {
        let waiters = sessionWaiters.get(sessionId)
        if (waiters === undefined) {
          waiters = new Set()
          sessionWaiters.set(sessionId, waiters)
        }
        waiters.add(listener)
        return () => {
          waiters.delete(listener)
          if (waiters.size === 0) sessionWaiters.delete(sessionId)
        }
      }

      /**
       * Ask the Host for this Session's reviews, newest last.
       *
       * Absence of the Remote is not a failure: it means the Host half is not
       * installed, and the rows simply stay away. A call that reaches the Host and
       * fails is reported once, because that one is worth knowing about.
       * @param ctx - Client plugin context.
       * @param sessionId - Session whose reviews to read.
       * @returns the reviews, or undefined when they cannot be read at all.
       */
      async function fetchReviews(ctx, sessionId) {
        const remote = advisorRemote(ctx)
        if (remote === undefined) return undefined
        let call
        try {
          // A read of a service the Host never mounted throws through the context
          // proxy; that is the same situation as an absent Remote, so it stays quiet.
          call = remote.listReviews
        } catch {
          return undefined
        }
        if (typeof call !== 'function') return undefined
        try {
          const response = await call.call(remote, { sessionId })
          if (response === null || typeof response !== 'object' || response.ok !== true) {
            console.warn('[advisor] the advisor reviews could not be read:', response?.error?.code)
            return undefined
          }
          const rows = response.value?.reviews
          if (!Array.isArray(rows)) return []
          const reviews = []
          for (const row of rows) {
            const review = normalizeReview(row)
            if (review !== undefined) reviews.push(review)
          }
          return reviews
        } catch (error) {
          console.warn('[advisor] the advisor reviews could not be read:', error)
          return undefined
        }
      }

      /**
       * Re-read one Session's reviews and publish them to every tail watching it.
       *
       * Overlapping callers join the read already in flight, and a read made moments
       * ago is reused, so a Session that renders twenty tails still asks the Host
       * once. Callers that know something changed pass `force`.
       * @param ctx - Client plugin context.
       * @param sessionId - Session whose reviews to read.
       * @param force - read even when the cached result is still fresh.
       */
      async function refreshReviews(ctx, sessionId, force = false) {
        const pending = sessionReads.get(sessionId)
        if (pending !== undefined) return pending
        const readAt = sessionReadAt.get(sessionId)
        if (!force && readAt !== undefined && Date.now() - readAt < READ_FRESH_MS) return
        const read = (async () => {
          const reviews = await fetchReviews(ctx, sessionId)
          sessionReads.delete(sessionId)
          if (reviews === undefined) return
          sessionReadAt.set(sessionId, Date.now())
          sessionReviews.set(sessionId, reviews)
          const waiters = sessionWaiters.get(sessionId)
          if (waiters === undefined) return
          for (const listener of [...waiters]) listener()
        })()
        sessionReads.set(sessionId, read)
        return read
      }

      /**
       * Which Turn a review belongs to.
       *
       * A review carries the instant it settled, not a Turn, so its Turn is the
       * latest one that had already started. A pre-delivery review settles a moment
       * after its Turn closes; reading it this way keeps it with the Turn it
       * reviewed instead of pushing it into the next one.
       * @param reviews - this Session's reviews.
       * @param turn - the Turn whose tail is rendering.
       * @param starts - Turn start instants in ascending order, or undefined.
       * @returns the reviews of this Turn, newest first.
       */
      function reviewsOfTurn(reviews, turn, starts) {
        const own = turn.start?.time
        const mine = []
        for (const review of reviews) {
          if (review.at === undefined) continue
          // An on-demand consultation belongs to the call that ran it, and that row is already
          // in the flow; a Turn tail reports the reviews nobody else shows.
          if (review.kind === 'tool') continue
          if (starts === undefined) {
            // Without the timeline only this Turn's start is known. Everything
            // after it belongs here: a pre-delivery review settles just past the
            // end, and a later Turn's own start filters itself out.
            if (own !== undefined && review.at < own) continue
          } else {
            let owner
            for (const entry of starts) {
              if (entry.time <= review.at) owner = entry.turn
              else break
            }
            if (owner !== turn.turn) continue
          }
          mine.push(review)
        }
        return mine.sort((left, right) => right.at - left.at)
      }

      /**
       * Turn start instants in ascending order.
       * @param turns - the Chat timeline's Turn locations.
       * @returns the ordered starts, or undefined without a timeline.
       */
      function turnStarts(turns) {
        if (turns === undefined || turns === null || typeof turns.forEach !== 'function') return undefined
        const starts = []
        turns.forEach((location, turn) => {
          const time = location?.start?.time
          if (Number.isFinite(time)) starts.push({ turn, time })
        })
        return starts.sort((left, right) => left.time - right.time)
      }

      /**
       * Install this part's stylesheet once for the plugin's lifetime.
       * @param ctx - Client plugin context.
       */
      function installStyles(ctx) {
        ctx.effect(() => {
          if (typeof document === 'undefined') return undefined
          const selector = `style[data-plugin-css="${STYLE_ATTR}"]`
          if (document.querySelector(selector) !== null) return undefined
          const tag = document.createElement('style')
          tag.dataset.plugin = STYLE_ATTR
          tag.dataset.pluginCss = STYLE_ATTR
          tag.textContent = CSS
          document.head.appendChild(tag)
          return () => {
            tag.remove()
          }
        }, 'advisor: review row styles')
      }

      /**
       * Keep one broken row from blanking the conversation flow.
       * @param React - the shared React instance.
       * @returns the error boundary component.
       */
      function createBoundary(React) {
        return class ReviewRowBoundary extends React.Component {
          constructor(props) {
            super(props)
            this.state = { failed: false }
          }

          static getDerivedStateFromError() {
            return { failed: true }
          }

          componentDidCatch(error) {
            console.error('[advisor] review row crashed', error)
          }

          render() {
            return this.state.failed === true ? null : this.props.children
          }
        }
      }

      /** A hook that selects nothing, so the entry keeps its hook order without a signal. */
      function useNothing() {
        return undefined
      }

      /**
       * Mount the advisor reviews under the conversation flow.
       * @param ctx - Client plugin context.
       * @param shared - Cross-part helpers supplied by `client.js`.
       */
      function mount(ctx, shared) {
        const { React, h } = shared
        const NS = shared.NS
        const fallbackT = shared.t
        const Boundary = createBoundary(React)

        // The header panel reads the same cache these tails do: one read per Session, one set of
        // rows, whichever surface is showing them. Publishing happens before any registration, so
        // a style failure below cannot leave the panel without data.
        shared.reviews.of = (sessionId) => reviewsOf(sessionId)
        shared.reviews.subscribe = (sessionId, listener) => subscribeReviews(sessionId, listener)
        shared.reviews.refresh = (sessionId, force = false) => refreshReviews(ctx, sessionId, force)
        shared.reviews.outcomeKey = (outcome) => OUTCOME_KEYS[outcome]

        /** One expandable advisor review. */
        function ReviewItem({ review, index, t, onOpen }) {
          const [expanded, setExpanded] = React.useState(false)
          const bodyId = `dsh-advisor-review-body-${index}-${String(review.at ?? 'review')}-${review.kind}`
          const stage = t(review.kind === 'final' ? 'review.final' : 'review.mid')
          const outcomeKey = OUTCOME_KEYS[review.outcome]
          // An unrecognized outcome renders as no note: never show the raw identifier.
          const outcome = outcomeKey === undefined ? '' : t(outcomeKey)
          const text = review.outcome === 'no_concerns' && review.text.trim() === ''
            ? t('review.noConcerns')
            : review.text
          const summary = summarize(text)
          /** Collapsed rows preview the advice; expanded rows report the outcome instead. */
          const note = expanded || summary === '' ? outcome : summary

          return h('div', { className: 'dsh-advisor-review' },
            h('div', { className: 'dsh-advisor-review-head' },
              h('span', {
                className: 'dsh-advisor-review-led',
                'data-failed': review.failed ? 'true' : 'false',
                'aria-hidden': 'true',
              }),
              h('span', { className: 'dsh-advisor-review-title' }, t('review.title')),
              h('span', { className: 'dsh-advisor-review-badge' }, stage),
              note === '' ? null : h('span', { className: 'dsh-advisor-review-note' }, note),
              h('button', {
                type: 'button',
                className: 'dsh-advisor-review-more',
                'aria-expanded': expanded,
                'aria-controls': bodyId,
                onClick: () => {
                  setExpanded(!expanded)
                  // Opening asks the Host again: a review can settle after this row appeared.
                  if (!expanded) onOpen()
                },
              }, t(expanded ? 'review.collapse' : 'review.expand'))),
            expanded
              ? h('pre', { className: 'dsh-advisor-review-body', id: bodyId },
                text.trim() === '' ? h('span', { className: 'dsh-advisor-review-empty' }, t('review.empty')) : text)
              : null)
        }

        /** The reviews one completed Turn received. */
        function ReviewTail(props) {
          const t = typeof props.t === 'function' ? props.t : fallbackT
          const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
          const turn = props.turn
          const turnNumber = turn !== undefined && Number.isFinite(turn.turn) ? turn.turn : undefined

          // Both signals are standard props of this slot; the fallbacks keep the
          // entry rendering (without the signal) rather than failing the slot.
          const useChat = typeof props.useChat === 'function' ? props.useChat : useNothing
          const useSession = typeof props.useSession === 'function' ? props.useSession : useNothing
          const turns = useChat((snapshot) => snapshot?.timeline?.turns)
          const running = useSession((snapshot) => snapshot?.running)
          const starts = React.useMemo(() => turnStarts(turns), [turns])

          const [reviews, setReviews] = React.useState(() => reviewsOf(sessionId))
          const wasRunning = React.useRef(running)
          /**
           * Only the newest Turn can still gain a review; older tails stay put.
           * Without a timeline there is no way to tell, so the re-read is allowed.
           */
          const isLatest = starts === undefined || starts.length === 0
            || starts[starts.length - 1].turn === turnNumber

          /** Read this Session's reviews; every tail of the Session shares the result. */
          const load = React.useCallback((force = false) => {
            if (sessionId === '') return
            void refreshReviews(ctx, sessionId, force)
          }, [sessionId])

          // Follow the Session's reviews. The first tail of a Session reads once; the
          // rest reuse that result instead of asking the Host again per Turn.
          React.useEffect(() => {
            if (sessionId === '') return undefined
            setReviews(reviewsOf(sessionId))
            const stop = subscribeReviews(sessionId, () => {
              setReviews(reviewsOf(sessionId))
            })
            load()
            return stop
          }, [sessionId, load])

          // The pre-delivery review settles just after its Turn closes, so one more
          // read when the Session stops running picks it up without polling.
          React.useEffect(() => {
            const previous = wasRunning.current
            wasRunning.current = running
            if (previous === true && running === false && isLatest) load(true)
          }, [running, load, isLatest])

          if (turn === undefined || turnNumber === undefined) return null
          const mine = reviewsOfTurn(reviews, turn, starts)
          if (mine.length === 0) return null
          return h('div', { className: 'dsh-advisor-review-list' },
            mine.map((review, index) => h(ReviewItem, {
              key: `${String(review.at ?? 0)}-${review.kind}-${index}`,
              review,
              index,
              t,
              // Opening is the moment the reader wants the newest advice.
              onOpen: () => load(true),
            })))
        }

        try {
          installStyles(ctx)
          // The cache belongs to this part's lifetime; drop it with the part.
          ctx.effect(() => () => {
            sessionReviews.clear()
            sessionWaiters.clear()
            sessionReads.clear()
            sessionReadAt.clear()
          }, 'advisor: review cache')
        } catch (failure) {
          console.error('[advisor] review row styles failed', failure)
        }

        ctx.slots.inject(SLOT, () => {
          try {
            return ctx.slots.register({
              name: SLOT,
              id: ENTRY_ID,
              order: 10,
              locale: NS,
            }, (props) => h(Boundary, null, h(ReviewTail, props)))
          } catch (failure) {
            console.error('[advisor] review tail registration failed', failure)
            return () => {}
          }
        })
      }

      return { locale, mount }
    })()

    /** One Client part, kept in its own scope so its helpers stay private. */
    const settingsModeRow = (() => {
      /**
       * The trigger-mode preference row in Settings → General.
       *
       * One entry in `settings.general.item`: a title, the line that says what the setting
       * chooses, and a two-option control, where the current mode is pressed and the other is
       * clickable. The slot owner passes no props; the row reads the mode itself and writes
       * through the `advisor` Remote namespace, so the value is global to this installation
       * rather than tied to one Session.
       *
       * A failed read or write is swallowed: the row keeps the last mode it knew and shows no
       * error of its own, because a settings page must not blank over a preference it cannot read.
       */

      /** Copy owned by this part; `client.js` merges every part's dictionary. */
      const locale = {
        zh: {
          'settings.mode.title': '顾问触发',
          'settings.mode.hint': '选择顾问模式的触发方式',
          'settings.mode.tool': '按需咨询',
          'settings.mode.proactive': '定期审阅',
        },
        en: {
          'settings.mode.title': 'Advisor trigger',
          'settings.mode.hint': 'Choose how advisor mode is triggered.',
          'settings.mode.tool': 'On request',
          'settings.mode.proactive': 'Periodic review',
        },
      }

      const SLOT = 'settings.general.item'
      const ENTRY_ID = 'advisor-mode'
      /** After the shipped behaviour rows, before the performance and version rows. */
      const ORDER = 18
      const STYLE_ATTR = 'dsh-advisor-settings-mode'

      /**
       * Typography is inline on the elements that carry text. The settings shell styles its own
       * controls with selectors that beat a plugin's class selectors, so a size declared only in
       * CSS would silently lose to the host rule on some builds.
       */
      const TEXT_STYLE = Object.freeze({
        fontFamily: 'inherit',
        fontSize: '14px',
        fontWeight: 400,
        lineHeight: '22px',
      })

      /**
       * The line under the title: one size down from it.
       *
       * The colour is declared here as well as on its class: the line sits one level deeper than
       * the title, and a host rule that reaches nested elements would otherwise decide it.
       */
      const HINT_STYLE = Object.freeze({
        fontFamily: 'inherit',
        fontSize: '12px',
        fontWeight: 400,
        lineHeight: '18px',
        color: 'var(--dsw-alias-label-secondary)',
      })

      const OPTIONS = Object.freeze([
        Object.freeze({ id: 'tool', label: 'settings.mode.tool' }),
        Object.freeze({ id: 'proactive', label: 'settings.mode.proactive' }),
      ])

      const CSS = `
      .dsh-advisor-mode-row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}
      .dsh-advisor-mode-label{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
      .dsh-advisor-mode-hint{color:var(--dsw-alias-label-secondary)}
      .dsh-advisor-mode-options{display:inline-flex;align-items:center;gap:2px;flex:0 0 auto;padding:2px;box-sizing:border-box;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform)}
      .dsh-advisor-mode-option{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;min-height:30px;padding:0 12px;border:0;border-radius:calc(var(--dsw-radius-md) - 2px);background:0 0;color:var(--dsw-alias-label-secondary);font:inherit;cursor:pointer}
      .dsh-advisor-mode-option[aria-pressed="true"]{background:var(--dsw-alias-bg-layer-2);box-shadow:0 1px 2px var(--dsw-alias-bg-mask-1);color:var(--dsw-alias-label-primary)}
      @media (hover:hover){.dsh-advisor-mode-option:hover:not([aria-pressed="true"]):not(:disabled){color:var(--dsw-alias-label-primary)}}
      .dsh-advisor-mode-option:disabled{opacity:.6;cursor:default}
      .dsh-advisor-mode-option:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:2px}
      `

      /**
       * Read the mode out of a Remote answer without trusting its shape.
       * @param value - The unwrapped response value.
       * @returns the mode, or undefined when the answer carries none.
       */
      function modeOf(value) {
        if (value === null || typeof value !== 'object') return undefined
        return value.mode === 'tool' || value.mode === 'proactive' ? value.mode : undefined
      }

      /**
       * Install this part's stylesheet once for the plugin's lifetime.
       * @param ctx - Client plugin context.
       */
      function installStyles(ctx) {
        ctx.effect(() => {
          if (typeof document === 'undefined') return undefined
          const selector = `style[data-plugin-css="${STYLE_ATTR}"]`
          if (document.querySelector(selector) !== null) return undefined
          const tag = document.createElement('style')
          tag.dataset.plugin = STYLE_ATTR
          tag.dataset.pluginCss = STYLE_ATTR
          tag.textContent = CSS
          document.head.appendChild(tag)
          return () => {
            tag.remove()
          }
        }, 'advisor: settings mode styles')
      }

      /**
       * Keep one broken row from blanking the General section.
       * @param props - React props with the wrapped subtree.
       * @returns the subtree, or nothing after a failure.
       */
      function createBoundary(React) {
        return class SettingsModeBoundary extends React.Component {
          constructor(props) {
            super(props)
            this.state = { failed: false }
          }

          static getDerivedStateFromError() {
            return { failed: true }
          }

          componentDidCatch(error) {
            console.error('[advisor] settings mode row crashed', error)
          }

          render() {
            return this.state.failed === true ? null : this.props.children
          }
        }
      }

      /**
       * Mount the trigger preference row into Settings → General.
       * @param ctx - Client plugin context.
       * @param shared - Cross-part helpers supplied by `client.js`.
       */
      function mount(ctx, shared) {
        const { React, h } = shared
        const fallbackT = shared.t
        const Boundary = createBoundary(React)

        /** The "顾问触发" preference row. */
        function SettingsModeRow(props) {
          const t = typeof props.t === 'function' ? props.t : fallbackT
          const [mode, setMode] = React.useState(undefined)
          const [busy, setBusy] = React.useState(false)
          const mounted = React.useRef(true)
          // A second click can land before the busy render does; this guards the write itself.
          const working = React.useRef(false)
          const labelId = React.useId?.() ?? 'dsh-advisor-mode-label'
          const hintId = labelId + '-hint'

          React.useEffect(() => {
            mounted.current = true
            let cancelled = false
            callAdvisor(ctx, 'getMode')
              .then((value) => {
                if (cancelled) return
                const next = modeOf(value)
                if (next !== undefined) setMode(next)
              })
              .catch(() => {
                // The Host half may not be mounted yet; the row stays as it is.
              })
            return () => {
              cancelled = true
              mounted.current = false
            }
          }, [])

          const choose = (next) => {
            if (working.current === true || next === mode) return
            working.current = true
            setBusy(true)
            callAdvisor(ctx, 'setMode', { mode: next })
              .then((value) => {
                if (mounted.current !== true) return
                const confirmed = modeOf(value)
                setMode(confirmed === undefined ? next : confirmed)
              })
              .catch(() => {
                // Keep the last mode the row knew and say nothing.
              })
              .finally(() => {
                working.current = false
                if (mounted.current === true) setBusy(false)
              })
          }

          return h('div', { className: 'dsh-advisor-mode-row' },
            h('div', { className: 'dsh-advisor-mode-label' },
              h('div', { id: labelId, style: TEXT_STYLE }, t('settings.mode.title')),
              h('div', { className: 'dsh-advisor-mode-hint', id: hintId, style: HINT_STYLE }, t('settings.mode.hint'))),
            h('div', {
              className: 'dsh-advisor-mode-options',
              role: 'group',
              'aria-labelledby': labelId,
              'aria-describedby': hintId,
            },
            OPTIONS.map((option) => h('button', {
              key: option.id,
              type: 'button',
              className: 'dsh-advisor-mode-option',
              'aria-pressed': mode === option.id,
              disabled: busy,
              style: TEXT_STYLE,
              onClick: () => {
                choose(option.id)
              },
            }, t(option.label)))))
        }

        try {
          installStyles(ctx)
        } catch (error) {
          console.error('[advisor] settings mode row styles failed', error)
        }

        ctx.slots.inject(SLOT, () => {
          try {
            return ctx.slots.register({
              name: SLOT,
              id: ENTRY_ID,
              order: ORDER,
              locale: shared.NS,
            }, (props) => h(Boundary, null, h(SettingsModeRow, props)))
          } catch (error) {
            console.error('[advisor] settings mode row registration failed', error)
            return () => {}
          }
        })
      }

      return { locale, mount }
    })()

    /**
     * Merge the locale slices of every part that mounted.
     *
     * A part declares `locale = { zh, en }`. A key declared by two parts keeps the first
     * slice and warns, so a copy mistake shows up instead of one part silently rewriting
     * another's text.
     * @param {Array<{ id: string, locale?: object }>} parts the parts that loaded
     * @returns {{ zh: object, en: object }} merged slices
     */
    function mergeLocale(parts) {
      const merged = { zh: {}, en: {} }
      const owners = { zh: new Map(), en: new Map() }
      for (const loaded of parts) {
        const slices = loaded.locale
        if (slices === undefined || slices === null) continue
        for (const language of ['zh', 'en']) {
          const slice = slices[language]
          if (slice === undefined || slice === null) continue
          for (const [key, text] of Object.entries(slice)) {
            const owner = owners[language].get(key)
            if (owner !== undefined) {
              console.warn('[dsh-advisor] locale key "' + key + '" (' + language + ') is declared by both ' + owner + ' and ' + loaded.id)
              continue
            }
            owners[language].set(key, loaded.id)
            merged[language][key] = text
          }
        }
      }
      return merged
    }

    return {
      // The three services the parts read. `remote` is listed even though every read of the
      // advisor namespace is guarded, so the controls arrive after the Gateway's Client half
      // instead of racing it.
      inject: ['slots', 'locale', 'remote'],

      /**
       * Register the locale slices and mount every part.
       * @param {object} ctx Client plugin context
       */
      apply(ctx) {
        let React
        try {
          React = require('react')
        } catch (error) {
          console.warn('[dsh-advisor] react is unavailable; the advisor controls stay off:', error)
          return
        }

        const parts = [
          { id: 'advisor-row', ...advisorRow },
          { id: 'hero-switch', ...heroSwitch },
          { id: 'header-badge', ...headerBadge },
          { id: 'call-row', ...advisorCallRow },
          { id: 'review-row', ...reviewRow },
          { id: 'settings-mode-row', ...settingsModeRow },
        ]

        const merged = mergeLocale(parts)
        let t = (key) => key
        try {
          ctx.effect(() => ctx.locale.register(NS, merged), 'dsh-advisor: locale')
          t = ctx.locale.bind(NS)
        } catch (error) {
          console.warn('[dsh-advisor] locale registration failed; visible text falls back to keys:', error)
        }

        /**
         * Client-local signal for the pieces of advisor state this plugin writes itself.
         *
         * The Host answers state reads per call and publishes nothing, so a part that changes
         * the mode tells its siblings directly: the Session-header pill has no other way to
         * learn that the switch on the New Session row was just flipped.
         */
        const advisorState = (() => {
          const listeners = new Set()
          return {
            /**
             * Listen for a published change.
             * @param listener - called with the Session id the change belongs to, when known.
             * @returns the unsubscribe function.
             */
            subscribe(listener) {
              listeners.add(listener)
              return () => {
                listeners.delete(listener)
              }
            },
            /**
             * Tell every listener that advisor state moved.
             * @param sessionId - the Session whose state changed; absent for all Sessions.
             */
            publish(sessionId) {
              for (const listener of [...listeners]) {
                try {
                  listener(sessionId)
                } catch (error) {
                  console.warn('[dsh-advisor] an advisor state listener failed:', error)
                }
              }
            },
          }
        })()

        /** Shared empty list, so a Session without reviews keeps one stable value. */
        const EMPTY_REVIEWS = Object.freeze([])

        /**
         * First meaningful line of a text, trimmed for a one-line preview.
         * @param text - the text.
         * @param limit - longest line before it is cut.
         * @returns the preview, empty when the text has no words.
         */
        function preview(text, limit) {
          if (typeof text !== 'string') return ''
          for (const line of text.split('\n')) {
            const trimmed = line.replace(/[*_`#>]/gu, '').trim()
            if (trimmed !== '') return trimmed.length > limit ? trimmed.slice(0, limit - 1) + '…' : trimmed
          }
          return ''
        }

        /**
         * The review feed the review rows own and the header panel reads.
         *
         * One part keeps the cache, so the panel asks it rather than reading the Host twice; the
         * functions are replaced when that part mounts. Until then every answer is "no reviews".
         */
        const reviews = {
          of: () => EMPTY_REVIEWS,
          subscribe: () => () => {},
          refresh: async () => {},
          outcomeKey: () => undefined,
        }

        /**
         * Portal into `document.body`, for the header panel.
         *
         * The Session header clips overflow, so a popover inside it is cut off. Without
         * `react-dom` the panel still renders where it is mounted, clipped: degraded, not absent.
         */
        let portal = null
        try {
          const ReactDOM = require('react-dom')
          if (ReactDOM !== undefined && ReactDOM !== null && typeof ReactDOM.createPortal === 'function') {
            portal = ReactDOM.createPortal
          }
        } catch (error) {
          console.warn('[dsh-advisor] react-dom is unavailable; the advisor panel stays inside the header:', error)
        }

        const shared = { React, h: React.createElement, NS, t, advisorState, reviews, portal, preview }
        const mountAll = (scope) => {
          for (const part of parts) {
            if (typeof part.mount !== 'function') continue
            try {
              part.mount(scope, shared)
            } catch (error) {
              console.warn('[dsh-advisor] the ' + part.id + ' part failed to mount:', error)
            }
          }
        }

        // Declaring the contribution is what makes `remote.advisor` exist. It is declared before
        // anything reads it, but the parts are not made to wait: a part reads the namespace when it
        // needs it, so a declaration the Gateway refuses costs the controls their data, not their
        // presence.
        try {
          // `$mount` is asynchronous: a Gateway refusal arrives as a rejection, which the catch
          // below cannot see. Observing it here logs the reason in full; on success the promise
          // still resolves to the disposer, which Cordis collects for this fiber.
          ctx.plugin((owner) => owner.remote.$mount(CONTRIBUTION).catch((error) => {
            console.error('[dsh-advisor] the advisor Remote namespace could not be declared:', error)
          }))
        } catch (error) {
          console.warn('[dsh-advisor] the advisor Remote namespace could not be declared:', error)
        }
        mountAll(ctx)
      },
    }
  },
})
