import type { Api, Provider } from '@earendil-works/pi-ai'
import { DynamicBorder, type Theme } from '@earendil-works/pi-coding-agent'
import { Container, Input, type SettingItem, SettingsList, type SettingsListTheme, Spacer, Text, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'
import {
  SELECTION_POLICIES,
  captureVirtualModelTemplate,
  sessionsOn,
  virtualBackendAccountId,
  virtualSchedulerId,
  type AccountUsageSnapshot,
  type AffinityEntry,
  type BillingPolicy,
  type ModelThinkingLevel,
  type PublicPoolSnapshot,
  type SelectionPolicy,
  type VirtualBackend,
  type VirtualProviderConfig,
} from '../src/index.ts'
import { computeResetAt, describeBillingPolicy } from '../src/quota.ts'

// /vprovider editor, loaded on first use so idle startup never pulls the TUI
// component graph.
// Ids compose into scheduler ids and backend account ids via '::' separators.
const VIRTUAL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i

// The label is the provider name shown in /model; keep the immutable id beside
// it when the operator renames the provider.
function virtualDisplayName(config: VirtualProviderConfig): string {
  return config.label === config.id ? config.id : `${config.label} (${config.id})`
}

// Cycles off, then every pool strategy, then back to off. `undefined` returns
// as the literal string 'off' marker absent from the config, so a flat pool
// stays byte-identical on disk.
function nextProviderStrategy(
  current: SelectionPolicy | undefined,
): SelectionPolicy | 'off' {
  const cycle: readonly (SelectionPolicy | undefined)[] = [undefined, ...SELECTION_POLICIES]
  return cycle[(cycle.indexOf(current) + 1) % cycle.length] ?? 'off'
}

interface SettingsListInternals {
  readonly searchEnabled: boolean
  readonly searchInput: { render(width: number): string[] } | undefined
  readonly theme: SettingsListTheme
  readonly selectedIndex: number
  getDisplayItems(): SettingItem[]
  getVisibleRange(displayItems: SettingItem[]): { startIndex: number; endIndex: number }
  addHintLine(lines: string[], width: number): void
}

// SettingsList caps the label column at 36 characters, so rows misalign once
// a label runs longer; this variant sizes the value column to the longest
// label actually displayed instead.
class DynamicColumnSettingsList extends SettingsList {
  override render(width: number): string[] {
    const internal = this as unknown as SettingsListInternals
    const lines: string[] = []
    if (internal.searchEnabled && internal.searchInput) {
      lines.push(...internal.searchInput.render(width))
      lines.push('')
    }
    const displayItems = internal.getDisplayItems()
    if (displayItems.length === 0) {
      lines.push(truncateToWidth(internal.theme.hint('  No matching models'), width))
      internal.addHintLine(lines, width)
      return lines
    }
    const maxLabelWidth = Math.max(...displayItems.map(item => visibleWidth(item.label)))
    const { startIndex, endIndex } = internal.getVisibleRange(displayItems)
    for (let index = startIndex; index < endIndex; index++) {
      const item = displayItems[index]!
      const selected = index === internal.selectedIndex
      const prefix = selected ? internal.theme.cursor : '  '
      const labelPadded = item.label + ' '.repeat(Math.max(0, maxLabelWidth - visibleWidth(item.label)))
      const separator = '  '
      const valueMaxWidth = Math.max(0, width - visibleWidth(prefix) - maxLabelWidth - separator.length - 2)
      const valueText = internal.theme.value(truncateToWidth(item.currentValue, valueMaxWidth, ''), selected)
      lines.push(truncateToWidth(prefix + internal.theme.label(labelPadded, selected) + separator + valueText, width))
    }
    if (startIndex > 0 || endIndex < displayItems.length) {
      lines.push(internal.theme.hint(truncateToWidth(`  (${internal.selectedIndex + 1}/${displayItems.length})`, width - 2, '')))
    }
    internal.addHintLine(lines, width)
    return lines
  }
}

export type VirtualEditorOutcome =
  | { kind: 'dismissed' }
  | { kind: 'saved'; draft: VirtualProviderConfig; previousId?: string; billing?: Record<string, BillingPolicy | undefined>
      limits?: Record<string, number | undefined> }
  | { kind: 'discarded' }
  | { kind: 'removed'; id: string }

type EditorPage =
  | { kind: 'root' }
  | { kind: 'menu' }
  | { kind: 'provider-picker' }
  | { kind: 'model-picker' }
  | { kind: 'backend' }
  | { kind: 'provider-order' }
  | { kind: 'provider-rank' }
  | { kind: 'input'; purpose: 'provider-id' | 'provider-name' | 'model-id' | 'weight' | 'priority' | 'max-concurrent'
      | 'provider-limit' | 'provider-rank' | 'reset-hour' | 'suspend-hours' }

// Single-host editor for the /vprovider flow, styled after the /model and
// hide-providers selectors: every page (root menu, create inputs, editor
// menu, pickers, backend actions) swaps inside one bordered dialog the way
// /fabric settings does, so moving between pages never tears down to the
// chat view.
export class VirtualProviderEditorDialog extends Container {
  private readonly theme: Theme
  private readonly stored: VirtualProviderConfig[]
  private readonly candidates: Provider<Api>[]
  private readonly isProviderIdAvailable: (id: string) => boolean
  private readonly done: (outcome: VirtualEditorOutcome) => void
  // Staged billing-marking edits (undefined value = marking off), persisted
  // with the save outcome so Save-and-apply stays the single commit point.
  private readonly billingDraft = new Map<string, BillingPolicy | undefined>()
  // Staged provider concurrency limits, persisted with the save outcome the way
  // billing markings are, so Save and apply stays the single commit point.
  private readonly limitDraft = new Map<string, number | undefined>()
  private readonly providerBilling: (providerId: string) => BillingPolicy | undefined
  private readonly providerLimit: (providerId: string) => number | undefined
  private readonly providerLoad: (poolId: string, providerId: string) => string | undefined
  private readonly providerBlockUntil: (providerId: string) => number | undefined
  private readonly accountUsage: (providerId: string) => string | undefined
  private readonly flaggedLevels: (providerId: string, modelId: string) => string[]
  private readonly poolAttachments: (poolId: string) => AffinityEntry[]
  private readonly backendLoad: (poolId: string, accountId: string) => string | undefined
  private readonly currentSessionKey: () => string
  private readonly clearProviderBlock: (providerId: string) => void
  private readonly suspendProvider: ((providerId: string, until: number, reason: string) => void) | undefined
  private readonly pageContainer = new Container()
  private readonly listTheme: SettingsListTheme
  private draft: VirtualProviderConfig | undefined
  private readonly originalId: string | undefined
  private page: EditorPage
  private inputBackPage: EditorPage = { kind: 'root' }
  private createProviderId: string | undefined
  private chosenProvider: Provider<Api> | undefined
  private activeBackendIndex = 0
  // Provider whose billing reset hour the input page is currently editing.
  private activeResetHourProvider: string | undefined
  private activeLimitProvider: string | undefined
  private activeRankProvider: string | undefined
  private activeSuspendProvider: string | undefined
  private inputInitial = ''
  private pageError = ''
  private activeList: SettingsList | undefined
  // Last row the operator activated, per page. Every action rebuilds the page
  // from scratch, and a fresh list starts at the first row — without this the
  // cursor teleports to the top after each keystroke of work.
  private readonly lastSelectedByPage = new Map<string, string>()
  private activeInput: Input | undefined

  constructor(options: {
    theme: Theme
    stored: VirtualProviderConfig[]
    candidates: Provider<Api>[]
    isProviderIdAvailable: (id: string) => boolean
    startDraft: VirtualProviderConfig | undefined
    providerBilling?: (providerId: string) => BillingPolicy | undefined
    providerLimit?: (providerId: string) => number | undefined
    providerLoad?: (poolId: string, providerId: string) => string | undefined
    providerBlockUntil?: (providerId: string) => number | undefined
    accountUsage?: (providerId: string) => string | undefined
    flaggedLevels?: (providerId: string, modelId: string) => string[]
    poolAttachments?: (poolId: string) => AffinityEntry[]
    backendLoad?: (poolId: string, accountId: string) => string | undefined
    currentSessionKey?: () => string
    clearProviderBlock?: (providerId: string) => void
    suspendProvider?: (providerId: string, until: number, reason: string) => void
    done: (outcome: VirtualEditorOutcome) => void
  }) {
    super()
    this.theme = options.theme
    this.stored = options.stored
    this.candidates = options.candidates
    this.isProviderIdAvailable = options.isProviderIdAvailable
    this.providerBilling = options.providerBilling ?? (() => undefined)
    this.providerBlockUntil = options.providerBlockUntil ?? (() => undefined)
    this.accountUsage = options.accountUsage ?? (() => undefined)
    this.providerLimit = options.providerLimit ?? (() => undefined)
    this.providerLoad = options.providerLoad ?? (() => undefined)
    this.flaggedLevels = options.flaggedLevels ?? (() => [])
    this.poolAttachments = options.poolAttachments ?? (() => [])
    this.backendLoad = options.backendLoad ?? (() => undefined)
    this.currentSessionKey = options.currentSessionKey ?? (() => '')
    this.clearProviderBlock = options.clearProviderBlock ?? (() => undefined)
    this.suspendProvider = options.suspendProvider
    this.done = options.done
    this.draft = options.startDraft
    this.originalId = options.startDraft?.id
    this.page = options.startDraft === undefined ? { kind: 'root' } : { kind: 'menu' }
    this.listTheme = {
      label: (text, selected) => (selected ? this.theme.fg('accent', text) : text),
      value: text => this.theme.fg('muted', text),
      description: text => this.theme.fg('muted', text),
      cursor: this.theme.fg('accent', '→ '),
      hint: text => this.theme.fg('muted', text),
    }
    this.addChild(new DynamicBorder(s => this.theme.fg('border', s)))
    this.addChild(new Spacer(1))
    this.addChild(this.pageContainer)
    this.addChild(new DynamicBorder(s => this.theme.fg('border', s)))
    this.enterPage()
  }

  handleInput(data: string): void {
    if (this.activeInput !== undefined) this.activeInput.handleInput(data)
    else this.activeList?.handleInput(data)
  }

  private goTo(page: EditorPage): void {
    this.page = page
    this.pageError = ''
    this.enterPage()
  }

  private enterPage(): void {
    this.activeList = undefined
    this.activeInput = undefined
    this.pageContainer.clear()
    if (this.page.kind === 'root') this.buildRoot()
    else if (this.page.kind === 'menu') this.buildMenu()
    else if (this.page.kind === 'provider-picker') this.buildProviderPicker()
    else if (this.page.kind === 'model-picker') this.buildModelPicker()
    else if (this.page.kind === 'backend') this.buildBackendActions()
    else if (this.page.kind === 'provider-order') this.buildProviderOrder()
    else if (this.page.kind === 'provider-rank') this.buildProviderRankActions()
    else this.buildInput()
  }

  // Matches the /model and hide-providers selectors: blank line after the
  // border, flush-left accent title, muted description, then the list.
  private addHeading(title: string, description: string): void {
    this.pageContainer.addChild(new Text(this.theme.fg('accent', this.theme.bold(title)), 0, 0))
    this.pageContainer.addChild(new Text(this.theme.fg('muted', description), 0, 0))
    this.pageContainer.addChild(new Spacer(1))
    if (this.pageError !== '') {
      this.pageContainer.addChild(new Text(this.theme.fg('warning', this.pageError), 0, 0))
      this.pageContainer.addChild(new Spacer(1))
    }
  }

  private attachList(
    title: string,
    description: string,
    items: SettingItem[],
    onSelect: (id: string) => void,
    onCancel: () => void,
  ): void {
    this.addHeading(title, description)
    const list = new DynamicColumnSettingsList(
      items,
      10,
      this.listTheme,
      id => {
        this.lastSelectedByPage.set(this.page.kind, id)
        onSelect(id)
      },
      onCancel,
      { enableSearch: true },
    )
    // Restore the cursor before the operator sees the rebuilt page. Rows are
    // matched by id, so a row that moved (or vanished) does not misdirect it.
    const remembered = this.lastSelectedByPage.get(this.page.kind)
    if (remembered !== undefined) list.selectItem(remembered)
    this.activeList = list
    this.pageContainer.addChild(list)
  }

  private menuItem(id: string, label: string): SettingItem {
    return { id, label, currentValue: '', values: [id] }
  }

  private separatorItem(id: string): SettingItem {
    return { id, label: '', currentValue: '' }
  }

  private buildRoot(): void {
    const items: SettingItem[] = [
      this.menuItem('create', 'Create new virtual provider'),
      ...this.stored.map(config => this.menuItem(`edit-${config.id}`, `Edit ${virtualDisplayName(config)}`)),
      ...this.stored.map(config => this.menuItem(`delete-${config.id}`, `Delete ${virtualDisplayName(config)}`)),
    ]
    this.attachList(
      'Virtual providers',
      'Create, edit, or remove virtual providers that map one model across provider models.',
      items,
      id => {
        if (id === 'create') {
          this.createProviderId = undefined
          this.inputBackPage = { kind: 'root' }
          this.inputInitial = 'pooled'
          this.goTo({ kind: 'input', purpose: 'provider-id' })
        } else if (id.startsWith('edit-')) {
          const target = this.stored.find(candidate => candidate.id === id.slice(5))
          if (target === undefined) return
          this.draft = structuredClone(target)
          this.goTo({ kind: 'menu' })
        } else if (id.startsWith('delete-')) {
          this.done({ kind: 'removed', id: id.slice(7) })
        }
      },
      () => this.done({ kind: 'dismissed' }),
    )
  }

  // Billing-cycle sequence behind the per-provider row: off -> daily ->
  // weekly -> monthly -> 5h window -> off.
  private static readonly BILLING_CYCLE: (BillingPolicy | undefined)[] = [
    undefined,
    { kind: 'daily' },
    { kind: 'weekly' },
    { kind: 'monthly' },
    { kind: 'hours', hours: 5 },
  ]

  private billingLabel(providerId: string): string {
    const staged = this.activeBillingPolicy(providerId)
    return staged === undefined ? 'off' : describeBillingPolicy(staged)
  }

  private activeBillingPolicy(providerId: string): BillingPolicy | undefined {
    return this.billingDraft.has(providerId)
      ? this.billingDraft.get(providerId)
      : this.providerBilling(providerId)
  }

  // A provider ceiling belongs to the provider, not to one model, so it is
  // staged and persisted like the billing marking rather than inside the config.
  private activeLimit(providerId: string): number | undefined {
    return this.limitDraft.has(providerId)
      ? this.limitDraft.get(providerId)
      : this.providerLimit(providerId)
  }

  private limitLabel(providerId: string): string {
    const limit = this.activeLimit(providerId)
    return limit === undefined ? 'uncapped' : `${limit} concurrent per process`
  }

  private buildMenu(): void {
    const model = this.draft!.models[0]!
    const poolId = virtualSchedulerId(this.draft!.id, model.id)
    const strategy = this.draft!.strategy ?? 'round-robin'
    const providerStrategy = this.draft!.providerStrategy
    const affinity = this.draft!.affinity !== false
    const billingProviders = [...new Set(
      model.backends.filter(backend => backend.enabled !== false).map(backend => backend.providerId),
    )]
    const blockedProviders = billingProviders.filter(
      providerId => (this.providerBlockUntil(providerId) ?? 0) > Date.now(),
    )
    const items: SettingItem[] = [
      this.menuItem('provider-id', `Provider id: ${this.draft!.id}`),
      this.menuItem('provider-name', `Provider name: ${this.draft!.label}`),
      this.menuItem('model-id', `Model id: ${model.id}`),
      // Two levels when the operator wants them: the provider strategy spreads
      // load across backing providers, then the model strategy picks inside the
      // chosen one. Off keeps the pool on one flat pass over every backend.
      this.menuItem('provider-strategy', `Provider strategy: ${providerStrategy ?? 'off (one flat pass)'}`),
      this.menuItem('strategy', `Model strategy: ${strategy}`
        + (providerStrategy === undefined ? ' · all backends' : ' · within provider')),
      this.menuItem('affinity', `Session affinity: ${affinity ? 'on (sticky per session)' : 'off (rotate)'}`),
      this.menuItem('provider-order', 'Providers (priority order)'),
      this.menuItem('add', 'Add backing provider model'),
      ...billingProviders.map(providerId => this.menuItem(
        'billing-' + providerId,
        `Billing (${providerId}): ${this.billingLabel(providerId)}`,
      )),
      // Calendar billing kinds get a configurable local reset hour; the
      // rolling 'hours' window has none (it always resets a full window later).
      ...billingProviders
        .filter(providerId => {
          const policy = this.activeBillingPolicy(providerId)
          return policy !== undefined && policy.kind !== 'hours'
        })
        .map(providerId => this.menuItem(
          'reset-hour-' + providerId,
          `Reset hour (${providerId}): ${String(this.activeBillingPolicy(providerId)!.hour ?? 0).padStart(2, '0')}:00`,
        )),
      // The ceiling is shown with live load so an operator can see a provider
      // filling up before sending the next request.
      ...billingProviders.map(providerId => this.menuItem(
        'limit-' + providerId,
        `Limit (${providerId}): ${this.limitLabel(providerId)}`
          + (this.providerLoad(poolId, providerId) === undefined
            ? ''
            : ` · ${this.providerLoad(poolId, providerId)}`),
      )),
      // An operator who ran out early should not wait for the automatic block:
      // suspending uses the same exclusion path as an automatic quota block,
      // so the provider is skipped before any HTTP attempt and comes back on
      // its own at the reset it is already marked with.
      ...billingProviders
        .filter(providerId => !blockedProviders.includes(providerId) && this.suspendProvider !== undefined)
        .map(providerId => {
          const policy = this.activeBillingPolicy(providerId)
          const until = policy === undefined ? undefined : computeResetAt(policy, Date.now())
          return this.menuItem(
            'suspend-' + providerId,
            `Suspend (${providerId})`
              + (until === undefined ? '…' : ` until ${new Date(until).toLocaleTimeString()}`),
          )
        }),
      ...blockedProviders.map(providerId => this.menuItem(
        'clear-quota-' + providerId,
        `Resume (${providerId}) · suspended until ${new Date(this.providerBlockUntil(providerId)!).toLocaleTimeString()}`,
      )),
      this.separatorItem('sep-top'),
      ...model.backends.map((backend, index) => {
        const blocked = (this.providerBlockUntil(backend.providerId) ?? 0) > Date.now()
        const flags = this.flaggedLevels(backend.providerId, backend.modelId)
        const flagged = flags.length > 0
        const usage = this.accountUsage(backend.providerId)
        const accountId = virtualBackendAccountId(backend)
        // Which sessions are on this backend, across every open pi process.
        const attached = sessionsOn(this.poolAttachments(poolId), accountId, this.currentSessionKey())
        // Live leases against this backend's concurrency cap, when known.
        const load = this.backendLoad(poolId, accountId)
        return this.menuItem(
          `backend-${index}`,
          `${index + 1}. ${backend.providerId}`
            + this.theme.fg('dim', ` · ${backend.modelId} · ${backend.enabled === false ? 'disabled' : 'enabled'} · w${backend.weight ?? 1}`
              + (backend.priority === undefined ? '' : ` · p${backend.priority}`)
              + (blocked ? ' · quota-blocked' : '')
              + (flagged ? ' · flagged(' + flags.join(',') + ')' : '')
              + (attached === undefined ? ' · no sessions' : ` · ${attached}`)
              + (load === undefined ? '' : ` · ${load}`)
              + (usage === undefined ? '' : ` · ${usage}`)),
        )
      }),
      this.separatorItem('sep-bottom'),
      this.menuItem('save', 'Save and apply'),
      this.menuItem('discard', 'Discard changes'),
    ]
    this.attachList(
      `Virtual provider "${virtualDisplayName(this.draft!)}"`,
      'Enter selects · Esc discards changes.',
      items,
      id => {
        if (id === 'provider-id') {
          this.inputBackPage = { kind: 'menu' }
          this.inputInitial = this.draft!.id
          this.goTo({ kind: 'input', purpose: 'provider-id' })
        } else if (id === 'provider-name') {
          this.inputBackPage = { kind: 'menu' }
          this.inputInitial = this.draft!.label
          this.goTo({ kind: 'input', purpose: 'provider-name' })
        } else if (id === 'model-id') {
          this.inputBackPage = { kind: 'menu' }
          this.inputInitial = model.id
          this.goTo({ kind: 'input', purpose: 'model-id' })
        } else if (id === 'provider-order') {
          this.goTo({ kind: 'provider-order' })
        } else if (id === 'provider-strategy') {
          const next = nextProviderStrategy(this.draft!.providerStrategy)
          if (next === 'off') delete this.draft!.providerStrategy
          else this.draft!.providerStrategy = next
          this.goTo({ kind: 'menu' })
        } else if (id === 'strategy') {
          // Cycle the persisted pool strategy; round-robin keeps the virtual
          // pool's unbiased rotation, the others map onto pool scheduling.
          const current = this.draft!.strategy ?? 'round-robin'
          const next = SELECTION_POLICIES[(SELECTION_POLICIES.indexOf(current) + 1) % SELECTION_POLICIES.length]!
          this.draft!.strategy = next
          this.goTo({ kind: 'menu' })
        } else if (id === 'affinity') {
          // Off rotates backends by policy instead of reusing a session's first
          // pick: for fan-out hosts whose nested agents share one session
          // identity and would otherwise concentrate on one credential.
          // Explicit /switch-account pins still take precedence.
          this.draft!.affinity = this.draft!.affinity === false
          this.goTo({ kind: 'menu' })
        } else if (id.startsWith('billing-')) {
          const providerId = id.slice('billing-'.length)
          const cycle = VirtualProviderEditorDialog.BILLING_CYCLE
          const current = this.billingDraft.has(providerId)
            ? this.billingDraft.get(providerId)
            : this.providerBilling(providerId)
          const index = cycle.findIndex(
            entry => entry === undefined ? current === undefined : entry.kind === current?.kind,
          )
          this.billingDraft.set(providerId, cycle[(index + 1) % cycle.length]!)
          this.goTo({ kind: 'menu' })
        } else if (id.startsWith('reset-hour-')) {
          const providerId = id.slice('reset-hour-'.length)
          this.activeResetHourProvider = providerId
          this.inputBackPage = { kind: 'menu' }
          this.inputInitial = String(this.activeBillingPolicy(providerId)?.hour ?? 0)
          this.goTo({ kind: 'input', purpose: 'reset-hour' })
        } else if (id.startsWith('limit-')) {
          const providerId = id.slice('limit-'.length)
          const limit = this.activeLimit(providerId)
          this.activeLimitProvider = providerId
          this.inputBackPage = { kind: 'menu' }
          this.inputInitial = limit === undefined ? '' : String(limit)
          this.goTo({ kind: 'input', purpose: 'provider-limit' })
        } else if (id.startsWith('suspend-')) {
          const providerId = id.slice('suspend-'.length)
          const policy = this.activeBillingPolicy(providerId)
          if (policy !== undefined) {
            this.suspendProvider?.(providerId, computeResetAt(policy, Date.now()), 'suspended from /vprovider')
            this.goTo({ kind: 'menu' })
            return
          }
          // No billing cycle marked, so there is no reset time to aim at: ask
          // how long to hold the provider out of rotation instead.
          this.activeSuspendProvider = providerId
          this.inputBackPage = { kind: 'menu' }
          this.inputInitial = ''
          this.goTo({ kind: 'input', purpose: 'suspend-hours' })
        } else if (id.startsWith('clear-quota-')) {
          this.clearProviderBlock(id.slice('clear-quota-'.length))
          this.goTo({ kind: 'menu' })
        } else if (id === 'add') {
          this.goTo({ kind: 'provider-picker' })
        } else if (id === 'save') {
          if (model.backends.filter(backend => backend.enabled !== false).length === 0) {
            this.pageError = 'Add at least one enabled backing provider model before saving.'
            this.enterPage()
            return
          }
          // Heal templates for backends stored before capture existed; live
          // resolution still wins at runtime — this covers the snapshot taken
          // before backing providers register.
          for (const backend of model.backends) {
            if (backend.enabled === false || backend.template !== undefined) continue
            const candidate = this.candidates
              .find(provider => provider.id === backend.providerId)
              ?.getModels()
              .find(item => item.id === backend.modelId)
            if (candidate !== undefined) backend.template = captureVirtualModelTemplate(candidate)
          }
          const stagedBilling = this.billingDraft.size === 0
            ? undefined
            : Object.fromEntries(this.billingDraft)
          const stagedLimits = this.limitDraft.size === 0
            ? undefined
            : Object.fromEntries(this.limitDraft)
          this.done({
            kind: 'saved',
            draft: this.draft!,
            ...(this.originalId === undefined ? {} : { previousId: this.originalId }),
            ...(stagedBilling === undefined ? {} : { billing: stagedBilling }),
            ...(stagedLimits === undefined ? {} : { limits: stagedLimits }),
          })
        } else if (id === 'discard') {
          this.done({ kind: 'discarded' })
        } else if (id.startsWith('backend-')) {
          this.activeBackendIndex = Number(id.slice(8))
          this.goTo({ kind: 'backend' })
        }
      },
      () => this.done({ kind: 'discarded' }),
    )
  }

  private buildProviderPicker(): void {
    const items: SettingItem[] = this.candidates.map(provider => ({
      id: provider.id,
      label: `${provider.name} (${provider.id})`,
      currentValue: '',
      values: [provider.id],
    }))
    this.attachList(
      'Backing provider',
      'Type to search · Enter picks the provider · Esc goes back.',
      items,
      id => {
        const chosen = this.candidates.find(candidate => candidate.id === id)
        if (chosen === undefined) return
        this.chosenProvider = chosen
        this.goTo({ kind: 'model-picker' })
      },
      () => this.goTo({ kind: 'menu' }),
    )
  }

  private buildModelPicker(): void {
    const catalog = this.chosenProvider!.getModels()
    const items: SettingItem[] = catalog.map(candidate => ({
      id: candidate.id,
      label: candidate.id,
      currentValue: candidate.name,
      values: [candidate.id],
    }))
    this.attachList(
      `Backing model for ${this.chosenProvider!.name}`,
      'Type to search · Enter picks the model · Esc goes back.',
      items,
      id => {
        const chosen = catalog.find(candidate => candidate.id === id)
        const providerId = this.chosenProvider?.id
        if (chosen === undefined || providerId === undefined) return
        const model = this.draft!.models[0]!
        if (model.backends.some(backend =>
          backend.providerId === providerId && backend.modelId === chosen.id)) {
          this.pageError = 'That provider model is already a backend.'
          this.enterPage()
          return
        }
        model.backends.push({
          providerId,
          modelId: chosen.id,
          weight: 1,
          // Persisted so the virtual model advertises correct thinking support
          // before backing providers register (pi snapshots models at load).
          template: captureVirtualModelTemplate(chosen),
        })
        this.goTo({ kind: 'menu' })
      },
      () => this.goTo({ kind: 'menu' }),
    )
  }

  // Distinct providers of the model being edited, in the order a priority
  // strategy will try them. An explicit rank wins over the best backend rank so
  // ordering never depends on which backend happens to carry a number.
  private orderedProviders(): string[] {
    const model = this.draft!.models[0]!
    const appearance = new Map<string, number>()
    for (const backend of model.backends) {
      if (!appearance.has(backend.providerId)) appearance.set(backend.providerId, appearance.size)
    }
    const rank = (providerId: string): number => this.draft!.providerPriority?.[providerId]
      ?? Math.min(...model.backends.filter(backend => backend.providerId === providerId)
        .map(backend => backend.priority ?? 0))
    return [...appearance.keys()]
      .sort((left, right) => rank(left) - rank(right) || appearance.get(left)! - appearance.get(right)!)
  }

  // Moving materializes the whole list as sequential ranks: before the first
  // move a pool can hold deliberate ties that load-share, and rewriting every
  // entry is how an ambiguous derived order becomes an explicit one.
  private moveProvider(providerId: string, delta: -1 | 0 | 1): void {
    const order = this.orderedProviders()
    const from = order.indexOf(providerId)
    if (from < 0 || order.length < 2) return
    const to = delta === 0 ? 0 : Math.min(order.length - 1, Math.max(0, from + delta))
    if (to === from) return
    order.splice(from, 1)
    order.splice(to, 0, providerId)
    // Ranks for providers outside the model being edited are preserved: one
    // virtual provider can hold several models over different providers.
    const priorities: Record<string, number> = { ...(this.draft!.providerPriority ?? {}) }
    order.forEach((id, position) => { priorities[id] = position })
    this.draft!.providerPriority = priorities
  }

  // Same materialize-then-assign rule for models. Ranking the whole list keeps
  // each provider's internal order intact, because selection compares models
  // only inside the provider it already chose.
  private moveBackend(delta: -1 | 0 | 1): void {
    const backends = this.draft!.models[0]!.backends
    if (backends.length < 2) return
    const ranked = backends
      .map((backend, position) => ({ backend, position }))
      .sort((left, right) => (left.backend.priority ?? 0) - (right.backend.priority ?? 0)
        || left.position - right.position)
      .map(entry => entry.backend)
    const from = ranked.indexOf(backends[this.activeBackendIndex]!)
    if (from < 0) return
    const to = delta === 0 ? 0 : Math.min(ranked.length - 1, Math.max(0, from + delta))
    if (to === from) return
    ranked.splice(from, 1)
    ranked.splice(to, 0, backends[this.activeBackendIndex]!)
    ranked.forEach((backend, position) => { backend.priority = position })
    this.activeBackendIndex = to
    // The menu row for this backend is index-based; keep the remembered menu
    // cursor on the row that moved rather than on whichever backend now sits
    // at the old index.
    this.lastSelectedByPage.set('menu', 'backend-' + to)
  }

  private orderedBackendPosition(): number {
    const backends = this.draft!.models[0]!.backends
    const active = backends[this.activeBackendIndex]
    if (active === undefined) return 0
    const ranked = backends
      .map((backend, position) => ({ backend, position }))
      .sort((left, right) => (left.backend.priority ?? 0) - (right.backend.priority ?? 0)
        || left.position - right.position)
    return ranked.findIndex(entry => entry.backend === active) + 1
  }

  private buildProviderOrder(): void {
    const order = this.orderedProviders()
    const model = this.draft!.models[0]!
    const explicit = this.draft!.providerPriority !== undefined
    const items = [
      ...order.map((providerId, position) => this.menuItem(
        'provider-rank-' + providerId,
        `${position + 1}. ${providerId}`
          + ` · rank ${this.draft!.providerPriority?.[providerId] ?? position}`
          + ` · ${model.backends.filter(backend => backend.providerId === providerId).length} model(s)`,
      )),
      ...(explicit
        ? [this.menuItem('rank-derive', 'Clear explicit ranks (rank by backends again)')]
        : []),
    ]
    // The header states which ranking mode is active, because a derived rank and
    // an explicit one can show the same numbers while behaving differently.
    const source = explicit
      ? 'ranks are explicit'
      : 'ranks are derived from the best backend of each provider'
    this.attachList(
      'Providers in priority order',
      order.length < 2
        ? `This pool has one provider, so there is nothing to order · ${source}.`
        : `Enter opens a provider to move it · ${source}.`
          + (explicit ? '' : ' Moving makes the order explicit for every provider.'),
      items,
      id => {
        if (id === 'rank-derive') {
          delete this.draft!.providerPriority
          this.goTo({ kind: 'provider-order' })
          return
        }
        this.activeRankProvider = id.slice('provider-rank-'.length)
        this.goTo({ kind: 'provider-rank' })
      },
      () => this.goTo({ kind: 'menu' }),
    )
  }

  private buildProviderRankActions(): void {
    const providerId = this.activeRankProvider
    if (providerId === undefined) {
      this.goTo({ kind: 'menu' })
      return
    }
    const items: SettingItem[] = [
      this.menuItem('rank-up', 'Move up (toward first)'),
      this.menuItem('rank-down', 'Move down (toward last)'),
      this.menuItem('rank-front', 'Move to front'),
      this.menuItem('rank-set',
        `Set rank (now ${this.draft!.providerPriority?.[providerId] ?? 'derived from backends'})`),
    ]
    this.attachList(
      `Order ${providerId} · ${this.orderedProviders().indexOf(providerId) + 1} of ${this.orderedProviders().length}`,
      'Enter applies · Esc goes back to the order list.',
      items,
      id => {
        if (id === 'rank-up') {
          this.moveProvider(providerId, -1)
        } else if (id === 'rank-down') {
          this.moveProvider(providerId, 1)
        } else if (id === 'rank-front') {
          this.moveProvider(providerId, 0)
        } else if (id === 'rank-set') {
          const current = this.draft!.providerPriority?.[providerId]
          this.inputBackPage = { kind: 'provider-rank' }
          this.inputInitial = current === undefined ? '' : String(current)
          this.goTo({ kind: 'input', purpose: 'provider-rank' })
          return
        } else return
        // Stay on the actions page: the header position updates in place, and
        // Esc still shows the whole reordered list one step away.
        this.goTo({ kind: 'provider-rank' })
      },
      () => this.goTo({ kind: 'provider-order' }),
    )
  }

  private buildBackendActions(): void {
    const backend = this.draft!.models[0]!.backends[this.activeBackendIndex]!
    const items: SettingItem[] = [
      this.menuItem('toggle', backend.enabled === false ? 'Enable' : 'Disable'),
      this.menuItem('move-up', 'Move up (toward first)'),
      this.menuItem('move-down', 'Move down (toward last)'),
      this.menuItem('move-front', 'Move to front'),
      this.menuItem('weight', 'Set weight'),
      this.menuItem('max-concurrent',
        `Set max concurrent requests (now ${backend.maxConcurrent === undefined ? 'uncapped' : backend.maxConcurrent})`),
      this.menuItem('priority', `Set priority (lower runs first · now ${backend.priority ?? 0})`),
      this.menuItem('position', `Order position: ${this.orderedBackendPosition()} of ${this.draft!.models[0]!.backends.length}`),
      this.menuItem('remove', 'Remove'),
    ]
    this.attachList(
      `${backend.providerId} · ${backend.modelId}`,
      'Enter selects · Esc goes back.',
      items,
      id => {
        if (id === 'toggle') {
          backend.enabled = backend.enabled === false
        } else if (id === 'weight') {
          this.inputBackPage = { kind: 'backend' }
          this.inputInitial = String(backend.weight ?? 1)
          this.goTo({ kind: 'input', purpose: 'weight' })
        } else if (id === 'move-up') {
          this.moveBackend(-1)
        } else if (id === 'move-down') {
          this.moveBackend(1)
        } else if (id === 'move-front') {
          this.moveBackend(0)
        } else if (id === 'max-concurrent') {
          this.inputBackPage = { kind: 'backend' }
          this.inputInitial = backend.maxConcurrent === undefined ? '' : String(backend.maxConcurrent)
          this.goTo({ kind: 'input', purpose: 'max-concurrent' })
        } else if (id === 'priority') {
          this.inputBackPage = { kind: 'backend' }
          this.inputInitial = String(backend.priority ?? 0)
          this.goTo({ kind: 'input', purpose: 'priority' })
        } else if (id === 'remove') {
          this.draft!.models[0]!.backends.splice(this.activeBackendIndex, 1)
          this.goTo({ kind: 'menu' })
          return
        } else return
        // Toggle and the three moves re-enter this page: the operator is
        // working through this backend's actions, not done with it.
        this.goTo({ kind: 'backend' })
      },
      () => this.goTo({ kind: 'menu' }),
    )
  }

  private buildInput(): void {
    const purpose = this.page.kind === 'input' ? this.page.purpose : 'model-id'
    const title = purpose === 'provider-id'
      ? 'Virtual provider id'
      : purpose === 'provider-name'
      ? 'Virtual provider name (shown in /model)'
      : purpose === 'model-id'
      ? 'Virtual model id (shown in /model)'
      : purpose === 'reset-hour'
      ? 'Set reset hour (0-23, local time)'
      : purpose === 'provider-rank'
      ? `Provider rank for ${this.activeRankProvider ?? ''} (0 runs first)`
      : purpose === 'suspend-hours'
      ? `Suspend ${this.activeSuspendProvider ?? ''} for how many hours`
      : purpose === 'provider-limit'
      ? `Provider concurrency limit (${this.activeLimitProvider ?? ''}, per process; 0 clears)`
      : purpose === 'max-concurrent'
      ? 'Set max concurrent requests (0 clears the cap)'
      : purpose === 'priority' ? 'Set priority (lower runs first)' : 'Set weight'
    this.addHeading(title, 'Enter confirms · Esc goes back.')
    const input = new Input()
    input.setValue(this.inputInitial)
    input.onSubmit = () => purpose === 'priority'
      ? this.applyPriorityInput(input.getValue())
      : purpose === 'max-concurrent'
      ? this.applyConcurrencyInput(input.getValue())
      : purpose === 'provider-limit'
      ? this.applyProviderLimitInput(input.getValue())
      : purpose === 'provider-rank'
      ? this.applyProviderRankInput(input.getValue())
      : purpose === 'suspend-hours'
      ? this.applySuspendHoursInput(input.getValue())
      : purpose === 'reset-hour'
      ? this.applyResetHourInput(input.getValue())
      : this.applyInput(purpose, input.getValue())
    input.onEscape = () => this.goTo(this.inputBackPage)
    this.activeInput = input
    this.pageContainer.addChild(input)
    // Pages without a SettingsList footer (the list pages get one from
    // addHintLine) need a trailing blank row so the input does not sit
    // flush against the bottom border.
    this.pageContainer.addChild(new Spacer(1))
  }

  private applyInput(purpose: 'provider-id' | 'provider-name' | 'model-id' | 'weight' | 'priority', raw: string): void {
    const value = raw.trim()
    if (purpose === 'provider-name') {
      if (value === '') {
        this.pageError = 'Provider name cannot be empty.'
        this.inputInitial = raw
        this.enterPage()
        return
      }
      this.draft!.label = value
      this.goTo({ kind: 'menu' })
      return
    }
    if (purpose === 'provider-id') {
      const editedId = this.draft?.id
      if (!VIRTUAL_ID_PATTERN.test(value)
        || (value !== editedId && !this.isProviderIdAvailable(value))) {
        this.pageError = 'Provider id is invalid or already registered.'
        this.inputInitial = value
        this.enterPage()
        return
      }
      if (this.draft !== undefined) {
        this.draft.id = value
        this.goTo({ kind: 'menu' })
        return
      }
      this.createProviderId = value
      this.inputInitial = value
      this.goTo({ kind: 'input', purpose: 'model-id' })
      return
    }
    if (purpose === 'model-id') {
      if (!VIRTUAL_ID_PATTERN.test(value)) {
        this.pageError = 'Use letters, numbers, dots, dashes, or underscores for the model id.'
        this.inputInitial = value
        this.enterPage()
        return
      }
      if (this.draft === undefined) {
        this.draft = {
          id: this.createProviderId!,
          label: this.createProviderId!,
          strategy: 'round-robin',
          models: [{ id: value, backends: [] }],
        }
        this.pageError = 'Add at least one enabled backing provider model, then choose "Save and apply".'
      } else {
        this.draft.models[0]!.id = value
      }
      this.goTo({ kind: 'menu' })
      return
    }
    const parsed = Number(value)
    const backend = this.draft!.models[0]!.backends[this.activeBackendIndex]
    if (!Number.isInteger(parsed) || parsed < 1 || backend === undefined) {
      this.pageError = 'Weight must be an integer ≥ 1.'
      this.inputInitial = value
      this.enterPage()
      return
    }
    backend.weight = parsed
    this.goTo({ kind: 'menu' })
  }

  private applyResetHourInput(raw: string): void {
    const providerId = this.activeResetHourProvider
    const parsed = Number(raw.trim())
    if (providerId === undefined || !Number.isInteger(parsed) || parsed < 0 || parsed > 23) {
      this.pageError = 'Reset hour must be an integer 0-23 (local time).'
      this.inputInitial = raw
      this.enterPage()
      return
    }
    const policy = this.activeBillingPolicy(providerId)
    if (policy === undefined || policy.kind === 'hours') {
      this.goTo({ kind: 'menu' })
      return
    }
    this.billingDraft.set(providerId, { ...policy, hour: parsed })
    this.goTo({ kind: 'menu' })
  }

  private applySuspendHoursInput(raw: string): void {
    const providerId = this.activeSuspendProvider
    if (providerId === undefined) {
      this.goTo({ kind: 'menu' })
      return
    }
    const parsed = Number(raw.trim())
    if (!Number.isInteger(parsed) || parsed < 1) {
      this.pageError = 'Suspend duration must be a whole number of hours, at least 1.'
      this.inputInitial = raw
      this.enterPage()
      return
    }
    this.suspendProvider?.(
      providerId,
      Date.now() + parsed * 3_600_000,
      `suspended ${parsed}h from /vprovider`,
    )
    this.goTo({ kind: 'menu' })
  }

  private applyProviderRankInput(raw: string): void {
    const providerId = this.activeRankProvider
    if (providerId === undefined) {
      this.goTo({ kind: 'menu' })
      return
    }
    const parsed = Number(raw.trim())
    if (!Number.isInteger(parsed) || parsed < 0) {
      this.pageError = 'Provider rank must be a whole number from 0 up.'
      this.inputInitial = raw
      this.enterPage()
      return
    }
    // Materialize the visible order, then override the one entry being set, so
    // a hand-picked rank never silently reorders its neighbours.
    const order = this.orderedProviders()
    const priorities: Record<string, number> = { ...(this.draft!.providerPriority ?? {}) }
    order.forEach((other, position) => { priorities[other] = position })
    priorities[providerId] = parsed
    this.draft!.providerPriority = priorities
    this.goTo({ kind: 'provider-rank' })
  }

  private applyProviderLimitInput(raw: string): void {
    const providerId = this.activeLimitProvider
    if (providerId === undefined) {
      this.goTo({ kind: 'menu' })
      return
    }
    const value = raw.trim()
    if (value === '') {
      this.limitDraft.set(providerId, undefined)
      this.goTo({ kind: 'menu' })
      return
    }
    const parsed = Number(value)
    if (!Number.isInteger(parsed) || parsed < 0) {
      this.pageError = 'Provider limit must be a whole number (0 or blank clears the ceiling).'
      this.inputInitial = raw
      this.enterPage()
      return
    }
    this.limitDraft.set(providerId, parsed === 0 ? undefined : parsed)
    this.goTo({ kind: 'menu' })
  }

  private applyConcurrencyInput(raw: string): void {
    const value = raw.trim()
    const backend = this.draft!.models[0]!.backends[this.activeBackendIndex]
    if (backend === undefined) {
      this.goTo({ kind: 'menu' })
      return
    }
    // Blank and 0 both mean "no cap": the limit is advisory, so clearing it
    // never leaves a working backend unreachable.
    if (value === '') {
      delete backend.maxConcurrent
      this.goTo({ kind: 'menu' })
      return
    }
    const parsed = Number(value)
    if (!Number.isInteger(parsed) || parsed < 0) {
      this.pageError = 'Max concurrent requests must be an integer (0 or blank clears the cap).'
      this.inputInitial = raw
      this.enterPage()
      return
    }
    if (parsed === 0) delete backend.maxConcurrent
    else backend.maxConcurrent = parsed
    this.goTo({ kind: 'menu' })
  }

  private applyPriorityInput(raw: string): void {
    const parsed = Number(raw.trim())
    const backend = this.draft!.models[0]!.backends[this.activeBackendIndex]
    if (!Number.isInteger(parsed) || parsed < 0 || backend === undefined) {
      this.pageError = 'Priority must be an integer ≥ 0 (lower runs first).'
      this.inputInitial = raw
      this.enterPage()
      return
    }
    backend.priority = parsed
    this.goTo({ kind: 'menu' })
  }
}
