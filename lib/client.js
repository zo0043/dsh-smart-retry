// dsh-smart-retry — browser half (client plugin bundle).
//
// Loaded by dsh-client-modules at /plugins/dsh-smart-retry/client.js and
// executed through the vendored cordis Loader's lazy-CJS module table
// (window.__ModuleLoader__.load). The factory body is plain CJS; require() is
// resolved against the shell's module table, the same shape the shipped ui-*
// bundles emit.
//
// This half registers the "智能重试" configuration page (plugins.row.config
// slot) and reads and writes through the Host-owned config form the page hands
// it: `form.state` is the resolved value plus the revision every write fences
// on, and `form.mutate` applies the patch. The plugin keeps no second copy of
// validation, revision, or recovery policy.
//
// The form is a plain layout over that value, so nothing here can drift from
// what the retry engine actually reads.
window.__ModuleLoader__.load({
	id: 'dsh-smart-retry',
	factory: (require) => {
		var module = { exports: {} }
		var exports = module.exports
		Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

		const react = require('react')
		const h = react.createElement

		/** Fields this page lays out as rows, with their caption and control kind. */
		const SCALARS = [
			['enabled', '启用智能重试', 'boolean'],
			['maxRetries', '每步最多重试次数', 'int'],
			['initialDelayMs', '首次退避（毫秒）', 'number'],
			['maxDelayMs', '单次退避上限（毫秒）', 'number'],
			['jitterRatio', '抖动比例（0–1）', 'number'],
			['respectRetryAfter', '尊重上游 Retry-After', 'boolean'],
		]
		/** Keys the Host accepts on a rule; anything else is refused rather than dropped. */
		const RULE_KEYS = ['label', 'upstreamCodes', 'messagePatterns', 'codes', 'statuses', 'action', 'maxRetries', 'initialDelayMs', 'maxDelayMs']
		/** Locale namespace shared by the dictionaries and the slot label. */
		const NS = 'smart-retry'

		/**
		 * Turn the Host's resolved configuration into the shape the page edits.
		 *
		 * The Host already filled in every default, so the page never invents a
		 * value. `rules` empty means the built-in defaults are what runs, which the
		 * page shows as such instead of materialising them as custom rules.
		 */
		function viewOf(value) {
			const source = value ?? {}
			const rules = Array.isArray(source.rules) ? source.rules : []
			return {
				enabled: source.enabled !== false,
				mode: source.mode === 'exclusive' ? 'exclusive' : 'supplement',
				providers: Array.isArray(source.providers) ? [...source.providers] : [],
				emitRetryEvents: source.emitRetryEvents !== false,
				maxRetries: typeof source.maxRetries === 'number' ? source.maxRetries : 8,
				initialDelayMs: typeof source.initialDelayMs === 'number' ? source.initialDelayMs : 2000,
				maxDelayMs: typeof source.maxDelayMs === 'number' ? source.maxDelayMs : 60000,
				jitterRatio: typeof source.jitterRatio === 'number' ? source.jitterRatio : 0.2,
				respectRetryAfter: source.respectRetryAfter !== false,
				usingDefaults: rules.length === 0,
				rules: rules.map((rule, index) => ({
					label: typeof rule?.label === 'string' && rule.label !== '' ? rule.label : `rule ${index + 1}`,
					upstreamCodes: [...(rule?.upstreamCodes ?? [])],
					messagePatterns: [...(rule?.messagePatterns ?? [])],
					codes: [...(rule?.codes ?? [])],
					statuses: [...(rule?.statuses ?? [])],
					action: rule?.action === 'fail' ? 'fail' : 'retry',
					...(rule?.maxRetries === undefined ? {} : { maxRetries: rule.maxRetries }),
					...(rule?.initialDelayMs === undefined ? {} : { initialDelayMs: rule.initialDelayMs }),
					...(rule?.maxDelayMs === undefined ? {} : { maxDelayMs: rule.maxDelayMs }),
				})),
			}
		}

		/** One rule as the Host stores it: only known keys, arrays trimmed. */
		function rulePayload(rule, index) {
			const clean = list => (list ?? []).map(entry => String(entry).trim()).filter(entry => entry !== '')
			const out = {
				label: typeof rule.label === 'string' && rule.label.trim() !== '' ? rule.label.trim() : `rule ${index + 1}`,
				upstreamCodes: clean(rule.upstreamCodes),
				messagePatterns: clean(rule.messagePatterns),
				codes: clean(rule.codes),
				statuses: (rule.statuses ?? []).filter(n => Number.isInteger(n) && n >= 100 && n <= 599),
				action: rule.action === 'fail' ? 'fail' : 'retry',
			}
			for (const key of ['maxRetries', 'initialDelayMs', 'maxDelayMs']) {
				if (typeof rule[key] === 'number' && Number.isFinite(rule[key])) out[key] = rule[key]
			}
			return out
		}

		const styles = {
			wrap: { display: 'flex', flexDirection: 'column', gap: 20, padding: '4px 0 24px' },
			title: { fontSize: 18, fontWeight: 500, margin: '0 0 2px' },
			hint: { fontSize: 12, lineHeight: '18px', opacity: 0.65, margin: 0 },
			card: {
				border: '0.5px solid var(--dsw-alias-border-l2)',
				borderRadius: 14,
				padding: '4px 16px',
			},
			row: {
				display: 'flex',
				alignItems: 'center',
				justifyContent: 'space-between',
				gap: 16,
				padding: '12px 0',
				borderBottom: '0.5px solid var(--dsw-alias-border-l2)',
			},
			rowLast: { borderBottom: 'none' },
			label: { fontSize: 14 },
			sub: { fontSize: 12, opacity: 0.6, marginTop: 2 },
			input: {
				width: 120,
				height: 30,
				padding: '0 8px',
				borderRadius: 8,
				border: '0.5px solid var(--dsw-alias-border-l2)',
				background: 'var(--dsw-alias-bg-layer-2)',
				color: 'inherit',
				fontFamily: 'inherit',
				fontSize: 13,
			},
			rule: {
				border: '0.5px solid var(--dsw-alias-border-l2)',
				borderRadius: 12,
				padding: '10px 12px',
				marginBottom: 10,
				display: 'flex',
				flexDirection: 'column',
				gap: 8,
			},
			ruleHead: { display: 'flex', alignItems: 'center', gap: 8 },
			ruleLabel: {
				flex: 1,
				height: 28,
				padding: '0 8px',
				borderRadius: 8,
				border: '0.5px solid var(--dsw-alias-border-l2)',
				background: 'transparent',
				color: 'inherit',
				fontFamily: 'inherit',
				fontSize: 13,
			},
			codeArea: {
				width: '100%',
				boxSizing: 'border-box',
				minHeight: 44,
				padding: '6px 8px',
				borderRadius: 8,
				border: '0.5px solid var(--dsw-alias-border-l2)',
				background: 'transparent',
				color: 'inherit',
				fontFamily: 'var(--ds-font-family-code, monospace)',
				fontSize: 12,
				resize: 'vertical',
			},
			tag: {
				display: 'inline-block',
				padding: '1px 8px',
				borderRadius: 999,
				fontSize: 11,
				lineHeight: '18px',
			},
			btn: {
				height: 30,
				padding: '0 12px',
				borderRadius: 8,
				border: '0.5px solid var(--dsw-alias-border-l2)',
				background: 'transparent',
				color: 'inherit',
				cursor: 'pointer',
				fontSize: 13,
				fontFamily: 'inherit',
			},
			btnPrimary: {
				height: 32,
				padding: '0 16px',
				borderRadius: 8,
				border: 'none',
				background: 'var(--dsw-alias-brand-primary)',
				color: '#fff',
				cursor: 'pointer',
				fontSize: 13,
				fontFamily: 'inherit',
			},
			error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 12 },
		}

		function Toggle({ checked, disabled, onChange, name, id }) {
			return h('input', {
				type: 'checkbox',
				name,
				id,
				checked: checked === true,
				disabled,
				onChange: (e) => onChange(e.target.checked),
				style: { width: 18, height: 18, cursor: disabled ? 'default' : 'pointer' },
			})
		}

		/** Preserve unfinished lines while editing. The Host trims on save. */
		function lines(text) {
			return String(text).split('\n')
		}

		/**
		 * Compare the edited rules with the baseline. A reference check would call
		 * them changed even after the user undid every edit, which would then write
		 * the built-in defaults into the profile as if they were custom rules.
		 */
		function sameRules(a, b) {
			return JSON.stringify(a) === JSON.stringify(b)
		}

		/** Local pre-flight so a bad form never makes a round trip just to fail. */
		function validateDraft(draft, t) {
			if (!Number.isInteger(draft.maxRetries) || draft.maxRetries < 0 || draft.maxRetries > 1000) {
				return `${t('invalidScalar')} maxRetries (0–1000)`
			}
			for (const [key, max] of [['initialDelayMs', 3600000], ['maxDelayMs', 3600000]]) {
				const value = draft[key]
				if (!Number.isFinite(value) || value < 1 || value > max) {
					return `${t('invalidScalar')} ${key} (1–${max})`
				}
			}
			if (!Number.isFinite(draft.jitterRatio) || draft.jitterRatio < 0 || draft.jitterRatio > 1) {
				return `${t('invalidScalar')} jitterRatio (0–1)`
			}
			for (let index = 0; index < draft.rules.length; index += 1) {
				const rule = draft.rules[index]
				const filled = list => (list ?? []).some(entry => String(entry).trim() !== '')
				if (!filled(rule.upstreamCodes) && !filled(rule.messagePatterns)) {
					return `${t('invalidRule')} ${index + 1}`
				}
			}
			return null
		}

		function RuleEditor({ rule, index, disabled, onChange, onRemove, position }) {
			const set = (patch) => onChange(index, { ...rule, ...patch })
			// Six rows look identical; every control names its own rule so a
			// screen reader can tell them apart.
			const ordinal = position + 1
			const badge = rule.action === 'retry'
				? { background: 'var(--dsw-alias-state-business-primary, #2f6bff22)', color: 'var(--dsw-alias-brand-primary)' }
				: { background: 'var(--dsw-alias-state-error-primary, #d93f3f22)', color: 'var(--dsw-alias-state-error-primary)' }
			return h('div', { style: styles.rule }, [
				h('div', { key: 'head', style: styles.ruleHead }, [
					h('span', {
						key: 'tag',
						style: { ...styles.tag, ...badge },
					}, rule.action === 'retry' ? '重试' : '不重试'),
					h('input', {
						key: 'label',
						id: `smart-retry-rule-${index}-label`,
						'aria-label': `第 ${ordinal} 条规则名称`,
						style: styles.ruleLabel,
						value: rule.label,
						disabled,
						placeholder: '规则名称',
						onChange: (e) => set({ label: e.target.value }),
					}),
					h('select', {
						key: 'action',
						id: `smart-retry-rule-${index}-action`,
						'aria-label': `第 ${ordinal} 条规则匹配后的动作`,
						style: { ...styles.input, width: 96 },
						value: rule.action,
						disabled,
						onChange: (e) => set({ action: e.target.value }),
					}, [
						h('option', { key: 'r', value: 'retry' }, '重试'),
						h('option', { key: 'f', value: 'fail' }, '不重试'),
					]),
					h('button', {
						key: 'rm',
						type: 'button',
						style: styles.btn,
						disabled,
						onClick: () => onRemove(index),
						title: '删除这条规则',
					}, '删除'),
				]),
				h('div', { key: 'codes' }, [
					h('label', { key: 'l', htmlFor: `smart-retry-rule-${index}-upstream`, style: styles.sub }, `第 ${ordinal} 条规则的上游错误码 upstreamCodes（每行一个，最关键）`),
					h('textarea', {
						key: 't',
						id: `smart-retry-rule-${index}-upstream`,
						style: styles.codeArea,
						value: rule.upstreamCodes.join('\n'),
						disabled,
						placeholder: 'no_available_candidate',
						onChange: (e) => set({ upstreamCodes: lines(e.target.value) }),
					}),
				]),
				h('div', { key: 'pat' }, [
					h('label', { key: 'l', htmlFor: `smart-retry-rule-${index}-message`, style: styles.sub }, `第 ${ordinal} 条规则的报错文本子串 messagePatterns（每行一个，可选）`),
					h('textarea', {
						key: 't',
						id: `smart-retry-rule-${index}-message`,
						style: styles.codeArea,
						value: rule.messagePatterns.join('\n'),
						disabled,
						placeholder: 'no active step plan subscription',
						onChange: (e) => set({ messagePatterns: lines(e.target.value) }),
					}),
				]),
			])
		}

		function SectionView({ controller, t, view, form }) {
			// Hooks must run in the same order on every render, so they precede the
			// view branches below; `plugins.row.config` asks for both `summary` and
			// `page` from the same component.
			const hostState = form === undefined ? null : form.state
			const [edit, setEdit] = react.useState(null)
			const [progress, setProgress] = react.useState({ saving: false, error: null })

			// Summaries must stay one short line.
			if (view === 'summary') return h('span', null, t('summary'))

			const baseValue = hostState === null || hostState.status !== 'ready' ? null : hostState.value
			const base = baseValue === null ? null : viewOf(baseValue)
			if (base === null) {
				return h('div', { style: styles.wrap }, hostState !== null && hostState.status === 'unavailable'
					? `${t('loadFailed')}: ${t('notExposed')}`
					: t('loading'))
			}
			const snapshot = { view: base, writable: hostState.writable === true, saving: progress.saving, error: progress.error }
			// The Host snapshot object is the baseline key: it is replaced on a new
			// read, and stays identical across local renders (a fresh derived view
			// would break the comparison and silently drop every edit).
			const draft = edit?.base === baseValue ? edit.draft : base

			const disabled = !snapshot.writable || snapshot.saving
			// Functional updates: two edits fired in one tick must both survive.
			const mutate = (fn) => setEdit(prev => {
				const current = prev?.base === baseValue ? prev.draft : base
				return { base: baseValue, draft: fn(current) }
			})
			const patch = (p) => mutate(current => ({ ...current, ...p }))
			const editRule = (index, next) => {
				mutate(current => {
					const rules = current.rules.slice()
					rules[index] = next
					return { ...current, rules }
				})
			}
			const removeRule = (index) => {
				mutate(current => {
					const rules = current.rules.slice()
					rules.splice(index, 1)
					return { ...current, rules }
				})
			}
			const addRule = () => mutate(current => ({
				...current,
				rules: [...current.rules, {
					label: `rule ${current.rules.length + 1}`,
					upstreamCodes: [],
					messagePatterns: [],
					codes: [],
					statuses: [],
					action: 'retry',
				}],
			}))
			const rulesChanged = !sameRules(draft.rules, snapshot.view.rules)
			const validationError = validateDraft(draft, t)

			const rows = SCALARS.map(([key, label, kind], i) => h('div', {
				key,
				style: i === SCALARS.length - 1 ? { ...styles.row, ...styles.rowLast } : styles.row,
			}, [
				h('label', { key: 'l', htmlFor: `smart-retry-${key}`, style: { ...styles.label, cursor: 'pointer' } }, label),
				kind === 'boolean'
					? h(Toggle, {
						key: 'c',
						name: key,
						id: `smart-retry-${key}`,
						checked: draft[key],
						disabled,
						onChange: (v) => patch({ [key]: v }),
					})
					: h('input', {
						key: 'i',
						id: `smart-retry-${key}`,
						name: key,
						type: 'number',
						style: styles.input,
						value: draft[key],
						disabled,
						step: kind === 'int' ? 1 : 'any',
						// A label click lands focus here; without this an arrow
						// press would silently step a budget the person never
						// meant to change.
						onKeyDown: (e) => {
							if (e.key === 'ArrowUp' || e.key === 'ArrowDown') e.preventDefault()
						},
						onChange: (e) => {
							const n = Number(e.target.value)
							if (Number.isFinite(n)) patch({ [key]: n })
						},
					}),
			]))

			// Who owns retry: this plugin only answers for matched rules
			// (supplement), or it takes over the budget and terminal decisions
			// (exclusive). Kept beside the scalars so the choice is explicit.
			// Exclusive decides every failure, including the ones no rule matches;
			// say so where the choice is made instead of surprising the user later.
			const modeRow = h('div', { key: 'mode', style: styles.row }, [
				h('label', { key: 'l', htmlFor: 'smart-retry-mode', style: { ...styles.label, cursor: 'pointer' } }, t('mode')),
				h('select', {
					key: 's',
					id: 'smart-retry-mode',
					name: 'mode',
					style: { ...styles.input, width: 180 },
					value: draft.mode,
					disabled,
					onChange: (e) => patch({ mode: e.target.value }),
				}, [
					h('option', { key: 's', value: 'supplement' }, t('modeSupplement')),
					h('option', { key: 'e', value: 'exclusive' }, t('modeExclusive')),
				]),
			])
			const modeWarning = draft.mode === 'exclusive'
				? h('p', { key: 'exclusiveWarning', style: { ...styles.hint, margin: '0 0 8px' } }, t('exclusiveWarning'))
				: null
			const eventsRow = h('div', { key: 'emitRetryEvents', style: { ...styles.row, ...styles.rowLast } }, [
				h('label', { key: 'l', htmlFor: 'smart-retry-emitRetryEvents', style: { ...styles.label, cursor: 'pointer' } }, t('emitRetryEvents')),
				h(Toggle, {
					key: 'c',
					name: 'emitRetryEvents',
					id: 'smart-retry-emitRetryEvents',
					checked: draft.emitRetryEvents,
					disabled,
					onChange: (v) => patch({ emitRetryEvents: v }),
				}),
			])

			return h('div', { style: styles.wrap }, [
				h('div', { key: 'hd' }, [
					h('h2', { key: 't', style: styles.title }, t('title')),
					h('p', { key: 'h', style: styles.hint }, t('intro')),
				]),
				validationError !== null || snapshot.error !== null
					? h('div', { key: 'err', style: styles.error }, validationError ?? snapshot.error)
					: null,
				h('div', { key: 'scalars', style: styles.card }, [modeRow, modeWarning, eventsRow, ...rows]),
				h('div', { key: 'rules' }, [
					h('div', { key: 'rh', style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 } }, [
						h('div', { key: 'l', style: { ...styles.label, flex: 1 } }, t('rules')),
						snapshot.view.usingDefaults && !rulesChanged
							? h('span', { key: 'd', style: { ...styles.tag, background: 'var(--dsw-alias-border-l2)' } }, t('usingDefaults'))
							: null,
					]),
					h('p', { key: 'hint', style: { ...styles.hint, marginBottom: 10 } }, t('rulesHint')),
					...draft.rules.map((rule, index) => h(RuleEditor, {
						key: index,
						rule,
						index,
						position: index,
						disabled,
						onChange: editRule,
						onRemove: removeRule,
					})),
					h('button', {
						key: 'add',
						type: 'button',
						style: styles.btn,
						disabled,
						onClick: addRule,
					}, `+ ${t('addRule')}`),
				]),
				h('div', { key: 'actions', style: { display: 'flex', gap: 8, alignItems: 'center' } }, [
					h('button', {
						key: 'save',
						type: 'button',
						style: { ...styles.btnPrimary, opacity: disabled || validationError !== null ? 0.6 : 1 },
						disabled: disabled || validationError !== null,
						onClick: () => {
							if (disabled || validationError !== null) return
							// Send only what changed: an untouched field keeps whatever
							// the profile already stores, including values set by hand.
							const ops = []
							for (const key of ['enabled', 'mode', 'providers', 'emitRetryEvents',
								'maxRetries', 'initialDelayMs', 'maxDelayMs', 'jitterRatio', 'respectRetryAfter']) {
								if (JSON.stringify(draft[key]) === JSON.stringify(base[key])) continue
								ops.push({ op: 'set', path: [key], value: draft[key] })
							}
							if (rulesChanged) {
								ops.push({ op: 'set', path: ['rules'], value: draft.rules.map(rulePayload) })
							}
							if (ops.length === 0) return
							setProgress({ saving: true, error: null })
							Promise.resolve(form.mutate(ops, form.state.revision)).then((accepted) => {
								setProgress({ saving: false, error: accepted ? null : t('saveFailed') })
								if (accepted) setEdit(null)
							}, (error) => {
								setProgress({ saving: false, error: error instanceof Error ? error.message : String(error) })
							})
						},
					}, snapshot.saving ? t('saving') : t('save')),
					h('button', {
						key: 'reset',
						type: 'button',
						style: styles.btn,
						disabled: disabled,
						onClick: () => setEdit(null),
					}, t('revert')),
					!snapshot.writable
						? h('span', { key: 'ro', style: styles.hint }, t('readOnly'))
						: null,
				]),
			])
		}

		function latestCaptureSequence(chat, turn) {
			if (chat.timeline.turnOrder.at(-1) !== turn) return null
			for (const key of chat.locations.getTurn(turn)) {
				const node = chat.nodes.get(key)
				if (node?.kind !== 'turn-error') continue
				const { code, message, seq } = node.data
				const requestCode = /^(AUTH|INVALID_CREDENTIAL|INVALID_REQUEST|PI_AI_ERROR|SERVER|RATE_LIMIT|QUOTA|ACCOUNT_QUOTA|TIMEOUT|TRANSPORT|STREAM_CLOSED|EMPTY_RESPONSE|INVALID_RESPONSE|MALFORMED_RESPONSE|HTTP_[45]\d\d)$/.test(code ?? '')
				if (requestCode || /\bAPI error\s*\(\s*[45]\d\d\s*\)|^[45]\d\d\b/.test(message ?? '')) return seq
			}
			return null
		}

		function CaptureButton({ turn, useChat, useAccess, capture, t }) {
			const seq = useChat(chat => latestCaptureSequence(chat, turn.turn))
			const allowed = useAccess('commands/execute')
			const [state, setState] = react.useState('ready')
			const busy = react.useRef(false)
			if (seq === null || !allowed) return null
			async function submit() {
				if (busy.current || state === 'sent') return
				busy.current = true
				setState('saving')
				try {
					setState(await capture(seq) ? 'sent' : 'failed')
				} catch {
					setState('failed')
				} finally {
					busy.current = false
				}
			}
			return h('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, margin: '4px 0' } },
				h('button', {
					type: 'button', onClick: submit, disabled: state === 'saving' || state === 'sent',
					style: styles.btn, 'aria-busy': state === 'saving',
				}, t(state === 'saving' ? 'saving' : state === 'sent' ? 'captureSent' : 'capture')),
				state === 'failed' ? h('span', { role: 'alert', style: styles.error }, t('captureFailed')) : null)
		}

		/** Dictionaries. Kept inline so the section renders without a locale round trip. */
		const zh = {
			nav: '智能重试',
			summary: '按上游错误码决定是否重试的插件，可在这里调整规则。',
			title: '智能重试',
			intro: '按上游返回体里的错误码决定是否重试：真密钥错快速失败，上游无通道则退避重试。改动保存后立即生效。',
			loading: '正在读取配置…',
			loadFailed: '读取失败',
			notExposed: '宿主未向本页开放该配置',
			saveFailed: '保存被宿主拒绝，已重新读取当前配置',
			reload: '重试读取',
			rules: '判定规则（从上到下匹配，第一条命中即生效）',
			rulesHint: '终态规则请放在前面，否则同一状态码下的瞬时错误可能被误判。',
			usingDefaults: '当前使用内置默认规则',
			addRule: '添加规则',
			save: '保存',
			saving: '保存中…',
			revert: '撤销改动',
			readOnly: '当前宿主无法保存设置',
			invalidScalar: '数值超出允许范围：',
			invalidRule: '规则至少要填一条上游错误码或报错文本，第几条：',
			mode: '重试归属',
			exclusiveWarning: '接管模式下，未被任何规则命中的失败（如限流 429、超时、断连）不会重试，原生重试也不再兜底。',
			emitRetryEventsHint: '',
			modeSupplement: '补充原生重试',
			modeExclusive: '由本插件接管',
			emitRetryEvents: '在对话里显示重试进度',
			capture: '加入重试规则并继续',
			captureSent: '已发送 go on',
			captureFailed: '操作未完成，请查看会话中的命令结果。',
		}
		const en = {
			nav: 'Smart retry',
			summary: 'Retry by upstream error code; tune the rules here.',
			title: 'Smart retry',
			intro: 'Decide whether to retry from the upstream error code in the response body: a bad API key fails fast, a missing upstream channel backs off and retries. Saves apply immediately.',
			loading: 'Loading configuration…',
			loadFailed: 'Could not load',
			notExposed: 'this host does not expose that configuration to this page',
			saveFailed: 'The host refused the save; the current configuration was reloaded',
			reload: 'Retry',
			rules: 'Rules (top to bottom, first match wins)',
			rulesHint: 'Keep terminal rules first, or a transient error behind the same status may be misread.',
			usingDefaults: 'Built-in defaults in effect',
			addRule: 'Add rule',
			save: 'Save',
			saving: 'Saving…',
			revert: 'Revert',
			readOnly: 'This host cannot persist settings',
			invalidScalar: 'Out of range:',
			invalidRule: 'Rule needs an error code or message text:',
			mode: 'Retry ownership',
			exclusiveWarning: 'In takeover mode a failure that matches no rule — rate limit 429, a timeout, a dropped connection — is not retried, and the native policy no longer covers it either.',
			emitRetryEventsHint: '',
			modeSupplement: 'Supplement native retry',
			modeExclusive: 'Take over here',
			emitRetryEvents: 'Show retry progress in the chat',
			capture: 'Add retry rule and continue',
			captureSent: 'Sent go on',
			captureFailed: 'Could not complete the action. Check the command result in this chat.',
		}

		/** Required services (cordis fiber inject). */
		const inject = ['slots', 'locale']

		/**
		 * Register the dictionaries and the settings section.
		 * @param ctx - client root context.
		 */
		function apply(ctx) {
			// Both services must be present before either is touched: the root
			// context rejects a property read whose service is not declared, so the
			// dictionaries register inside the same injection as the slot.
			ctx.inject(['slots', 'locale'], (scope) => {
				const t = scope.locale.bind(NS)
				scope.effect(() => scope.locale.register(NS, { zh, en }), 'dsh-smart-retry: dictionaries')
				// `plugins.row.config` is the slot that gives a bundle row on the
				// Plugins page its own "configure" control, opening this view as the
				// row's page. It is keyed by `<package name>#<row id>` exactly as the
				// bundle's patch declares that row. (`settings.section` would only
				// surface inside the Settings modal; `plugins.item` is reserved for
				// shipped official plugins.)
				scope.slots.inject('plugins.row.config', () => scope.slots.register({
					name: 'plugins.row.config',
					key: 'dsh-smart-retry#smart-retry',
					id: 'dsh-smart-retry',
					order: 60,
					label: () => t('nav'),
					inject: () => ({ t }),
				}, SectionView))
				let mounted = false
				function disposeHandle(handle) {
					if (typeof handle === 'function') return handle()
					if (handle && typeof handle.dispose === 'function') return handle.dispose()
				}
				function mountCapture(commandsScope) {
					if (mounted) return
					mounted = true
					let handle
					try {
						handle = scope.slots.inject('conversation.chat.turnTail', () => scope.slots.register({
							name: 'conversation.chat.turnTail',
							id: 'smart-retry-capture',
							order: 5,
							inject: sessionId => ({
								t,
								async capture(seq) {
									const result = await commandsScope.remote.commands.execute(sessionId, `/smart-retry-capture ${seq}`, [])
									return result.ok && result.value?.result.kind === 'success'
								},
							}),
						}, CaptureButton))
					} catch (error) {
						mounted = false
						throw error
					}
					let disposed = false
					const cleanup = () => {
						if (disposed) return
						disposed = true
						mounted = false
						return disposeHandle(handle)
					}
					if (typeof commandsScope?.effect === 'function') {
						commandsScope.effect(() => cleanup, 'dsh-smart-retry: capture slot')
					} else if (typeof scope.effect === 'function') {
						scope.effect(() => cleanup, 'dsh-smart-retry: capture slot')
					}
				}
				// Support both DSH 0.4 (`remote:commands`) and DSH 0.3 (`remote.commands`).
				// Guarded by `mounted` so DSH 0.4 runtimes that normalize `.` to `:` and fire
				// both callbacks still register `smart-retry-capture` exactly once.
				scope.inject(['remote', 'remote:commands'], mountCapture)
				scope.inject(['remote', 'remote.commands'], mountCapture)
			})
		}

		exports.SectionView = SectionView
		exports.apply = apply
		exports.inject = inject
		return module.exports
	},
})
