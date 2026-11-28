window.__ModuleLoader__.load({
  id: '@local/dsh-closerouter-billing',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const ENDPOINT = '/api/closerouter/balance';
    const REFRESH_MS = 60000;

    function formatUsd(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      return `$${value.toFixed(2)}`;
    }

    function BalanceChip() {
      const [state, setState] = React.useState({ status: 'loading' });
      const [reloadKey, setReloadKey] = React.useState(0);

      React.useEffect(() => {
        let cancelled = false;
        let timer;

        setState({ status: 'loading' });

        async function load() {
          try {
            const response = await fetch(ENDPOINT, {
              headers: { accept: 'application/json' },
              cache: 'no-store',
            });
            const body = await response.json();
            if (cancelled) return;
            if (!response.ok) {
              setState({ status: 'error', message: body && body.error ? String(body.error) : `HTTP ${response.status}` });
              return;
            }
            setState({
              status: 'ready',
              balanceUsd: body.balanceUsd,
              totalUsageUsd: body.totalUsageUsd,
              updatedAt: body.updatedAt,
            });
          } catch (error) {
            if (!cancelled) setState({ status: 'error', message: String((error && error.message) || error) });
          }
        }

        load();
        timer = setInterval(load, REFRESH_MS);
        return () => {
          cancelled = true;
          if (timer !== undefined) clearInterval(timer);
        };
      }, [reloadKey]);

      const balance = formatUsd(state.balanceUsd);
      const low = state.status === 'ready' && typeof state.balanceUsd === 'number' && state.balanceUsd <= 0.5;
      const label = state.status === 'loading'
        ? 'CloseRouter …'
        : state.status === 'error'
          ? 'CloseRouter n/a'
          : `CloseRouter ${balance}`;

      const title = state.status === 'error'
        ? `CloseRouter balance unavailable: ${state.message}`
        : state.status === 'ready'
          ? [
              `Balance ${balance}`,
              typeof state.totalUsageUsd === 'number' ? `lifetime spend $${state.totalUsageUsd.toFixed(2)}` : null,
              state.updatedAt ? `updated ${state.updatedAt}` : null,
              'click to refresh',
            ].filter(Boolean).join(' · ')
          : 'CloseRouter balance';

      return h(
        'button',
        {
          type: 'button',
          title,
          'aria-label': title,
          onClick: () => setReloadKey((value) => value + 1),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            height: '24px',
            padding: '0 8px',
            border: '1px solid currentColor',
            borderRadius: '999px',
            background: 'transparent',
            color: 'inherit',
            font: 'inherit',
            fontSize: '11px',
            lineHeight: 1,
            opacity: state.status === 'error' ? 0.5 : 0.75,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          },
        },
        h('span', {
          'aria-hidden': true,
          style: {
            width: '6px',
            height: '6px',
            borderRadius: '50%',
            background: 'currentColor',
            opacity: state.status === 'ready' && !low ? 0.9 : 0.35,
          },
        }),
        label,
      );
    }

    // ---- vision-model picker ------------------------------------------------
    // Gateway catalogue (prices + which models accept images). One request per
    // page load; a failure leaves the picker hidden instead of breaking the composer.
    const VISION_ENDPOINT = '/api/closerouter/models';
    const logged = new Set();

    // Diagnostics: the last catalogue failure code ("HTTP 401", "network", …)
    // and a Russian one-liner explaining a hidden/limited plaque.
    let lastCatalogueFailure = null;
    // Bumped per logged reason so `logDebug`'s page-wide Set never swallows a
    // repeated reason; `loggedReason` in the component does the deduplication.
    let reasonLogSeq = 0;

    function logDebug(key, ...args) {
      if (logged.has(key)) return;
      logged.add(key);
      if (typeof console !== 'undefined' && typeof console.debug === 'function') {
        console.debug('[closerouter-vision-picker]', ...args);
      }
    }

    // console.warn fires once per distinct failure, not once per render.
    function warnDebug(key, ...args) {
      if (logged.has(key)) return;
      logged.add(key);
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn('[closerouter-vision-picker]', ...args);
      }
    }

    function failureCodeOf(error) {
      if (error && typeof error === 'object') {
        if (typeof error.code === 'string' && error.code !== '') return error.code;
        if (typeof error.message === 'string' && error.message !== '') return error.message;
      }
      const text = String(error === undefined || error === null ? '' : error);
      return text === '' ? 'network' : text;
    }

    let visionIndexPromise = null;
    let visionIndex = null;

    function loadVisionIndex() {
      if (visionIndexPromise !== null) return visionIndexPromise;
      visionIndexPromise = fetch(VISION_ENDPOINT, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
        .then((response) => {
          if (response.ok) return response.json();
          const failure = new Error(`HTTP ${response.status}`);
          failure.code = `HTTP ${response.status}`;
          throw failure;
        })
        .then((body) => {
          const index = new Map();
          for (const model of Array.isArray(body && body.models) ? body.models : []) {
            if (model && typeof model.id === 'string' && model.id !== '') index.set(model.id, model);
          }
          visionIndex = index;
          return index;
        })
        .catch((error) => {
          // No silent swallow: the code is kept for the render diagnostics and
          // the warning is emitted once per failed request.
          lastCatalogueFailure = failureCodeOf(error);
          warnDebug(
            `catalogue-failed:${lastCatalogueFailure}`,
            `catalogue failed: ${lastCatalogueFailure}`,
            { url: VISION_ENDPOINT, error: String((error && error.message) || error) },
          );
          return null;
        });
      return visionIndexPromise;
    }

    function numberOf(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    }

    // 0.0315 stays 0.0315; 3.00 and 13.50 lose their trailing zeros.
    function formatAmount(value) {
      const fixed = value < 0.1 ? value.toFixed(4) : value.toFixed(2);
      return fixed.indexOf('.') === -1 ? fixed : fixed.replace(/0+$/, '').replace(/\.$/, '');
    }

    function priceTextOf(model) {
      const prompt = numberOf(model.prompt);
      const completion = numberOf(model.completion);
      if (prompt !== null && completion !== null) {
        return `$${formatAmount(prompt)} / $${formatAmount(completion)} за 1M токенов`;
      }
      const flat = numberOf(model.flat);
      if (model.unit === 'usd_per_image' && flat !== null && flat > 0) {
        return `$${formatAmount(flat)} за изображение`;
      }
      if (model.unit === 'usd_per_second') return 'цена не опубликована';
      return 'цена неизвестна';
    }

    // Token prices first, then per-artifact prices, then everything else.
    function priceRankOf(model) {
      const prompt = numberOf(model.prompt);
      if (prompt !== null) return { tier: 0, value: prompt };
      const flat = numberOf(model.flat);
      if (flat !== null && flat > 0) return { tier: 1, value: flat };
      return { tier: 2, value: 0 };
    }

    function compareOptions(left, right) {
      if (left.rank.tier !== right.rank.tier) return left.rank.tier - right.rank.tier;
      if (left.rank.tier !== 2 && left.rank.value !== right.rank.value) return left.rank.value - right.rank.value;
      return left.name.localeCompare(right.name) || left.modelId.localeCompare(right.modelId);
    }

    function modelsWord(count) {
      const tens = count % 100;
      const ones = count % 10;
      if (ones === 1 && tens !== 11) return 'модель';
      if (ones >= 2 && ones <= 4 && (tens < 12 || tens > 14)) return 'модели';
      return 'моделей';
    }

    const ABSENT_INPUT = { draft: '', attachmentIds: [], draftRev: 0, phase: 'plain', occurrences: [], queue: [] };

    function useAbsentInput(selector) {
      return selector(ABSENT_INPUT);
    }

    function useSnapshot(store) {
      const subscribe = React.useCallback(
        (listener) => (store === undefined || store === null ? () => {} : store.subscribe(listener)),
        [store],
      );
      const read = React.useCallback(
        () => (store === undefined || store === null ? undefined : store.getSnapshot()),
        [store],
      );
      return React.useSyncExternalStore(subscribe, read);
    }

    // `conversation.resolveDraftAttachments` is the only place that knows a
    // draft id's kind. The result carries `blocked` so the picker can name the
    // reason instead of silently rendering nothing.
    function attachmentsDiagOf(ctx, input) {
      const ids = input && Array.isArray(input.attachmentIds) ? input.attachmentIds : [];
      if (ids.length === 0) return { ids, blocked: false, resolved: [], reason: 'no-images' };
      try {
        const conversation = ctx.get('conversation');
        if (conversation && typeof conversation.resolveDraftAttachments === 'function') {
          const resolved = conversation.resolveDraftAttachments(ids) || [];
          return { ids, blocked: false, resolved, reason: null };
        }
        logDebug('attachments', 'resolveDraftAttachments unavailable');
      } catch (error) {
        logDebug('attachments', 'draft attachments unavailable:', String((error && error.message) || error));
        return { ids, blocked: true, resolved: [], reason: 'no-attachments-api' };
      }
      return { ids, blocked: true, resolved: [], reason: 'no-attachments-api' };
    }

    function projectionOf(ctx, sessionId) {
      if (sessionId === undefined) return undefined;
      try {
        const sessions = ctx.get('sessions');
        const binding = sessions && typeof sessions.binding === 'function' ? sessions.binding(sessionId) : undefined;
        const projections = binding && binding.session ? binding.session.projections : undefined;
        return projections && typeof projections.faceOf === 'function'
          ? projections.faceOf('modelSelection')
          : undefined;
      } catch (error) {
        logDebug('projection', 'model selection projection unavailable:', String((error && error.message) || error));
        return undefined;
      }
    }

    function directoryOf(ctx, sessionId) {
      if (sessionId === undefined) return undefined;
      try {
        const models = ctx.get('modelDirectories');
        return models && typeof models.directoryFor === 'function' ? models.directoryFor(sessionId) : undefined;
      } catch (error) {
        logDebug('directory', 'model directory unavailable:', String((error && error.message) || error));
        return undefined;
      }
    }

    // Fallback for the standard `useInput` prop: the per-session input facade
    // exposes the same state store the composer reads.
    function inputStoreOf(ctx, sessionId) {
      if (sessionId === undefined) return undefined;
      try {
        const sessions = ctx.get('sessions');
        const actx = sessions && typeof sessions.scope === 'function' ? sessions.scope(sessionId) : undefined;
        const conversation = ctx.get('conversation');
        const input = conversation && conversation.input && typeof conversation.input.for === 'function'
          ? conversation.input.for(actx)
          : undefined;
        return input ? input.state : undefined;
      } catch (error) {
        logDebug('input', 'input state unavailable:', String((error && error.message) || error));
        return undefined;
      }
    }

    function createVisionPicker(ctx) {
      return function VisionPicker(props) {
        const values = props || {};
        // Hooks first: no condition may sit between them, so every early exit
        // below is expressed as a `reason` value instead of an early `return`.
        const [catalogue, setCatalogue] = React.useState(visionIndex);
        const [open, setOpen] = React.useState(false);
        const [dismissed, setDismissed] = React.useState(false);
        const [query, setQuery] = React.useState('');
        const [hoverId, setHoverId] = React.useState(null);
        const [failure, setFailure] = React.useState(null);
        const imageSeen = React.useRef(false);
        const loggedReason = React.useRef(null);

        // The composer dock renders its entries with EMPTY owner props, so the
        // session comes from the registration's `inject(sessionId)` face.
        const sessionId = values.sessionId;
        const injected = values.inputState;
        const standardInput = (typeof values.useInput === 'function' ? values.useInput : useAbsentInput)((state) => state);
        const lazyStore = React.useMemo(
          () => (injected !== undefined || typeof values.useInput === 'function'
            ? undefined
            : inputStoreOf(ctx, sessionId)),
          [injected, values.useInput, sessionId],
        );
        const lazyInput = useSnapshot(lazyStore);
        const injectedInput = useSnapshot(injected);
        const input = injected !== undefined
          ? injectedInput
          : (typeof values.useInput === 'function' ? standardInput : lazyInput);
        const noInputStore = injected === undefined
          && typeof values.useInput !== 'function'
          && lazyStore === undefined;
        const attachments = attachmentsDiagOf(ctx, input);
        const resolvedKinds = attachments.resolved
          .map((attachment) => (attachment && typeof attachment.kind === 'string' ? attachment.kind : 'unknown'));
        const imageCount = resolvedKinds.filter((kind) => kind === 'image').length;
        const hasImage = imageCount > 0;

        const directory = React.useMemo(() => directoryOf(ctx, sessionId), [sessionId]);
        const directoryState = useSnapshot(directory === undefined ? undefined : directory.store);
        const projected = useSnapshot(React.useMemo(() => projectionOf(ctx, sessionId), [sessionId]));

        React.useEffect(() => {
          if (catalogue !== null) return undefined;
          let cancelled = false;
          loadVisionIndex().then((index) => {
            if (!cancelled) setCatalogue(index);
          });
          return () => { cancelled = true; };
        }, [catalogue]);

        React.useEffect(() => {
          if (!open || directory === undefined || typeof directory.load !== 'function') return undefined;
          try {
            Promise.resolve(directory.load()).catch(() => { /* surfaced by the model seat */ });
          } catch (error) {
            logDebug('load', 'model catalog load failed:', String((error && error.message) || error));
          }
          return undefined;
        }, [open, directory]);

        // "×" hides the plaque until an image arrives again after a draft
        // without one, not for the rest of the page.
        React.useEffect(() => {
          const appeared = hasImage && !imageSeen.current;
          imageSeen.current = hasImage;
          if (appeared) setDismissed(false);
          if (!hasImage) setFailure(null);
        }, [hasImage]);

        const catalogueOptions = React.useMemo(() => {
          const rows = [];
          let gatewayVisionOnly = 0;
          let directoryModels = 0;
          if (catalogue !== null) {
            for (const entry of catalogue.values()) {
              if (entry && entry.vision === true && entry.harnessVision !== true) gatewayVisionOnly += 1;
            }
            const groups = directoryState && Array.isArray(directoryState.groups) ? directoryState.groups : [];
            for (const group of groups) {
              for (const model of Array.isArray(group.models) ? group.models : []) {
                directoryModels += 1;
                const entry = catalogue.get(model.id);
                // Offer only models the harness itself lets receive images, so
                // a switch actually enables sending the attached picture.
                if (entry === undefined || entry.vision !== true || entry.harnessVision !== true) continue;
                rows.push({
                  key: `${group.id}/${model.id}`,
                  provider: group.id,
                  modelId: model.id,
                  name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
                  reasoningEffort: model.reasoning ? model.reasoning.defaultEffort : undefined,
                  price: priceTextOf(entry),
                  rank: priceRankOf(entry),
                });
              }
            }
          }
          rows.sort(compareOptions);
          return { rows, gatewayVisionOnly, directoryModels };
        }, [catalogue, directoryState]);
        const options = catalogueOptions.rows;

        const selection = (projected && (projected.next || projected.lastUsed))
          || (directoryState ? directoryState.current : null)
          || null;
        const currentModel = selection && typeof selection.model === 'string' ? selection.model : undefined;
        const currentEntry = currentModel === undefined || catalogue === null ? undefined : catalogue.get(currentModel);

        // One named reason per render; the plaque is shown only for `ok`, and
        // for the hint below (`no-harness-vision-options`) so a live stand can
        // tell the plugin is running even when nothing can be offered.
        let reason = 'ok';
        if (sessionId === undefined) reason = 'no-session';
        else if (noInputStore) reason = 'no-input-store';
        else if (attachments.blocked) reason = attachments.reason;
        else if (!hasImage) reason = 'no-images';
        else if (catalogue === null) {
          reason = lastCatalogueFailure === null ? 'catalogue-loading' : `catalogue-failed:${lastCatalogueFailure}`;
        } else if (currentModel === undefined) reason = 'no-current-model';
        // Already usable: the gateway knows images AND the harness allows them.
        else if (currentEntry !== undefined && currentEntry.vision === true && currentEntry.harnessVision === true) {
          reason = 'current-model-vision';
        } else if (dismissed) reason = 'dismissed';
        else if (options.length === 0 && catalogueOptions.gatewayVisionOnly === 0) reason = 'no-harness-vision-options';

        const context = {
          sessionId: typeof sessionId === 'string' ? sessionId.slice(0, 8) : null,
          attachmentIds: attachments.ids.length,
          images: imageCount,
          resolved: resolvedKinds.length,
          kinds: resolvedKinds,
          currentModel: currentModel === undefined ? null : currentModel,
          entry: currentEntry === undefined
            ? 'undefined'
            : { vision: currentEntry.vision === true, harnessVision: currentEntry.harnessVision === true },
          options: options.length,
          directoryModels: catalogueOptions.directoryModels,
          gatewayVisionOnly: catalogueOptions.gatewayVisionOnly,
          catalogue: catalogue === null ? null : catalogue.size,
          catalogueFailure: lastCatalogueFailure,
          dismissed,
        };

        // Hint only: an image is attached and the current model is not
        // vision-capable, but the config offers no harness-vision model.
        const showHint = reason === 'no-harness-vision-options'
          && hasImage
          && catalogue !== null
          && currentModel !== undefined;
        const showPlaque = reason === 'ok' || showHint;

        // `loggedReason` (not `logDebug`'s page-wide Set) is the gate: the same
        // reason stays quiet, a changed reason speaks again.
        if (loggedReason.current !== reason) {
          loggedReason.current = reason;
          reasonLogSeq += 1;
          logDebug(`reason:${reasonLogSeq}:${reason}`, reason, Object.assign({ shown: showPlaque }, context));
        }

        if (!showPlaque) return null;

        const needle = query.trim().toLowerCase();
        const visibleOptions = needle === ''
          ? options
          : options.filter((option) => option.name.toLowerCase().includes(needle)
            || option.modelId.toLowerCase().includes(needle));

        const reportFailure = (error) => {
          const code = error && typeof error === 'object' ? error.code : undefined;
          setFailure(code === 'session/writer-held'
            ? 'Сессия занята другим писателем — модель не переключена'
            : 'Не удалось переключить модель');
          if (typeof console !== 'undefined' && typeof console.debug === 'function') {
            console.debug('[closerouter-vision-picker] model switch failed:', error);
          }
        };

        const switchTo = (option) => {
          setFailure(null);
          const picked = { provider: option.provider, model: option.modelId };
          if (option.reasoningEffort !== undefined) picked.reasoningEffort = option.reasoningEffort;
          // Both faces answer with a { ok, error } envelope instead of rejecting,
          // so a refusal keeps the list open and explains itself.
          const settle = (result) => {
            if (result && result.ok === false) {
              reportFailure(result.error);
              return;
            }
            setOpen(false);
            setQuery('');
          };
          try {
            if (directory !== undefined && typeof directory.select === 'function') {
              Promise.resolve(directory.select(picked)).then(settle).catch(reportFailure);
              return;
            }
            const remote = ctx.get('remote');
            const face = remote && remote.session;
            if (face && typeof face.selectModel === 'function') {
              const request = {
                sessionId,
                provider: option.provider,
                model: option.modelId,
              };
              if (option.reasoningEffort !== undefined) request.reasoningEffort = option.reasoningEffort;
              Promise.resolve(face.selectModel(request)).then(settle).catch(reportFailure);
              return;
            }
            reportFailure(new Error('no model switch API available'));
          } catch (error) {
            reportFailure(error);
          }
        };

        const plaque = h(
          'div',
          {
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: '4px',
              maxWidth: '100%',
              height: '24px',
              padding: '0 4px 0 8px',
              border: '1px solid currentColor',
              borderRadius: '999px',
              color: 'inherit',
              fontSize: '11px',
              lineHeight: 1,
              opacity: 0.75,
            },
          },
          h(
            'button',
            {
              type: 'button',
              title: open ? 'Свернуть список' : 'Показать модели с поддержкой изображений',
              'aria-expanded': open,
              onClick: () => { setFailure(null); setOpen((value) => !value); },
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                minWidth: 0,
                padding: 0,
                border: 'none',
                background: 'transparent',
                color: 'inherit',
                font: 'inherit',
                fontSize: '11px',
                lineHeight: 1,
                cursor: 'pointer',
              },
            },
            h('span', {
              'aria-hidden': true,
              style: {
                flex: '0 0 auto',
                width: '6px',
                height: '6px',
                borderRadius: '50%',
                background: failure === null ? 'currentColor' : 'var(--dsw-alias-state-error-primary, currentColor)',
                opacity: 0.9,
              },
            }),
            h(
              'span',
              {
                style: {
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  color: failure === null ? 'inherit' : 'var(--dsw-alias-state-error-primary, inherit)',
                },
              },
              failure !== null
                ? failure
                : open
                  ? 'Модели с поддержкой изображений'
                  : showHint
                    ? 'Модель не видит картинки, но подходящих моделей в конфиге нет'
                    : 'Модель не видит картинки — выберите модель с поддержкой изображений',
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              title: 'Скрыть на время',
              'aria-label': 'Скрыть на время',
              onClick: () => { setDismissed(true); setOpen(false); },
              style: {
                flex: '0 0 auto',
                width: '16px',
                height: '16px',
                padding: 0,
                border: 'none',
                borderRadius: '50%',
                background: 'transparent',
                color: 'inherit',
                font: 'inherit',
                fontSize: '11px',
                lineHeight: 1,
                opacity: 0.7,
                cursor: 'pointer',
              },
            },
            '×',
          ),
        );

        const panel = h(
          'div',
          {
            style: {
              boxSizing: 'border-box',
              display: 'flex',
              flexDirection: 'column',
              gap: '3px',
              width: 'min(560px, calc(100vw - 48px))',
              marginTop: '4px',
              padding: '4px',
              border: '1px solid var(--dsw-alias-border-l1, currentColor)',
              borderRadius: 'var(--dsw-radius-md, 8px)',
              background: 'var(--dsw-specific-input-major, Canvas)',
              color: 'var(--dsw-alias-label-primary, inherit)',
              boxShadow: 'var(--dsw-elevation-prominent, none)',
              fontSize: '12px',
              lineHeight: 1.3,
              textAlign: 'left',
            },
          },
          h('input', {
            type: 'search',
            value: query,
            placeholder: 'Поиск по имени или id',
            autoFocus: true,
            onChange: (event) => setQuery(event.target.value),
            style: {
              boxSizing: 'border-box',
              width: '100%',
              padding: '4px 7px',
              border: '1px solid var(--dsw-alias-border-l2, currentColor)',
              borderRadius: 'var(--dsw-radius-sm, 6px)',
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
              fontSize: '11px',
              lineHeight: 1.4,
            },
          }),
          h(
            'div',
            {
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: '1px',
                maxHeight: '260px',
                overflowY: 'auto',
              },
            },
            options.length === 0
              ? h(
                'div',
                { style: { padding: '6px 7px', opacity: 0.8, fontSize: '11px' } },
                // Unreachable before the diagnostics: this state used to return
                // null, so the plaque can now explain itself here as well.
                catalogueOptions.gatewayVisionOnly === 0
                  ? 'Моделей с поддержкой изображений в конфиге DSH нет — каталог шлюза их не знает'
                  : `Картинки умеют ${catalogueOptions.gatewayVisionOnly} ${modelsWord(catalogueOptions.gatewayVisionOnly)}, `
                    + 'но они не включены в конфиг DSH — примените apply_cordis_input_patch.ps1',
              )
              : visibleOptions.length === 0
              ? h(
                'div',
                { style: { padding: '6px 7px', opacity: 0.7, fontSize: '11px' } },
                'Ничего не найдено',
              )
              : visibleOptions.map((option) => h(
                'button',
                {
                  key: option.key,
                  type: 'button',
                  title: `${option.key} · ${option.price}`,
                  onMouseEnter: () => setHoverId(option.key),
                  onMouseLeave: () => setHoverId((value) => (value === option.key ? null : value)),
                  onClick: () => switchTo(option),
                  style: {
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'stretch',
                    gap: '1px',
                    width: '100%',
                    padding: '5px 7px',
                    border: 'none',
                    borderRadius: 'var(--dsw-radius-md, 6px)',
                    background: hoverId === option.key
                      ? 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.14))'
                      : 'transparent',
                    color: 'inherit',
                    font: 'inherit',
                    fontSize: '12px',
                    lineHeight: 1.3,
                    textAlign: 'left',
                    cursor: 'pointer',
                  },
                },
                h(
                  'span',
                  { style: { display: 'flex', alignItems: 'baseline', gap: '6px', minWidth: 0 } },
                  h(
                    'span',
                    { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                    option.name,
                  ),
                  h(
                    'span',
                    {
                      style: {
                        flex: '0 1 auto',
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        opacity: 0.55,
                        fontSize: '10px',
                      },
                    },
                    option.modelId,
                  ),
                ),
                h('span', { style: { opacity: 0.7, fontSize: '10px' } }, option.price),
              )),
          ),
        );

        return h(
          'div',
          {
            style: {
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              maxWidth: '100%',
              fontSize: '11px',
              lineHeight: 1.2,
            },
          },
          plaque,
          open ? panel : null,
        );
      };
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = [
          { name: 'conversation.composer.dock', order: 60 },
        ];
        for (const slot of slots) {
          try {
            ctx.slots.inject(slot.name, () =>
              ctx.slots.register(
                {
                  name: slot.name,
                  id: 'closerouter-balance',
                  order: slot.order,
                },
                BalanceChip,
              ),
            );
          } catch (error) {
            // A slot this build does not publish leaves the tools unaffected.
            if (typeof console !== 'undefined') {
              console.warn('[closerouter-billing] slot unavailable:', slot.name, error);
            }
          }
        }

        // Second entry in the same dock: the image-model picker.
        try {
          ctx.slots.inject('conversation.composer.dock', () =>
            ctx.slots.register(
              {
                name: 'conversation.composer.dock',
                id: 'closerouter-vision-picker',
                order: 61,
                // Same occupant form as the bundled queue dock: the dock passes
                // no owner props, so the session is known only here.
                inject: (sessionId) => ({
                  sessionId,
                  inputState: inputStoreOf(ctx, sessionId),
                }),
              },
              createVisionPicker(ctx),
            ),
          );
        } catch (error) {
          if (typeof console !== 'undefined') {
            console.warn('[closerouter-vision-picker] slot unavailable: conversation.composer.dock', error);
          }
        }
      },
    };
  },
});
