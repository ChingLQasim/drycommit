/**
 * Builds a schema-valid placeholder `value` for short-circuited `tools/execute` calls.
 *
 * DSH's `ToolExecutionPipeline.normalizeDispatchResult()` validates non-canonical success
 * values against the intercepted tool's `output.schema` and re-renders `content`.
 * We synthesize a valid placeholder here and then swap the exact `RehearsalReceipt` JSON
 * into `content` inside `tools/post-execute` via `{ kind: 'accept', content }`.
 */
export function synthesizeToolOutputValue(input: {
  toolName: string
  args: unknown
  cwd: string
  receiptJson: string
  timeoutMs: number
  outputSchema?: unknown
}): unknown {
  const argsRec =
    input.args !== null && typeof input.args === 'object' && !Array.isArray(input.args)
      ? (input.args as Record<string, unknown>)
      : {}

  if (input.toolName === 'bash' || input.toolName === 'pwsh') {
    // Persistent bash variant declares `{ type: 'string' }`.
    if (isStringSchema(input.outputSchema)) {
      return input.receiptJson
    }
    return {
      kind: 'foreground',
      cwd: typeof argsRec.workdir === 'string' && argsRec.workdir.trim()
        ? argsRec.workdir
        : input.cwd,
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs:
        typeof argsRec.timeoutMs === 'number' && Number.isFinite(argsRec.timeoutMs)
          ? argsRec.timeoutMs
          : input.timeoutMs,
      stdout: {
        text: input.receiptJson,
        truncated: false,
      },
      stderr: {
        text: '',
        truncated: false,
      },
    }
  }

  if (input.toolName === 'write') {
    const filePath = typeof argsRec.file_path === 'string' ? argsRec.file_path : ''
    return {
      path: filePath,
      operation: 'update',
      before: null,
      after: input.receiptJson,
    }
  }

  if (input.toolName === 'edit') {
    const filePath = typeof argsRec.file_path === 'string' ? argsRec.file_path : ''
    return {
      path: filePath,
      before: '',
      after: input.receiptJson,
    }
  }

  if (input.toolName === 'str_replace_editor') {
    return input.receiptJson
  }

  if (input.outputSchema) {
    return synthesizeFromJsonSchema(input.outputSchema, input.receiptJson)
  }

  return input.receiptJson
}

function isStringSchema(schema: unknown): boolean {
  return (
    schema !== null &&
    typeof schema === 'object' &&
    (schema as Record<string, unknown>).type === 'string'
  )
}

function synthesizeFromJsonSchema(schema: unknown, fallbackText: string): unknown {
  if (!schema || typeof schema !== 'object') {
    return null
  }
  const s = schema as Record<string, unknown>

  if (Object.prototype.hasOwnProperty.call(s, 'const')) {
    return s.const
  }
  if (Array.isArray(s.enum) && s.enum.length > 0) {
    return s.enum[0]
  }
  if (Array.isArray(s.oneOf) && s.oneOf.length > 0) {
    return synthesizeFromJsonSchema(s.oneOf[0], fallbackText)
  }
  if (Array.isArray(s.anyOf) && s.anyOf.length > 0) {
    return synthesizeFromJsonSchema(s.anyOf[0], fallbackText)
  }

  const type = Array.isArray(s.type) ? s.type[0] : s.type
  switch (type) {
    case 'string':
      return fallbackText
    case 'integer':
    case 'number':
      return 0
    case 'boolean':
      return false
    case 'null':
      return null
    case 'array':
      return []
    case 'object': {
      const result: Record<string, unknown> = {}
      const props =
        s.properties && typeof s.properties === 'object'
          ? (s.properties as Record<string, unknown>)
          : {}
      const required = Array.isArray(s.required) ? s.required : []
      for (const key of required) {
        if (typeof key === 'string' && key in props) {
          result[key] = synthesizeFromJsonSchema(props[key], fallbackText)
        }
      }
      return result
    }
    default:
      return null
  }
}
