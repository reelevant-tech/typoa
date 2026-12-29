import express from 'express'
import { OpenAPIV3 } from 'openapi-types'
import { buildRef } from './ref'
import { BodyDiscriminatorFunction } from './decorators'
import { options } from '../option'
import { CustomLogger } from '../logger'

const { features } = options

type ValidationErrorDetail = { errorMessage: string; fieldName: string }
export class ValidateError extends Error {
  public status = 400
  public name = 'ValidateError'

  constructor(
    public fields: Record<
      string,
      {
        message: string
        value?: any
        details?: Array<ValidationErrorDetail>
      }
    >,
    public message: string
  ) {
    super(message)
  }
}

type ValidationRules = {
  params: OpenAPIV3.ParameterObject[]
  body?: OpenAPIV3.RequestBodyObject
  bodyDiscriminatorFn?: BodyDiscriminatorFunction
}

type Schema = OpenAPIV3.SchemaObject | OpenAPIV3.ReferenceObject
type ValidationDocument = {
  schemas: OpenAPIV3.ComponentsObject['schemas']
  rules: ValidationRules
}
const recursiveSchemas = new WeakMap<object, WeakMap<Schema, boolean>>()

export async function validateAndParse(
  req: express.Request,
  schemas: OpenAPIV3.ComponentsObject['schemas'],
  rules: ValidationRules,
  diagnostics?: {
    schemas: OpenAPIV3.ComponentsObject['schemas']
    rules: ValidationRules
  }
): Promise<any[]> {
  const runtimeSchemas = diagnostics?.schemas ?? schemas
  const runtimeRules = diagnostics?.rules ?? rules
  let discriminatorResult: ReturnType<BodyDiscriminatorFunction> | undefined
  const bodyDiscriminatorFn = runtimeRules.bodyDiscriminatorFn
    ? (request: express.Request) =>
        (discriminatorResult ??= Promise.resolve().then(() =>
          runtimeRules.bodyDiscriminatorFn!(request)
        ))
    : undefined
  return await validateRequest(
    req,
    runtimeSchemas,
    { ...runtimeRules, bodyDiscriminatorFn },
    diagnostics ? { schemas, rules } : undefined
  )
}

async function validateRequest(
  req: express.Request,
  schemas: OpenAPIV3.ComponentsObject['schemas'],
  rules: ValidationRules,
  fallback?: ValidationDocument
): Promise<any[]> {
  const logger = options.getCustomLogger()

  const args: any[] = []
  for (const [index, param] of (rules.params || []).entries()) {
    // Handling @Request()
    if (param.in === 'request') {
      args.push(req)
      continue
    }
    // Handling body
    if (param.in === 'body') {
      args.push(
        await validateBody(
          req,
          rules.body!,
          rules.bodyDiscriminatorFn,
          schemas,
          logger,
          fallback
        )
      )
      continue
    }
    // Handling other params: header, query and path
    let value: string | undefined | string[]
    switch (param.in) {
      case 'header':
        value = req.headers[param.name]
        break
      case 'query':
        value = req.query[param.name] as string | undefined | string[]

        const schema = param.schema!
        if (
          'type' in schema &&
          schema.type === 'boolean' &&
          value?.length === 0
        ) {
          value = 'true' // allow empty values for param boolean
        }
        if (
          'type' in schema &&
          schema.type === 'array' &&
          typeof value === 'string'
        ) {
          value = [value]
        }
        break
      case 'path':
        value = req.params[param.name]
        break
    }
    const isUndefined = typeof value === 'undefined'
    if (param.required === true && isUndefined) {
      throw new ValidateError(
        {
          [param.name]: {
            message: 'Param is required',
            value
          }
        },
        'Missing parameter'
      )
    }
    // Don't validate
    if (isUndefined) {
      args.push(undefined)
      continue
    }
    const validationResponse = validateRequestValue(
      param.name,
      value,
      param.schema!,
      schemas,
      logger,
      fallback && {
        schema: fallback.rules.params[index]?.schema,
        schemas: fallback.schemas
      }
    )
    if (!validationResponse.succeed) {
      throw new ValidateError(
        {
          [param.name]: {
            message: validationResponse.errorMessage,
            value,
            details: validationResponse.details
          }
        },
        'Missing parameter'
      )
    }
    args.push(validationResponse.value)
  }
  return args
}

export function validateAndParseResponse(
  data: unknown,
  schemas: OpenAPIV3.ComponentsObject['schemas'],
  rules: Record<string, OpenAPIV3.ResponseObject>,
  statusCode: string,
  contentType: string
): unknown {
  const logger = options.getCustomLogger()
  try {
    const rule = rules[statusCode] ?? rules.default
    if (!rule)
      throw new ValidateError(
        {
          response: {
            message: `Missing response schema for status code ${statusCode}`
          }
        },
        'Invalid status code'
      )
    const expectedSchema = rule.content?.[contentType]?.schema
    if (typeof expectedSchema === 'undefined') {
      if (typeof data === 'undefined' || data === null) {
        return data
      }
      logger.error(`Schema is not found for '${contentType}', throwing error`)
      throw new ValidateError({}, 'This content-type is not allowed')
    }
    const ValidationResponse = validateAndParseValueAgainstSchema(
      'response',
      data,
      expectedSchema,
      schemas,
      'unknown',
      logger
    )
    if (!ValidationResponse.succeed) {
      throw new ValidateError(
        { response: { message: ValidationResponse.errorMessage } },
        'Invalid response'
      )
    }
    return ValidationResponse.value
  } catch (e) {
    if (e instanceof ValidateError) {
      // validation error on the result is a server, not client error
      e.status = 500
    }
    throw e
  }
}

async function validateBody(
  req: express.Request,
  rule: OpenAPIV3.RequestBodyObject,
  discriminatorFn: BodyDiscriminatorFunction | undefined,
  schemas: OpenAPIV3.ComponentsObject['schemas'],
  logger: CustomLogger,
  fallback?: ValidationDocument
): Promise<unknown> {
  const body = req.body
  const contentType = (req.headers['content-type'] ?? 'application/json').split(
    ';'
  )[0]

  const expectedSchema = rule.content[contentType]?.schema
  if (typeof expectedSchema === 'undefined') {
    logger.error(`Schema is not found for '${contentType}', throwing error`)
    throw new ValidateError({}, 'This content-type is not allowed')
  }

  if (req.readableEnded === false) {
    const contentLength = req.headers['content-length']
    const hasRequestBody =
      typeof req.headers['transfer-encoding'] !== 'undefined' ||
      (typeof contentLength !== 'undefined' && contentLength !== '0')

    if (hasRequestBody) {
      if (features?.enableSkipBodyValidationWhenStreamNotRead === true) {
        logger.debug(`Body has not be parsed, body validation skipped!`)
        return body
      }
      throw new ValidateError(
        {
          body: {
            message: 'Body could not be parsed'
          }
        },
        'Body could not be parsed'
      )
    }
    if (!hasRequestBody) {
      if (rule.required !== true) {
        return body
      }
      throw new ValidateError(
        {
          body: {
            message: 'Body is required'
          }
        },
        'Missing body'
      )
    }
  }

  if (discriminatorFn) {
    const schemaName = await discriminatorFn(req)
    const validationResult = validateRequestValue(
      'body',
      body,
      { $ref: buildRef(schemaName) },
      schemas,
      logger,
      fallback && {
        schema: { $ref: buildRef(schemaName) },
        schemas: fallback.schemas
      },
      true
    )
    if (validationResult.succeed) {
      return validationResult.value
    }
    // Extract the failing value from the body based on the field path
    const fieldPath = validationResult.fieldName || 'body'
    const failingValue =
      fieldPath === 'body'
        ? body
        : getNestedValue(body, fieldPath.replace('body.', ''))
    const errorField: {
      message: string
      value?: any
      details: Array<ValidationErrorDetail>
    } = {
      message: validationResult.errorMessage,
      details: validationResult.details ?? []
    }
    if (failingValue !== null && failingValue !== undefined) {
      errorField.value = failingValue
    }
    throw new ValidateError(
      {
        [fieldPath]: errorField
      },
      validationResult.errorMessage
    )
  }
  const validationResult = validateRequestValue(
    'body',
    body,
    expectedSchema,
    schemas,
    logger,
    fallback && {
      schema: fallback.rules.body?.content[contentType]?.schema,
      schemas: fallback.schemas
    },
    true
  )
  if (validationResult.succeed) {
    return validationResult.value
  }
  const fieldPath = validationResult.fieldName || 'body'
  const failingValue =
    fieldPath === 'body'
      ? body
      : getNestedValue(body, fieldPath.replace('body.', ''))
  const errorField: {
    message: string
    value?: any
    details: Array<ValidationErrorDetail>
  } = {
    message: validationResult.errorMessage,
    details: validationResult.details ?? []
  }
  if (failingValue !== null && failingValue !== undefined) {
    errorField.value = failingValue
  }
  throw new ValidateError(
    {
      [fieldPath]: errorField
    },
    validationResult.errorMessage
  )
}

function validateRequestValue(
  name: string,
  value: unknown,
  schema: Schema,
  schemas: OpenAPIV3.ComponentsObject['schemas'],
  logger: CustomLogger,
  fallback?: {
    schema?: Schema
    schemas: OpenAPIV3.ComponentsObject['schemas']
  },
  isInBody = false
): SafeValidatedValue {
  if (fallback?.schema && hasSchemaCycle(schema, schemas)) {
    const result = validateAndParseValueAgainstSchema(
      name,
      value,
      fallback.schema,
      fallback.schemas,
      'unknown',
      logger,
      isInBody
    )
    if (result.succeed) return result
    const diagnostic = validateAndParseValueAgainstSchema(
      name,
      value,
      schema,
      schemas,
      'unknown',
      logger,
      isInBody
    )
    return diagnostic.succeed ? result : diagnostic
  }
  return validateAndParseValueAgainstSchema(
    name,
    value,
    schema,
    schemas,
    'unknown',
    logger,
    isInBody
  )
}

function hasSchemaCycle(
  schema: Schema,
  schemas: OpenAPIV3.ComponentsObject['schemas']
): boolean {
  if (!schemas) return false
  let cache = recursiveSchemas.get(schemas)
  if (!cache) {
    cache = new WeakMap()
    recursiveSchemas.set(schemas, cache)
  }
  const active = new Set<Schema>()
  const visit = (current: Schema): boolean => {
    const cached = cache.get(current)
    if (cached !== undefined) return cached
    if (active.has(current)) return true
    active.add(current)
    let children: Schema[]
    if ('$ref' in current) {
      const target = schemas[current.$ref.slice('#/components/schemas/'.length)]
      children = target ? [target] : []
    } else {
      children = [
        ...Object.values(current.properties ?? {}),
        ...(current.allOf ?? []),
        ...(current.anyOf ?? []),
        ...(current.oneOf ?? []),
        ...(current.not ? [current.not] : []),
        ...('items' in current ? [current.items] : []),
        ...(typeof current.additionalProperties === 'object'
          ? [current.additionalProperties]
          : [])
      ]
    }
    const recursive = children.some(visit)
    active.delete(current)
    cache.set(current, recursive)
    return recursive
  }
  return visit(schema)
}

function getFromRef(
  schema:
    | OpenAPIV3.ReferenceObject
    | OpenAPIV3.ArraySchemaObject
    | OpenAPIV3.NonArraySchemaObject,
  schemas: OpenAPIV3.ComponentsObject['schemas']
): OpenAPIV3.ArraySchemaObject | OpenAPIV3.NonArraySchemaObject {
  if ('$ref' in schema) {
    const schemaName =
      schemas![schema.$ref.substr('#/components/schemas/'.length)]
    if (typeof schemaName === 'undefined') {
      throw new Error(`Schema '${schema.$ref}' not found`)
    }
    return getFromRef(schemaName, schemas)
  }
  return schema
}

function getNestedValue(obj: any, path: string): any {
  const parts = path.split('.')
  let current = obj
  for (const part of parts) {
    if (current == null || typeof current !== 'object') {
      return undefined
    }
    // Handle array indices
    if (/^\d+$/.test(part)) {
      current = current[parseInt(part, 10)]
    } else {
      current = current[part]
    }
  }
  return current
}

function isWildcardSchema(
  schema: Schema,
  schemas: OpenAPIV3.ComponentsObject['schemas']
): boolean {
  const visited = new Set<string>()
  while ('$ref' in schema) {
    if (visited.has(schema.$ref)) return false
    visited.add(schema.$ref)
    const target = schemas?.[schema.$ref.slice('#/components/schemas/'.length)]
    if (!target) return false
    schema = target
  }
  return (
    schema.description === 'Can be any value' &&
    schema.nullable === true &&
    Object.keys(schema).every(
      key => key === 'description' || key === 'nullable'
    )
  )
}

function isNullableSchema(
  schema: OpenAPIV3.ReferenceObject | OpenAPIV3.SchemaObject,
  schemas: OpenAPIV3.ComponentsObject['schemas']
): boolean {
  const resolved = getFromRef(schema, schemas)
  return (
    resolved.nullable === true ||
    ('x-typoa-nullable' in resolved && resolved['x-typoa-nullable'] === true) ||
    (resolved.allOf !== undefined &&
      resolved.allOf.length > 0 &&
      resolved.allOf.every(member => isNullableSchema(member, schemas)))
  )
}

type SafeValidatedValue =
  | {
      succeed: false
      value?: unknown
      errorMessage: string
      fieldName: string
      details?: Array<ValidationErrorDetail>
    }
  | { succeed: true; value: unknown }
function validateAndParseValueAgainstSchema(
  name: string,
  value: unknown,
  schema:
    | OpenAPIV3.ReferenceObject
    | OpenAPIV3.ArraySchemaObject
    | OpenAPIV3.NonArraySchemaObject,
  schemas: OpenAPIV3.ComponentsObject['schemas'],
  parentType: 'allOf' | 'oneOf' | 'array' | 'object' | 'unknown',
  logger: CustomLogger,
  isInBody = false
): SafeValidatedValue {
  const currentSchema = getFromRef(schema, schemas)
  // Nullable
  if (value === null) {
    if (isNullableSchema(currentSchema, schemas)) {
      // `null` is a valid value of a nullable schema and must survive as `null`.
      // Returning `currentSchema.default` when no default is declared yields
      // `undefined`, which `res.json()` drops and an ORM `save()` skips — a client
      // sending `{ "field": null }` to clear a field would silently change nothing.
      // A declared default keeps the previous behaviour.
      return { succeed: true, value: currentSchema.default ?? null }
    }
    return {
      succeed: false,
      errorMessage: `This property is not nullable`,
      fieldName: name
    }
  }
  if (
    'x-typoa-nullable' in currentSchema &&
    currentSchema['x-typoa-nullable'] === true &&
    currentSchema.anyOf?.[0]
  ) {
    return validateAndParseValueAgainstSchema(
      `${name}.0`,
      value,
      currentSchema.anyOf[0],
      schemas,
      'allOf',
      logger,
      isInBody
    )
  }
  // Strings
  if (currentSchema.type === 'string') {
    // Special case for date formats: a Date instance is a valid value for both.
    // `date-time` is left to JSON serialisation (full ISO string); `date` is a
    // calendar day, so the time part is cut off here — leaving it to the client
    // would hand a UTC midnight to every other time zone as the previous evening.
    if (value instanceof Date && currentSchema.format === 'date-time') {
      return { succeed: true, value }
    }
    if (value instanceof Date && currentSchema.format === 'date') {
      if (isNaN(value.getTime())) {
        return {
          succeed: false,
          errorMessage: 'This property must be a valid date',
          fieldName: name
        }
      }
      return { succeed: true, value: value.toISOString().slice(0, 10) }
    }
    // Special case for binary format
    if (currentSchema.format === 'binary' && Buffer.isBuffer(value)) {
      return { succeed: true, value }
    }
    if (typeof value !== 'string') {
      return {
        succeed: false,
        errorMessage: `This property must be a string`,
        fieldName: name
      }
    }
    if (
      typeof currentSchema.minLength !== 'undefined' &&
      value.length < currentSchema.minLength
    ) {
      return {
        succeed: false,
        errorMessage: `This property must have ${currentSchema.minLength} characters minimum`,
        fieldName: name
      }
    }
    if (
      typeof currentSchema.maxLength !== 'undefined' &&
      value.length > currentSchema.maxLength
    ) {
      return {
        succeed: false,
        errorMessage: `This property can have ${currentSchema.maxLength} characters maximum`,
        fieldName: name
      }
    }
    if (currentSchema.enum && currentSchema.enum.includes(value) === false) {
      return {
        succeed: false,
        errorMessage: `This property must be one of ${currentSchema.enum}`,
        fieldName: name,
        value
      }
    }
    if (currentSchema.pattern) {
      const patternResult = validateAndParsePattern(
        name,
        value,
        currentSchema.pattern
      )
      if (!patternResult.succeed) {
        return {
          succeed: false,
          errorMessage: patternResult.errorMessage,
          fieldName: name
        }
      }
    }
    if (currentSchema.format) {
      const formatResult = validateAndParseFormat(
        name,
        value,
        currentSchema.format,
        logger
      )
      if (!formatResult.succeed) {
        return {
          succeed: false,
          errorMessage: formatResult.errorMessage,
          fieldName: name
        }
      }
    }
    return { succeed: true, value }
  }
  // Numbers
  if (currentSchema.type === 'number') {
    // Note: in body we don't want to parseFloat() because fields should
    // already be parsed. And we don't want to transform a field with type string | number
    // into a number if it's a string in the body
    const parsedValue = isInBody ? value : parseFloat(String(value))
    if (
      typeof parsedValue !== 'number' ||
      Number.isNaN(parsedValue) ||
      (isInBody && !Number.isFinite(parsedValue))
    ) {
      return {
        succeed: false,
        errorMessage: 'This property must be a number',
        fieldName: name
      }
    }
    if (typeof currentSchema.minimum !== 'undefined') {
      if (parsedValue < currentSchema.minimum) {
        return {
          succeed: false,
          errorMessage: `This property must be >= ${currentSchema.minimum}`,
          fieldName: name
        }
      }
    }
    if (typeof currentSchema.maximum !== 'undefined') {
      if (parsedValue > currentSchema.maximum) {
        return {
          succeed: false,
          errorMessage: `This property must be <= ${currentSchema.maximum}`,
          fieldName: name
        }
      }
    }
    if (
      currentSchema.enum &&
      currentSchema.enum.includes(parsedValue) === false
    ) {
      return {
        succeed: false,
        errorMessage: `This property must be one of ${currentSchema.enum}`,
        fieldName: name,
        value
      }
    }
    return { succeed: true, value: parsedValue }
  }
  // Boolean
  if (currentSchema.type === 'boolean') {
    const parsedValue = String(value)
    if (['0', '1', 'false', 'true'].includes(parsedValue) === false) {
      return {
        succeed: false,
        errorMessage: 'This property must be a boolean',
        fieldName: name
      }
    }
    return {
      succeed: true,
      value: parsedValue === '1' || parsedValue === 'true'
    }
  }
  // Array
  if (currentSchema.type === 'array') {
    if (!Array.isArray(value)) {
      return {
        succeed: false,
        errorMessage: 'This property must be an array',
        fieldName: name
      }
    }
    if (
      typeof currentSchema.minItems !== 'undefined' &&
      value.length < currentSchema.minItems
    ) {
      return {
        succeed: false,
        errorMessage: `This property must have ${currentSchema.minItems} items minimum`,
        fieldName: name
      }
    }
    if (
      typeof currentSchema.maxItems !== 'undefined' &&
      value.length > currentSchema.maxItems
    ) {
      return {
        succeed: false,
        errorMessage: `This property can have ${currentSchema.maxItems} items maximum`,
        fieldName: name
      }
    }
    if (currentSchema.type === 'array') {
      const values = value.map((item, i) =>
        validateAndParseValueAgainstSchema(
          `${name}.${i}`,
          item,
          currentSchema.items,
          schemas,
          'array',
          logger,
          isInBody
        )
      )
      const everyItemIsGood = values.every(value => value.succeed)
      const firstFailure = values.find(value => value.succeed === false)
      return everyItemIsGood
        ? { succeed: true, value: values.map(({ value }) => value) }
        : {
            succeed: false,
            errorMessage: firstFailure?.errorMessage ?? '',
            fieldName: firstFailure?.fieldName ?? name
          }
    }
  }
  // Object
  if (currentSchema.type === 'object') {
    if (typeof value !== 'object' || Array.isArray(value) === true) {
      return {
        succeed: false,
        errorMessage: 'This property must be an object',
        fieldName: name
      }
    }
    const filteredProperties: Record<string, unknown> = {}
    const isRequestBody = isInBody
    const readOnlyPropertyNames = Object.keys(
      currentSchema.properties || {}
    ).filter(propName => {
      const val = currentSchema.properties![propName]
      return 'readOnly' in val && val.readOnly === true
    })
    const propertyNames = Object.keys(currentSchema.properties || {}).filter(
      propName => !readOnlyPropertyNames.includes(propName)
    )

    for (const propName of propertyNames) {
      const propValue = (value as Record<string, unknown>)[propName]
      const isNotDefined = typeof propValue === 'undefined'
      const propSchema = currentSchema.properties![propName]
      const isAnyValue =
        '$ref' in propSchema && isWildcardSchema(propSchema, schemas)
      if (
        currentSchema.required?.includes(propName) &&
        isNotDefined === true &&
        isAnyValue === false
      ) {
        return {
          succeed: false,
          errorMessage: `Property ${propName} is required`,
          fieldName: `${name}.${propName}`
        }
      }
      if (isNotDefined === false) {
        const validationResult = validateAndParseValueAgainstSchema(
          `${name}.${propName}`,
          propValue,
          currentSchema.properties![propName],
          schemas,
          'unknown',
          logger,
          isInBody
        )
        if (!validationResult.succeed) {
          return validationResult
        }
        filteredProperties[propName] = validationResult.value
      } else {
        const propertySchema = getFromRef(
          currentSchema.properties![propName],
          schemas
        )
        if (propertySchema.default) {
          filteredProperties[propName] = propertySchema.default
        }
      }
    }

    // Check for additional properties
    // Compare against schema property names (excluding readOnly) to identify additional keys
    const additionalKeys = Object.keys(value).filter(
      key => propertyNames.includes(key) === false
    )
    if (
      parentType !== 'allOf' &&
      (features?.enableThrowOnUnexpectedAdditionalData ||
        features?.enableLogUnexpectedAdditionalData) &&
      currentSchema.additionalProperties === false
    ) {
      if (additionalKeys.length > 0) {
        if (features.enableLogUnexpectedAdditionalData) {
          logger.warn(
            `Additional properties are not allowed. Found: ${additionalKeys.join(', ')}`
          )
        }
        if (features.enableThrowOnUnexpectedAdditionalData) {
          return {
            succeed: false,
            errorMessage: `Additional properties are not allowed. Found: ${additionalKeys.join(', ')}`,
            fieldName: name
          }
        }
      }
    } else if (
      features?.enableThrowOnUnexpectedAdditionalData &&
      currentSchema.additionalProperties === true
    ) {
      for (const propName of additionalKeys) {
        if (isRequestBody && readOnlyPropertyNames.includes(propName)) continue
        const propValue = (value as Record<string, unknown>)[propName]
        if (typeof propValue !== 'undefined') {
          filteredProperties[propName] = propValue
        }
      }
    } else if (
      currentSchema.additionalProperties &&
      typeof currentSchema.additionalProperties !== 'boolean'
    ) {
      // additionalProperties is a schema object - validate against it
      for (const propName of additionalKeys) {
        if (isRequestBody && readOnlyPropertyNames.includes(propName)) continue
        const propValue = (value as Record<string, unknown>)[propName]
        if (typeof propValue !== 'undefined') {
          const validationResult = validateAndParseValueAgainstSchema(
            `${name}.${propName}`,
            propValue,
            currentSchema.additionalProperties as any,
            schemas,
            'unknown',
            logger,
            isInBody
          )
          if (!validationResult.succeed) {
            return validationResult
          }
          filteredProperties[propName] = validationResult.value
        }
      }
    } else {
      if (
        parentType !== 'allOf' &&
        (features?.enableThrowOnUnexpectedAdditionalData ||
          features?.enableLogUnexpectedAdditionalData) &&
        additionalKeys.length > 0
      ) {
        if (features.enableLogUnexpectedAdditionalData) {
          logger.warn(
            `Additional properties are not allowed. Found: ${additionalKeys.join(', ')}`
          )
        }
        if (features.enableThrowOnUnexpectedAdditionalData) {
          return {
            succeed: false,
            errorMessage: `Additional properties are not allowed. Found: ${additionalKeys.join(', ')}`,
            fieldName: name
          }
        }
      }
    }
    return { succeed: true, value: filteredProperties }
  }
  // AllOf
  if (currentSchema.allOf) {
    // try to validate every allOf and merge their results
    const schemasValues = currentSchema.allOf.map((schema, i) =>
      validateAndParseValueAgainstSchema(
        `${name}.${i}`,
        value,
        schema,
        schemas,
        'allOf',
        logger,
        isInBody
      )
    )

    // Check for any failures first
    const firstFailure = schemasValues.find(v => !v.succeed)
    if (firstFailure) {
      return firstFailure
    }
    if (schemasValues.length === 1) {
      return schemasValues[0]
    }
    // All succeeded, merge values
    return {
      succeed: true,
      value: Object.assign({}, ...schemasValues.map(v => v.value))
    }
  }
  // OneOf
  if (currentSchema.oneOf) {
    let matchingValue: unknown | undefined
    const details: Array<ValidationErrorDetail> = []

    currentSchema.oneOf.forEach((schema, i) => {
      const validationResult = validateAndParseValueAgainstSchema(
        `${name}.${i}`,
        value,
        schema,
        schemas,
        'oneOf',
        logger,
        isInBody
      )
      if (validationResult.succeed) {
        // set as matching value if we haven't found one
        if (typeof matchingValue === 'undefined') {
          matchingValue = validationResult.value
          return
        }
        // replace matched value if the new one have more keys
        if (
          typeof matchingValue === 'object' &&
          matchingValue !== null &&
          typeof validationResult.value === 'object' &&
          validationResult.value !== null &&
          Object.keys(validationResult.value).length >
            Object.keys(matchingValue).length
        ) {
          matchingValue = validationResult.value
        }
      } else {
        details.push({
          errorMessage: validationResult.errorMessage,
          fieldName: validationResult.fieldName
        })
      }
    })
    if (typeof matchingValue === 'undefined') {
      return {
        succeed: false,
        errorMessage: 'Found no matching schema for provided value',
        fieldName: name,
        details
      }
    }
    return { succeed: true, value: matchingValue }
  }

  if ('$ref' in schema && !isWildcardSchema(schema, schemas)) {
    logger.warn(
      `Schema of ${name} is not yet supported, skipping value validation`
    )
  }

  return { succeed: true, value }
}

function validateAndParseFormat(
  name: string,
  value: string,
  format: string,
  logger: CustomLogger
): SafeValidatedValue {
  if (format === 'date' || format === 'date-time') {
    const date = new Date(value)
    if (String(date) === 'Invalid Date') {
      return {
        succeed: false,
        errorMessage: 'This property must be a valid date',
        fieldName: name
      }
    }
    return { succeed: true, value: date }
  }
  logger.warn(
    `Format '${format}' is not yet supported, value is returned without additionnal parsing`
  )
  return { succeed: true, value }
}

function validateAndParsePattern(
  name: string,
  value: string,
  pattern: string
): SafeValidatedValue {
  const regex = new RegExp(pattern)
  if (!regex.test(value)) {
    return {
      succeed: false,
      errorMessage: `This property must match the pattern: ${regex}`,
      fieldName: name
    }
  }
  return { succeed: true, value }
}
