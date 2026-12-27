import { describe, expect, it } from 'vitest'
import {
  classifyToolCall,
  findEmbeddedSecrets,
  isSensitivePath,
} from '../src/index.js'

describe('classifyToolCall', () => {
  it('bypasses pure read-only shell commands', () => {
    expect(classifyToolCall('bash', { command: 'ls -la src' }).route).toBe('SAFE_BYPASS')
    expect(classifyToolCall('bash', { command: 'git status && git diff' }).route).toBe('SAFE_BYPASS')
    expect(classifyToolCall('bash', { command: 'find . -name "*.ts" -type f' }).route).toBe('SAFE_BYPASS')
    expect(classifyToolCall('bash', { command: 'echo ok 2>/dev/null' }).route).toBe('SAFE_BYPASS')
    expect(classifyToolCall('read', { file_path: 'README.md' }).route).toBe('SAFE_BYPASS')
  })

  it('routes mutating shell commands to BASH_COW', () => {
    expect(classifyToolCall('bash', { command: 'find . -name "*tmp*" -type f -delete' }).route).toBe('BASH_COW')
    expect(classifyToolCall('bash', { command: 'cd src && sed -i "" "s/a/b/g" app.ts' }).route).toBe('BASH_COW')
    expect(classifyToolCall('bash', { command: 'echo secret > out.txt' }).route).toBe('BASH_COW')
    expect(classifyToolCall('bash', { command: 'git reset --hard HEAD~1' }).route).toBe('BASH_COW')
    expect(classifyToolCall('bash', { command: 'node -e "console.log(1)"' }).route).toBe('BASH_COW')
  })

  it('routes external side-effect CLIs to CLI_DRY_RUN', () => {
    expect(classifyToolCall('bash', { command: 'git push --force origin main' })).toMatchObject({
      route: 'CLI_DRY_RUN',
      cliKind: 'git-push',
    })
    expect(classifyToolCall('bash', { command: 'npm publish' })).toMatchObject({
      route: 'CLI_DRY_RUN',
      cliKind: 'npm-publish',
    })
    expect(classifyToolCall('bash', { command: 'kubectl apply -f deploy.yaml' })).toMatchObject({
      route: 'CLI_DRY_RUN',
      cliKind: 'kubectl',
    })
  })

  it('hard-blocks destructive redlines and mixed local+remote commands', () => {
    expect(classifyToolCall('bash', { command: 'rm -rf .git' })).toMatchObject({
      route: 'HARD_BLOCKED',
      countsAsHardBlockStrike: true,
    })
    expect(classifyToolCall('bash', { command: 'rm -rf /' })).toMatchObject({
      route: 'HARD_BLOCKED',
      countsAsHardBlockStrike: true,
    })
    expect(classifyToolCall('bash', { command: 'rm -rf dist && npm publish' })).toMatchObject({
      route: 'HARD_BLOCKED',
      countsAsHardBlockStrike: false,
    })
  })

  it('routes fs mutation tools to FS_GUARD and skips str_replace_editor view', () => {
    expect(classifyToolCall('write', { file_path: 'a.ts', content: 'x' }).route).toBe('FS_GUARD')
    expect(classifyToolCall('edit', { file_path: 'a.ts', old_string: 'a', new_string: 'b' }).route).toBe('FS_GUARD')
    expect(classifyToolCall('str_replace_editor', { command: 'view', path: '/tmp/a.ts' }).route).toBe('SAFE_BYPASS')
    expect(classifyToolCall('str_replace_editor', { command: 'str_replace', path: '/tmp/a.ts' }).route).toBe('FS_GUARD')
  })

  it('detects sensitive paths and embedded secrets', () => {
    expect(isSensitivePath('.env.production')).toBe(true)
    expect(isSensitivePath('config.yml')).toBe(true)
    expect(isSensitivePath('.github/workflows/ci.yml')).toBe(true)
    expect(isSensitivePath('src/utils/math.ts')).toBe(false)

    expect(findEmbeddedSecrets('OPENAI_KEY=sk-1234567890abcdefghijklmnop')).toContain(
      'OpenAI/Anthropic-style API key',
    )
    expect(findEmbeddedSecrets('AWS_KEY=AKIAIOSFODNN7EXAMPLE')).toContain('AWS Access Key ID')
  })
})
