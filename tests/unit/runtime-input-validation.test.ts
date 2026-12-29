import express from 'express'
import assert from 'node:assert'
import { afterEach, describe, test } from 'node:test'
import { setRuntimeOptions } from '../../src'
import {
  validateAndParse,
  validateAndParseResponse
} from '../../src/runtime/validator'

const parseBody = async (schema: unknown, body: unknown) => {
  const [value] = await validateAndParse(
    {
      body,
      headers: { 'content-type': 'application/json' },
      readableEnded: true
    } as unknown as express.Request,
    {},
    {
      params: [{ name: 'body', in: 'body' }] as any,
      body: {
        required: true,
        content: { 'application/json': { schema: schema as any } }
      }
    }
  )
  return value
}

afterEach(() => {
  setRuntimeOptions({
    features: {
      enableLogUnexpectedAdditionalData: false,
      enableThrowOnUnexpectedAdditionalData: false
    }
  })
})

describe('numeric body fields', () => {
  const schema = {
    type: 'object',
    properties: { quantity: { type: 'number' } },
    required: ['quantity']
  }

  test('accepts a number unchanged', async () => {
    const value = await parseBody(schema, { quantity: 5 })
    assert.deepStrictEqual(value, { quantity: 5 })
  })

  const invalidValues: Array<{ label: string; value: unknown }> = [
    { label: '"5"', value: '5' },
    { label: 'an empty string', value: '' },
    { label: 'true', value: true },
    { label: '[5]', value: [5] },
    { label: '["7"]', value: ['7'] },
    { label: 'NaN', value: NaN },
    { label: 'Infinity', value: Infinity }
  ]
  for (const { label, value } of invalidValues) {
    test(`rejects ${label}`, async () => {
      await assert.rejects(parseBody(schema, { quantity: value }), {
        name: 'ValidateError',
        message: 'This property must be a number'
      })
    })
  }
})

test('a numeric query parameter named body is still parsed', async () => {
  const [value] = await validateAndParse(
    { query: { body: '5' }, headers: {} } as unknown as express.Request,
    {},
    {
      params: [{ name: 'body', in: 'query', schema: { type: 'number' } }] as any
    }
  )

  assert.strictEqual(value, 5)
})

const responseRules = (schema: unknown) => ({
  200: {
    description: 'OK',
    content: { 'application/json': { schema: schema as any } }
  }
})

describe('readOnly body properties', () => {
  test('are not copied when additionalProperties is a schema', async () => {
    const value = await parseBody(
      {
        type: 'object',
        properties: { companyId: { type: 'string', readOnly: true } },
        additionalProperties: { type: 'string' }
      },
      { companyId: 'globex', other: 'kept' }
    )

    assert.deepStrictEqual(value, { other: 'kept' })
  })

  test('are not copied when additionalProperties is true', async () => {
    setRuntimeOptions({
      features: { enableThrowOnUnexpectedAdditionalData: true }
    })

    const value = await parseBody(
      {
        type: 'object',
        properties: { companyId: { type: 'string', readOnly: true } },
        additionalProperties: true
      },
      { companyId: 'globex', other: 'kept' }
    )

    assert.deepStrictEqual(value, { other: 'kept' })
  })

  test('remain in responses when additionalProperties is a schema', () => {
    const value = validateAndParseResponse(
      { companyId: 'globex', other: 'kept' },
      {},
      responseRules({
        type: 'object',
        properties: { companyId: { type: 'string', readOnly: true } },
        additionalProperties: { type: 'string' }
      }),
      '200',
      'application/json'
    )

    assert.deepStrictEqual(value, { companyId: 'globex', other: 'kept' })
  })

  test('remain in responses when additionalProperties is true', () => {
    setRuntimeOptions({
      features: { enableThrowOnUnexpectedAdditionalData: true }
    })

    const value = validateAndParseResponse(
      { companyId: 'globex', other: 'kept' },
      {},
      responseRules({
        type: 'object',
        properties: { companyId: { type: 'string', readOnly: true } },
        additionalProperties: true
      }),
      '200',
      'application/json'
    )

    assert.deepStrictEqual(value, { companyId: 'globex', other: 'kept' })
  })
})
