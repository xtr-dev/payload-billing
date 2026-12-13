import type { Payload } from 'payload'

import { handleEndpoints } from 'payload'

export interface RestResponse {
  /** The parsed JSON body. */
  body: {
    doc?: Record<string, any>
    docs?: Record<string, any>[]
    errors?: { data?: { errors?: { message: string; path: string }[] }; message: string }[]
    totalDocs?: number
  } & Record<string, any>
  status: number
}

/**
 * REST requests against a Payload instance as a signed-in admin user, through Payload's own
 * request handler, so no HTTP server is needed. This is what the admin panel and a host's
 * front end send, and it is where a string in a number field or a body that is not what the
 * types say can arrive, which the Local API's types keep out of a test.
 *
 * Payload's handler keeps one instance per process, so one spec file can use this for one
 * config only.
 */
export const restClient = async (payload: Payload) => {
  const email = `staff-${process.pid}-${Date.now()}@example.com`
  await payload.create({ collection: 'users', data: { email, password: 'test-password' } as never })
  const { token } = await payload.login({ collection: 'users', data: { email, password: 'test-password' } })

  return async (method: 'DELETE' | 'GET' | 'PATCH' | 'POST', url: string, body?: unknown): Promise<RestResponse> => {
    const response = await handleEndpoints({
      config: payload.config,
      request: new Request(`http://localhost/api${url}`, {
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: { Authorization: `JWT ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        method,
      }),
    })
    return { body: (await response.json()) as RestResponse['body'], status: response.status }
  }
}

/** The field paths a refusal or validation error names, as the admin panel reads them. */
export const errorPaths = (response: RestResponse): string[] =>
  (response.body.errors ?? []).flatMap((error) => (error.data?.errors ?? []).map((fieldError) => fieldError.path))
