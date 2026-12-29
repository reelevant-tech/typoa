import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import YAML from 'yamljs'

const workflowsDirectory = path.resolve(__dirname, '../../.github/workflows')
const workflowFiles = fs
  .readdirSync(workflowsDirectory)
  .filter(file => file.endsWith('.yml') || file.endsWith('.yaml'))

test('external GitHub Actions are pinned to full commit SHAs', () => {
  assert.ok(workflowFiles.length > 0)
  for (const file of workflowFiles) {
    const content = fs.readFileSync(path.join(workflowsDirectory, file), 'utf8')
    for (const [index, line] of content.split('\n').entries()) {
      const match = line.match(/^\s*-?\s*uses:\s*([^\s#]+)/)
      if (!match || match[1].startsWith('./')) continue
      const ref = match[1].split('@')[1]
      assert.match(
        ref ?? '',
        /^[0-9a-f]{40}$/,
        `${file}:${index + 1} must pin ${match[1]} to a full commit SHA`
      )
    }
  }
})

test('coverage write permissions are scoped to the test job', () => {
  const workflow = YAML.load(path.join(workflowsDirectory, 'main.yml')) as {
    permissions: Record<string, string>
    jobs: Record<string, { permissions?: Record<string, string> }>
  }

  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.deepEqual(workflow.jobs.test.permissions, {
    contents: 'read',
    'pull-requests': 'write',
    issues: 'write'
  })
  assert.equal(workflow.jobs.compatibility.permissions, undefined)
  assert.equal(workflow.jobs.lint.permissions, undefined)
})
