import { afterEach } from 'vitest'

import { closeAll } from './client.ts'

afterEach(() => {
  closeAll()
})
