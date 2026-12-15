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
 * REST requests against a Payload instance as a signed-in member of staff, through Payload's own
 * request handler, so no HTTP server is needed. The user gets the role `staff`, which is what
 * `staffWrites` of ./staffAccess asks for: the config of the spec needs `staffUsers` and
 * `withStaffWrites` from there, or these requests can read and not write. This is what the admin panel and a host's
 * front end send, and it is where a string in a number field or a body that is not what the
 * types say can arrive, which the Local API's types keep out of a test.
 *
 * Payload's handler keeps one instance per process, so one spec file can use this for one
 * config only.
 */
export const restClient = async (payload: Payload) => {
  const email = `staff-${process.pid}-${Date.now()}@example.com`
  await payload.create({ collection: 'users', data: { email, password: 'test-password', role: 'staff' } as never })
  const { token } = await payload.login({ collection: 'users', data: { email, password: 'test-password' } })

  return async (
    method: 'DELETE' | 'GET' | 'PATCH' | 'POST',
    url: string,
    body?: unknown,
    /**
     * `adminForm` sends the body the way the admin panel's document form does: as
     * `multipart/form-data` with the JSON in one part named `_payload`.
     */
    encoding: 'adminForm' | 'json' = 'json',
  ): Promise<RestResponse> => {
    let request: Request
    if (encoding === 'adminForm') {
      const form = new FormData()
      form.set('_payload', JSON.stringify(body))
      // The form is encoded first, so that the request can state its length as a browser's
      // does: an old Payload (3.37) reads a multipart body only when Content-Length is set.
      const encoded = new Response(form)
      const bytes = await encoded.arrayBuffer()
      request = new Request(`http://localhost/api${url}`, {
        body: bytes,
        headers: {
          Authorization: `JWT ${token}`,
          'Content-Length': String(bytes.byteLength),
          'Content-Type': encoded.headers.get('Content-Type')!,
        },
        method,
      })
    } else {
      request = new Request(`http://localhost/api${url}`, {
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: { Authorization: `JWT ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        method,
      })
    }
    const response = await handleEndpoints({ config: payload.config, request })
    return { body: (await response.json()) as RestResponse['body'], status: response.status }
  }
}

/** The field paths a refusal or validation error names, as the admin panel reads them. */
export const errorPaths = (response: RestResponse): string[] =>
  (response.body.errors ?? []).flatMap((error) => (error.data?.errors ?? []).map((fieldError) => fieldError.path))
