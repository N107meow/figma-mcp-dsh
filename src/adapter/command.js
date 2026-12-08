/**
 * The human-facing `/figma-mcp-dsh` slash command.
 *
 * The model-facing facade is two tools; this is the direct UI shortcut for a
 * human who already has a link. It reuses the same provider, so cache, rate
 * limits, credential resolution, projection, and structured errors stay
 * identical — the command is a second entrance, not a second implementation.
 *
 * Command results are text-only by API design: a rendered image cannot be shown
 * in a command result, so `image_render` reports what it produced and points at
 * the tool path for the picture itself.
 *
 * @module figma-mcp-dsh/adapter/command
 */

/** Command name without the leading slash. */
export const COMMAND_NAME = 'figma-mcp-dsh'

const USAGE = [
  'Usage:',
  '  /figma-mcp-dsh                       Show this help',
  '  /figma-mcp-dsh capabilities          List Figma capabilities',
  '  /figma-mcp-dsh <op> <target>         Run one read-only capability',
  '  /figma-mcp-dsh <target>              Shortcut for file_meta',
  '',
  '  <target> is a Figma link or a bare file key.',
  '  Add a JSON object after the target to pass capability args:',
  '    /figma-mcp-dsh file_nodes <link> {"depth":1}',
  '',
  '  image_render returns image metadata only; use figma_call for inline images.',
].join('\n')

/**
 * Parse the command's raw input into an intent.
 *
 * @param {string} rawInput - Text following `/figma-mcp-dsh`.
 * @returns {{kind: 'help'} | {kind: 'capabilities'} | {kind: 'call', op: string, target: string, args?: Record<string, unknown>} | {kind: 'error', text: string}} Intent.
 */
export function parseCommandInput(rawInput) {
  const raw = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (raw === '' || raw === 'help') return { kind: 'help' }
  if (raw === 'capabilities') return { kind: 'capabilities' }

  const parts = raw.split(/\s+/)
  const first = parts.shift()
  if (first === undefined) return { kind: 'help' }

  if (looksLikeTarget(first)) {
    const args = parseArgs(parts.join(' ').trim())
    if (args.error !== undefined) return { kind: 'error', text: args.error }
    return { kind: 'call', op: 'file_meta', target: first, args: args.value }
  }

  const target = parts.shift()
  if (target === undefined) return { kind: 'error', text: `Missing target.\n\n${USAGE}` }
  const args = parseArgs(parts.join(' ').trim())
  if (args.error !== undefined) return { kind: 'error', text: args.error }
  return { kind: 'call', op: first, target, args: args.value }
}

/**
 * Parse the optional JSON object after the target.
 *
 * @param {string} tail - Remaining text.
 * @returns {{value?: Record<string, unknown>, error?: string}} Parsed args or an error.
 */
function parseArgs(tail) {
  if (tail === '') return {}
  if (!tail.startsWith('{')) return { error: `Expected a JSON object after the target.\n\n${USAGE}` }
  try {
    const value = JSON.parse(tail)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return { error: `Capability args must be a JSON object.\n\n${USAGE}` }
    }
    return { value }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { error: `Invalid JSON args: ${detail}\n\n${USAGE}` }
  }
}

/**
 * Whether a token is a plausible bare target rather than an op name.
 *
 * @param {string} token - First token.
 * @returns {boolean} Whether it looks like a Figma URL or a bare file key.
 */
function looksLikeTarget(token) {
  return /^https?:\/\//i.test(token) || /(^|\.)figma\.com\//i.test(token) || /^[A-Za-z0-9]{22}$/.test(token)
}

/**
 * Discover the capability list shown by the help command.
 *
 * @param {ReturnType<import('../core/provider.js').createProvider>} provider - Capability provider.
 * @returns {string} Help text.
 */
function helpText(provider) {
  return `${USAGE}\n\n${provider.listCapabilities({ detail: 'names' }).text}`
}

/**
 * Convert a provider value into command text.
 *
 * @param {unknown} value - Provider value.
 * @returns {string} Text for the command result.
 */
export function formatCommandResult(value) {
  const result = /** @type {{structuredContent?: unknown, content?: unknown}} */ (value ?? {})
  const structured = result.structuredContent
  const imageCount = Array.isArray(result.content)
    ? result.content.filter((block) => block !== null && typeof block === 'object' && block.type === 'image').length
    : 0
  const text = structured === undefined ? JSON.stringify(value ?? null, null, 2) : JSON.stringify(structured, null, 2)
  return imageCount === 0 ? text : `${text}\n\n(${imageCount} rendered image(s) omitted from this command; use figma_call to view them.)`
}

/**
 * Execute one `/figma-mcp-dsh` invocation.
 *
 * @param {ReturnType<import('../core/provider.js').createProvider>} provider - Capability provider.
 * @param {{rawInput: string, signal?: AbortSignal, agent?: any}} invocation - Command invocation.
 * @returns {Promise<{kind: 'success' | 'error', text: string}>} Command result.
 */
export async function executeFigmaCommand(provider, invocation) {
  const parsed = parseCommandInput(invocation.rawInput)
  if (parsed.kind === 'error') return { kind: 'error', text: parsed.text }
  if (parsed.kind === 'help') return { kind: 'success', text: helpText(provider) }
  if (parsed.kind === 'capabilities') {
    return { kind: 'success', text: provider.listCapabilities({ detail: 'names' }).text }
  }
  if (invocation.signal?.aborted === true) return { kind: 'error', text: 'Command cancelled.' }

  try {
    const result = await provider.call({
      op: parsed.op,
      target: parsed.target,
      args: parsed.args,
      format: 'summary',
      signal: invocation.signal,
      cwd: sessionCwdOf(invocation),
    })
    const text = formatCommandResult(result)
    return result?.structuredContent?.ok === false ? { kind: 'error', text } : { kind: 'success', text }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { kind: 'error', text: `Figma command failed: ${detail}` }
  }
}

/**
 * Register `/figma-mcp-dsh` when the profile has a command surface.
 *
 * `ctx.inject()` is deliberately optional: a headless/ACP composition without
 * `@deepseek-ai/dsh-commands` keeps both tools and simply has no slash command.
 * Making `commands` a hard dependency would keep the whole plugin pending in
 * every such profile, for a feature those profiles cannot surface anyway.
 *
 * @param {any} ctx - Plugin context.
 * @param {object} options - Wiring options.
 * @param {ReturnType<import('../core/provider.js').createProvider>} options.provider - Capability provider.
 * @returns {void}
 */
export function registerFigmaCommand(ctx, options) {
  const provider = options?.provider
  if (provider === undefined) throw new TypeError('registerFigmaCommand requires a provider')

  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.effect(
      () => {
        const dispose = commandCtx.commands.register({
          name: COMMAND_NAME,
          description: 'Read a Figma file: metadata, nodes, components, styles, or rendered images',
          input: { hint: '[op] <figma-link> [json-args]' },
          handler: (invocation) => executeFigmaCommand(provider, invocation),
        })
        console.log(`[figma-mcp-dsh] command registered — /${COMMAND_NAME}`)
        return () => {
          console.log(`[figma-mcp-dsh] command unregistered — /${COMMAND_NAME}`)
          dispose()
        }
      },
      'figma-mcp-dsh command',
    )
  })
}

/**
 * The session workspace root a spill file resolves against.
 *
 * @param {{agent?: any}} invocation - Command invocation.
 * @returns {string|undefined} Workspace root, when the host exposes one.
 */
function sessionCwdOf(invocation) {
  const cwd = invocation?.agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
}
