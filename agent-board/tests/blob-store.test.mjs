// The object store behind attachments (#528). SeaweedFS replaced MinIO, and it carries one trap MinIO did
// not: started with NO credentials it accepts every S3 request anonymously. compose.yaml refuses to start
// without the keys, but a refusal in a file is only as good as the file, so the store the suite actually
// runs against is asked directly. The tests container sits on the same private network as the store,
// which is exactly the position anything else on that network would be in.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { waitForReady } from './helpers.mjs'

const store = 'http://blobs:8333'

test('the attachment store refuses anonymous S3 requests: it is not an open bucket on the compose network', async () => {
  await waitForReady()
  const answers = {}
  for (const [what, path, method] of [['list buckets', '/', 'GET'], ['list the bucket', '/attachments', 'GET'],
    ['create a bucket', '/anonymous-' + Date.now(), 'PUT'], ['write an object', '/attachments/anonymous.txt', 'PUT']]) {
    const response = await fetch(store + path, { method, body: method === 'PUT' && path.includes('.txt') ? 'nope' : undefined })
    await response.text()
    answers[what] = response.status
  }
  assert.deepEqual(answers, { 'list buckets': 403, 'list the bucket': 403, 'create a bucket': 403, 'write an object': 403 })
  console.log('Verified: the store refuses anonymous listing, bucket creation and writes; only the board, with its keys, reaches it.')
})
