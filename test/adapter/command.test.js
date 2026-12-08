/**
 * The `/figma-mcp-dsh` slash command, without a host.
 *
 * `command.js` imports no host package and takes its provider by injection, so
 * every branch is reachable as a plain function: parsing, dispatch, result
 * shaping, and the registration definition. The registration half is checked
 * against a fake `ctx` because what matters there is the *definition* handed to
 * `commands.register` — the name a user types, the hint shown in the composer,
 * and that unloading unregisters rather than leaving a dead command behind.
 *
 * @module figma-mcp-dsh/test/adapter/command
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  COMMAND_NAME,
  executeFigmaCommand,
  formatCommandResult,
  parseCommandInput,
  registerFigmaCommand,
} from '../../src/adapter/command.js'

const LINK = 'https://www.figma.com/design/example/Test?node-id=12-345'

/**
 * A provider that answers with one canned value and records its calls.
 *
 * @param {unknown} result - Value `call()` resolves to.
 * @param {object[]} [calls] - Collector for `call()` inputs.
 * @returns {{listCapabilities: () => {text: string}, call: (input: object) => Promise<unknown>}} Fake provider.
 */
function fakeProvider(result, calls = []) {
  return {
    listCapabilities: () => ({ text: 'CAPABILITIES' }),
    call: async (input) => {
      calls.push(input)
      return result
    },
  }
}

/**
 * A command invocation as the host hands it over.
 *
 * @param {string} rawInput - Text after the command name.
 * @returns {{rawInput: string, signal: AbortSignal, agent: object}} Fake invocation.
 */
function invocation(rawInput) {
  return {
    rawInput,
    signal: new AbortController().signal,
    agent: { session: { header: { cwd: '/workspace' } } },
  }
}

/** A provider value shaped like a successful capability call. */
const SUCCESS = {
  structuredContent: { op: 'file_meta', ok: true, value: { name: 'Test' }, meta: {} },
  content: [{ type: 'text', text: '{"op":"file_meta"}' }],
}

test('an empty input shows usage and the capability directory', async () => {
  const { kind, text } = await executeFigmaCommand(fakeProvider(SUCCESS), invocation(''))
  assert.equal(kind, 'success')
  assert.match(text, /Usage:/)
  assert.match(text, /CAPABILITIES/)
})

test('help is the same as the empty input', async () => {
  const { kind, text } = await executeFigmaCommand(fakeProvider(SUCCESS), invocation(' help '))
  assert.equal(kind, 'success')
  assert.match(text, /Usage:/)
})

test('capabilities prints exactly the provider directory', async () => {
  const { kind, text } = await executeFigmaCommand(fakeProvider(SUCCESS), invocation('capabilities'))
  assert.equal(kind, 'success')
  assert.equal(text, 'CAPABILITIES')
})

test('a bare link is a file_meta shortcut', () => {
  const parsed = parseCommandInput(LINK)
  assert.deepEqual(parsed, { kind: 'call', op: 'file_meta', target: LINK, args: undefined })
})

test('op followed by a target parses as that capability', () => {
  const parsed = parseCommandInput(`file_nodes ${LINK}`)
  assert.deepEqual(parsed, { kind: 'call', op: 'file_nodes', target: LINK, args: undefined })
})

test('a JSON object after the target becomes capability args', async () => {
  const calls = []
  await executeFigmaCommand(fakeProvider(SUCCESS, calls), invocation(`file_nodes ${LINK} {"depth":1}`))
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, { depth: 1 })
  assert.equal(calls[0].op, 'file_nodes')
})

test('invalid JSON is refused without touching the provider', async () => {
  const calls = []
  const { kind, text } = await executeFigmaCommand(fakeProvider(SUCCESS, calls), invocation(`file_nodes ${LINK} {bad`))
  assert.equal(kind, 'error')
  assert.match(text, /Invalid JSON args/)
  assert.equal(calls.length, 0)
})

test('a successful call forwards op, target, cwd, and the summary format', async () => {
  const calls = []
  const { kind, text } = await executeFigmaCommand(fakeProvider(SUCCESS, calls), invocation(`file_meta ${LINK}`))
  assert.equal(kind, 'success')
  assert.match(text, /file_meta/)
  assert.equal(calls[0].target, LINK)
  assert.equal(calls[0].cwd, '/workspace')
  assert.equal(calls[0].format, 'summary')
  assert.ok(calls[0].signal instanceof AbortSignal)
})

test('a structured failure becomes an error result, not a throw', async () => {
  const failure = {
    structuredContent: { op: 'file_meta', ok: false, error: { kind: 'not_found', message: 'no such file' } },
    content: [{ type: 'text', text: '{"ok":false}' }],
  }
  const { kind, text } = await executeFigmaCommand(fakeProvider(failure), invocation(LINK))
  assert.equal(kind, 'error')
  assert.match(text, /not_found/)
})

test('a rendered image is reported as omitted, not silently dropped', () => {
  const text = formatCommandResult({
    structuredContent: { op: 'image_render', ok: true, value: { images: [] } },
    content: [{ type: 'text', text: '{}' }, { type: 'image', data: '…' }],
  })
  assert.match(text, /1 rendered image\(s\) omitted/)
})

test('the registration hands the host the name, hint, and a handler', () => {
  const captured = {}
  const commands = {
    register(definition) {
      captured.definition = definition
      return () => {}
    },
  }
  const scope = {
    commands,
    effect(callback) {
      return callback()
    },
  }
  const ctx = {
    inject(deps, callback) {
      captured.deps = deps
      callback(scope)
    },
  }

  const log = console.log
  console.log = () => {}
  try {
    registerFigmaCommand(ctx, { provider: fakeProvider(SUCCESS) })
  } finally {
    console.log = log
  }

  assert.deepEqual(captured.deps, ['commands'])
  assert.equal(captured.definition.name, COMMAND_NAME)
  assert.equal(captured.definition.name, 'figma-mcp-dsh')
  assert.equal(captured.definition.input.hint, '[op] <figma-link> [json-args]')
  assert.equal(typeof captured.definition.handler, 'function')
  assert.ok(captured.definition.description.length > 0)
})

test('unloading disposes the registration', () => {
  let disposed = 0
  let unregister
  const scope = {
    commands: {
      register() {
        return () => {
          disposed += 1
        }
      },
    },
    effect(callback) {
      // The real `effect()` runs the callback now and owns its returned
      // disposer; keeping the returned closure is what lets this test simulate
      // the plugin unloading.
      unregister = callback()
      return unregister
    },
  }
  const ctx = {
    inject(_deps, callback) {
      callback(scope)
    },
  }

  const log = console.log
  console.log = () => {}
  try {
    registerFigmaCommand(ctx, { provider: fakeProvider(SUCCESS) })
  } finally {
    console.log = log
  }

  assert.equal(typeof unregister, 'function')
  assert.equal(disposed, 0)
  unregister()
  assert.equal(disposed, 1)
})
